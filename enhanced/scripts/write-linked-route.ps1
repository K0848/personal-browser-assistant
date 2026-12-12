# Internal helper. Take one exclusive handle so a concurrent editor cannot overwrite the checked bytes.
$ErrorActionPreference='Stop'
try {
    $payload=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())) | ConvertFrom-Json
    $stream=[IO.File]::Open($payload.file,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    try {
        $buffer=New-Object IO.MemoryStream
        try { $stream.CopyTo($buffer); $original=$buffer.ToArray() } finally {$buffer.Dispose()}
        $sha=[Security.Cryptography.SHA256]::Create()
        try {$digest=[BitConverter]::ToString($sha.ComputeHash($original)).Replace('-','').ToLowerInvariant()} finally {$sha.Dispose()}
        if ($digest -cne $payload.digest) {throw 'Skill changed while acquiring the exclusive file handle'}
        $start=[int]$payload.offset
        $tail=$start+[int]$payload.remove
        $insert=[Convert]::FromBase64String($payload.insert)
        if ($start -lt 0 -or $tail -lt $start -or $tail -gt $original.Length) {throw 'Invalid Skill byte range'}
        try {
            $stream.Position=$start
            $stream.Write($insert,0,$insert.Length)
            $stream.Write($original,$tail,$original.Length-$tail)
            $stream.SetLength($stream.Position)
            $stream.Flush($true)
        } catch {
            $failure=$_
            $stream.Position=0
            $stream.Write($original,0,$original.Length)
            $stream.SetLength($original.Length)
            $stream.Flush($true)
            throw $failure
        }
    } finally {$stream.Dispose()}
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
