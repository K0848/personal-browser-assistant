[CmdletBinding()]
param(
    [ValidateSet('Preview','Use','Restore')][string]$Mode='Preview',
    [string]$ConfigFile=(Join-Path $env:USERPROFILE '.codex/config.toml'),
    [string]$JobfillRoot,
    [string]$SkillFile,
    [string]$StateDirectory,
    [ValidateSet('User','Process')][string]$EnvScope='User'
)
$ErrorActionPreference='Stop'
$project=(Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
if (!$StateDirectory) {
    $StateDirectory=if ($env:PBS_HOME) {$env:PBS_HOME} else {Join-Path $env:USERPROFILE '.pbs-independent'}
}
$stateFile=Join-Path $StateDirectory ("switch-"+$EnvScope+".json")
$cli=Join-Path $project 'src/cli.js'
function Invoke-PbsJson([string[]]$Arguments) {
    $lines = & node $cli @Arguments
    if ($LASTEXITCODE -ne 0) {throw "PBS command failed: $($Arguments[0])"}
    return (($lines -join [Environment]::NewLine) | ConvertFrom-Json)
}
function Invoke-SkillJson([string[]]$Arguments) {
    $lines = & node (Join-Path $PSScriptRoot 'skill-route.mjs') @Arguments
    if ($LASTEXITCODE -ne 0) {throw "Skill routing check failed: $($Arguments[0])"}
    return (($lines -join [Environment]::NewLine) | ConvertFrom-Json)
}
$names=@('JOBFILL_SKILL_ROOT','PERSONAL_CHARMING_ROOT','JOBFILL_BRIDGE_MODULE')
if ($Mode -eq 'Restore') {
    $state=Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($state.project -ne $project -or $state.scope -ne $EnvScope) {throw 'Switch record belongs to a different installation'}
    $actual=Invoke-PbsJson -Arguments @('doctor','--config',$state.config)
    if ($state.skill) {
        if ($SkillFile -and (Resolve-Path -LiteralPath $SkillFile).Path -ne $state.skill.file) {throw 'The selected Skill differs from the switch record'}
        $null=Invoke-SkillJson -Arguments @('check-restore',$stateFile)
    }
    foreach ($name in $names) {
        $current=[Environment]::GetEnvironmentVariable($name,$EnvScope)
        if ($current -ne $state.next.$name -and $current -ne $state.previous.$name) {
            throw "A newer setting exists for $name. Review it before restoring."
        }
        if ($EnvScope -eq 'User') {
            $processValue=[Environment]::GetEnvironmentVariable($name,'Process')
            if ($processValue -ne $state.next.$name -and $processValue -ne $state.previousProcess.$name -and $processValue -ne $state.previous.$name) {
                throw "A newer process setting exists for $name. Review it before restoring."
            }
        }
    }
    if ($actual.codex.entry -ne $state.entry) {
        $null=Invoke-PbsJson -Arguments @('switch','--config',$state.config,'--from-root',$project,'--to-root',$state.oldRoot)
    }
    if ($state.skill) {$null=Invoke-SkillJson -Arguments @('restore',$stateFile)}
    if ($actual.codex.entry -ne $state.entry) {
        $null=Invoke-PbsJson -Arguments @('switch','--config',$state.config,'--from-root',$project,'--to-root',$state.oldRoot,'--apply')
    }
    foreach ($name in $names) {
        [Environment]::SetEnvironmentVariable($name,$state.previous.$name,$EnvScope)
        if ($EnvScope -eq 'User') {[Environment]::SetEnvironmentVariable($name,$state.previousProcess.$name,'Process')}
    }
    Remove-Item -LiteralPath $stateFile
    Write-Output 'Restored the recorded MCP and Jobfill routes.'
    return
}
if (!$JobfillRoot) {throw 'Specify -JobfillRoot with the directory used by your application workflow'}
$jobRoot=(Resolve-Path -LiteralPath $JobfillRoot).Path
if (!(Test-Path -LiteralPath (Join-Path $jobRoot 'tools/jobfill-batch-cli.js') -PathType Leaf)) {throw 'Jobfill CLI is missing'}
$actual=Invoke-PbsJson -Arguments @('doctor','--config',$ConfigFile)
$entry=$actual.codex.entry
$oldRoot=Split-Path -Parent (Split-Path -Parent $entry)
if ($oldRoot -eq $project) {throw 'MCP already points to this installation; use doctor or Restore'}
$preview=Invoke-PbsJson -Arguments @('switch','--config',$ConfigFile,'--from-root',$oldRoot,'--to-root',$project)
$skill=$null
# 仅更新使用者明确指定的 Skill，避免根据项目目录推测要改写的文件。
if ($SkillFile) {
    $skill=Invoke-SkillJson -Arguments @('preview',(Resolve-Path -LiteralPath $SkillFile).Path,$oldRoot,$project)
}
$next=@{PERSONAL_CHARMING_ROOT=$project; JOBFILL_SKILL_ROOT=$jobRoot; JOBFILL_BRIDGE_MODULE=(Join-Path $project 'src/jobfill-transport.cjs')}
[pscustomobject]@{mode=$Mode; config=$preview.config;server=$preview.server;oldEntry=$entry;newEntry=$preview.after;jobfill=$jobRoot;environmentScope=$EnvScope;extensionOnline=$actual.relay.extensionOnline;skillFile=$skill.file;skillBefore=$skill.before;skillAfter=$skill.after}
if ($Mode -eq 'Preview') {return}
if (!$actual.relay.extensionOnline) {
    $null=Invoke-PbsJson -Arguments @('start')
    $deadline=[DateTime]::UtcNow.AddSeconds(15)
    do {
        Start-Sleep -Milliseconds 500
        $actual=Invoke-PbsJson -Arguments @('doctor')
    } while (!$actual.relay.extensionOnline -and [DateTime]::UtcNow -lt $deadline)
    if (!$actual.relay.extensionOnline) {throw 'Reload the new extension in Chrome and check doctor before switching.'}
}
$previous=@{}; $previousProcess=@{}
foreach ($name in $names) {
    $previous[$name]=[Environment]::GetEnvironmentVariable($name,$EnvScope)
    $previousProcess[$name]=[Environment]::GetEnvironmentVariable($name,'Process')
}
[IO.Directory]::CreateDirectory($StateDirectory) | Out-Null
# 只记录本次切换涉及的路径和原值，已有恢复记录时禁止覆盖。
$state=@{config=$preview.config;entry=$entry;oldRoot=$oldRoot;project=$project;scope=$EnvScope;previous=$previous;previousProcess=$previousProcess;next=$next;skill=$skill}
$stream=[IO.File]::Open($stateFile,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
try {
    $recordJson=ConvertTo-Json -InputObject $state -Depth 4
    $bytes=[Text.Encoding]::UTF8.GetBytes([string]$recordJson)
    $stream.Write($bytes,0,$bytes.Length)
} finally {$stream.Dispose()}
try {
    if ($skill) {$null=Invoke-SkillJson -Arguments @('use',$stateFile)}
    $null=Invoke-PbsJson -Arguments @('switch','--config',$ConfigFile,'--from-root',$oldRoot,'--to-root',$project,'--apply')
    foreach ($name in $names) {
        [Environment]::SetEnvironmentVariable($name,$next[$name],$EnvScope)
        if ($EnvScope -eq 'User') {[Environment]::SetEnvironmentVariable($name,$next[$name],'Process')}
        if ([Environment]::GetEnvironmentVariable($name,$EnvScope) -ne $next[$name]) {throw "Setting was not persisted: $name"}
    }
} catch {
    $failure=$_
    & $PSCommandPath -Mode Restore -EnvScope $EnvScope -StateDirectory $StateDirectory
    throw $failure
}
Write-Output 'Routing updated. Reopen Codex so its MCP and terminal children inherit the new settings.'
