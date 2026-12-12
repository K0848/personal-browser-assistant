param([Parameter(Mandatory = $true)][string]$ManifestPath)
$ErrorActionPreference = 'Stop'
$name = 'com.pbs_independent.connect'
$keyPath = "SOFTWARE\Google\Chrome\NativeMessagingHosts\$name"
$hives = @([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryHive]::LocalMachine)
$views = @([Microsoft.Win32.RegistryView]::Registry32)
if ([Environment]::Is64BitOperatingSystem) { $views += [Microsoft.Win32.RegistryView]::Registry64 }
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex = [Threading.Mutex]::new($false, "Local\pbs_independent_native_$sid")
$locked = $false
try {
    try { $locked = $mutex.WaitOne(10000) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Native host registration is busy.' }
    $registered = $false
    foreach ($hive in $hives) {
        foreach ($view in $views) {
            $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
            try {
                $key = $base.OpenSubKey($keyPath)
                if ($null -eq $key) { continue }
                try {
                    $saved = $key.GetValue('', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                    if ($saved -isnot [string] -or $saved -ine $ManifestPath) {
                        throw 'Native host name is registered to another manifest.'
                    }
                    if ($hive -eq [Microsoft.Win32.RegistryHive]::CurrentUser) { $registered = $true }
                } finally { $key.Dispose() }
            } finally { $base.Dispose() }
        }
    }
    if (-not $registered) {
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hives[0], $views[0])
        try {
            $key = $base.CreateSubKey($keyPath)
            try {
                $saved = $key.GetValue('')
                if ($null -ne $saved -and $saved -ine $ManifestPath) { throw 'Native host registration changed.' }
                $key.SetValue('', $ManifestPath, [Microsoft.Win32.RegistryValueKind]::String)
            } finally { $key.Dispose() }
        } finally { $base.Dispose() }
    }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
