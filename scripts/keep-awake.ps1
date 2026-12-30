param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$NodeArgs
)

$ErrorActionPreference = 'Stop'

Add-Type -Namespace Win32 -Name Power -MemberDefinition @'
[DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
public static extern uint SetThreadExecutionState(uint esFlags);
'@

# ES_CONTINUOUS (0x80000000) | ES_SYSTEM_REQUIRED (0x00000001)
$ES_CONTINUOUS = [uint32]2147483648
$ES_SYSTEM_REQUIRED = [uint32]1
$entryScript = Join-Path $PSScriptRoot '..\src\index.js'

Write-Host "[KeepAwake] Сон Windows временно отключён на время работы Vrach42Bot..."
$prev = [Win32.Power]::SetThreadExecutionState($ES_CONTINUOUS -bor $ES_SYSTEM_REQUIRED)
if ($prev -eq 0) {
    Write-Warning "[KeepAwake] Не удалось отключить сон Windows через SetThreadExecutionState."
}

try {
    & node $entryScript @NodeArgs
    $code = $LASTEXITCODE
} finally {
    [void][Win32.Power]::SetThreadExecutionState($ES_CONTINUOUS)
    Write-Host "[KeepAwake] Обычный режим энергосбережения восстановлен."
}

exit $code
