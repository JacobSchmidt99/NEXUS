#requires -Version 7.4
param(
    [ValidateSet('Prepare','Install','Run','CatchUp','Status','Recover','Remove')]
    [string]$Action = 'Status',
    [string]$Archive
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Use PowerShell 7 on Windows.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$task = 'NEXUS Daily Backup ' + $identity.User.Value
$root = Join-Path $env:LOCALAPPDATA 'NexusDailyBackup'
$vault = Join-Path $root 'settings.dpapi'
$folder = Join-Path $root 'Archives'
$script = Join-Path $root 'Daily.ps1'
$client = Join-Path $root 'daily.mjs'
$env:NODE_OPTIONS = ''
$env:NODE_PATH = ''

if ($Action -eq 'Status') {
    Get-ScheduledTaskInfo -TaskName $task -ErrorAction SilentlyContinue |
        Select-Object LastRunTime, LastTaskResult, NextRunTime
    Write-Host "Backup folder $folder"
    Get-ChildItem $folder -Filter '*.nxb' -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 3 Name, LastWriteTime, Length
    return
}
if ($Action -eq 'Remove') {
    Unregister-ScheduledTask -TaskName $task -Confirm
    return
}
if ($Action -eq 'Recover') {
    $file = (Resolve-Path -LiteralPath $Archive).Path
    $key = Read-Host 'Offline recovery key' -MaskInput
    @{key=$key} | ConvertTo-Json -Compress | & node.exe (Join-Path $PSScriptRoot 'daily.mjs') recover $file
    if ($LASTEXITCODE -ne 0) { throw 'Offline recovery failed.' }
    return
}
if ($Action -eq 'Prepare') {
    if (Test-Path $vault) { throw 'Settings already exist. Keep your existing recovery key.' }
    $node = (Get-Command node.exe -CommandType Application).Source
    $key = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
    $token = 'nxb_' + [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
    Write-Host 'Private recovery key. Save it in your password manager. Never share this screen.'
    Write-Host $key
    if ((Read-Host 'Paste the saved key to confirm' -MaskInput) -cne $key) { throw 'Keys differ.' }
    New-Item -Path $root -ItemType Directory -Force | Out-Null
    $json = @{key=$key;token=$token;node=$node} | ConvertTo-Json -Compress
    $protected = ConvertTo-SecureString -String $json -AsPlainText -Force | ConvertFrom-SecureString
    Set-Content -LiteralPath $vault -Value $protected -NoNewline
    Clear-Host
}
$secure = Get-Content -LiteralPath $vault -Raw | ConvertTo-SecureString
$config = ConvertFrom-SecureString -SecureString $secure -AsPlainText | ConvertFrom-Json
if ($Action -eq 'Prepare' -or $Action -eq 'Install') {
    $digest = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::ASCII.GetBytes($config.token))
    Write-Host ('NEXUS_BACKUP_SHA256=' + [Convert]::ToHexString($digest).ToLowerInvariant())
    if ($Action -eq 'Prepare') { return }
    Copy-Item -LiteralPath $PSCommandPath -Destination $script
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'daily.mjs') -Destination $client
}
if ($Action -eq 'CatchUp') {
    $last = Get-ChildItem $folder -Filter '*.nxb' -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    $due = (Get-Date).Date.AddHours(20)
    if ((Get-Date) -lt $due) { $due = $due.AddDays(-1) }
    if ($last -and $last.LastWriteTime -ge $due) { return }
}
@{key=$config.key;token=$config.token} | ConvertTo-Json -Compress | & $config.node $client save $folder
if ($LASTEXITCODE -ne 0) { throw 'No verified daily backup. Check Status and retry Run.' }
if ($Action -eq 'Install') {
    $exe = Join-Path $PSHOME 'pwsh.exe'
    $job = New-ScheduledTaskAction -Execute $exe -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $script + '" -Action CatchUp')
    $daily = New-ScheduledTaskTrigger -Daily -At '8:00 PM'
    $login = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name
    $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
    $options = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 15) -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
    Register-ScheduledTask -TaskName $task -Action $job -Trigger @($daily,$login) -Principal $principal -Settings $options | Out-Null
    Write-Host 'Scheduled daily at 8 PM local time with sign-in catch-up.'
}
