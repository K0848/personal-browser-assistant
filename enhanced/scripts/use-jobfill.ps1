param([ValidateSet('Use','Restore','Status')][string]$Mode = 'Status')
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$module = Join-Path $root 'src/jobfill-transport.cjs'
$names = @('PERSONAL_CHARMING_ROOT', 'JOBFILL_BRIDGE_MODULE')
switch ($Mode) {
    'Use' {
        if (-not (Get-Variable -Name PbsPriorJobfillEnv -Scope Global -ErrorAction SilentlyContinue)) {
            $global:PbsPriorJobfillEnv = @{}
            foreach ($name in $names) {
                $global:PbsPriorJobfillEnv[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
            }
        }
        [Environment]::SetEnvironmentVariable($names[0], $root, 'Process')
        [Environment]::SetEnvironmentVariable($names[1], $module, 'Process')
    }
    'Restore' {
        if (-not (Get-Variable -Name PbsPriorJobfillEnv -Scope Global -ErrorAction SilentlyContinue)) {
            throw 'This PowerShell session has no prior Jobfill environment to restore.'
        }
        foreach ($name in $names) {
            [Environment]::SetEnvironmentVariable($name, $global:PbsPriorJobfillEnv[$name], 'Process')
        }
        Remove-Variable -Scope Global -Name PbsPriorJobfillEnv
    }
}
foreach ($name in $names) {
    [pscustomobject]@{ Name = $name; ProcessValue = [Environment]::GetEnvironmentVariable($name, 'Process') }
}
