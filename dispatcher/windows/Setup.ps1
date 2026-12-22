#requires -Version 5.1
param([ValidateRange(1,9)][int]$Action=1)
$ErrorActionPreference='Stop'
$root=Join-Path $env:LOCALAPPDATA 'NexusReviewPilot'
$startup=Join-Path ([Environment]::GetFolderPath('Startup')) 'NexusReviewPilot.lnk'
$config=Join-Path $root 'settings.xml'
$worker=Join-Path $root 'runner.mjs'
$installed=Join-Path $root 'Setup.ps1'
$marker=Join-Path $root '.nexus-pilot-v1'
$cli=Join-Path $root 'cli'
$node=Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
function Find-NexusCodex {
    if(Test-Path $cli){
        $candidate=Get-ChildItem -LiteralPath $cli -Filter codex.exe -Recurse -File | Select-Object -First 1
        if($candidate){ return $candidate.FullName }
    }
    $native=Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if($native){return $native.Source}
}
function Test-NexusPilot {
    if(!(Test-Path $marker)){throw 'Install first using option 2.'}
}
function Stop-NexusPilot {
    if(Test-Path $startup){Remove-Item -LiteralPath $startup}
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
        $_.CommandLine -and $_.CommandLine.Contains($worker)
    } | ForEach-Object { Stop-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
    Write-Host 'Startup disabled. A running Codex review may still finish separately.'
}
$endpoint='https://nexusbrain.apps.grok.bot/api/dispatch/mcp'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$account=$identity.Name
$bin=Find-NexusCodex
if($Action -eq 1){
    if($node){ & $node.Source -v }else{Write-Host 'Node.js missing. Install Node 24 LTS from https://nodejs.org/ then reopen.'}
    Write-Host "Native Codex CLI: $bin (if blank use option 3 after installing)"
    Write-Host "Installed: $(Test-Path $marker)  Configured: $(Test-Path $config)  Startup: $(Test-Path $startup)"
    Write-Host "Git available: $([bool](Get-Command git.exe -ErrorAction SilentlyContinue))"
    Write-Host "API key environment conflict: $([bool]($env:OPENAI_API_KEY -or $env:CODEX_API_KEY))"
    return
}
if($Action -ge 8){
    Test-NexusPilot
    if($Action -eq 9 -and (Read-Host 'Type REMOVE to delete the pilot directory and settings') -cne 'REMOVE'){return}
    Stop-NexusPilot
    if($Action -eq 9){
        $released=$false
        for($n=0;$n -lt 20;$n++){
            try{
                $probe=[IO.File]::Open((Join-Path $root 'worker.lock'),'OpenOrCreate','ReadWrite','None')
                $probe.Dispose()
                $released=$true
                break
            }catch{Start-Sleep -Milliseconds 250}
        }
        if(!$released){throw 'Worker still locked. Stop it and retry. Settings have not been removed.'}
        if(Test-Path $config){Remove-Item -LiteralPath $config -Force}
        Remove-Item -LiteralPath $root -Recurse -Force
    }
    return
}
if(!$node -or [int](& $node.Source -p 'parseInt(process.versions.node)') -lt 24){throw 'Install Node.js 24 or later from https://nodejs.org/ and reopen.'}
if($Action -eq 2){
    if((Test-Path $root) -and !(Test-Path $marker)){throw 'Existing unmanaged folder. Stop.'}
    $source=Join-Path $PSScriptRoot 'runner.mjs'
    if(!(Test-Path $source)){$source=Join-Path $PSScriptRoot '..\runner.mjs'}
    & $node.Source --check $source
    if($LASTEXITCODE){throw 'Invalid runner source.'}
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    New-Item -ItemType File -Path $marker -Force | Out-Null
    Copy-Item -LiteralPath $source -Destination $worker -Force
    Copy-Item -LiteralPath $PSCommandPath -Destination $installed -Force
    Write-Host "Installed in $root. No job started."
    return
}
Test-NexusPilot
if($Action -eq 3){
    & npm.cmd install --prefix $cli --ignore-scripts --no-audit --no-fund '@openai/codex@0.179.0'
    if($LASTEXITCODE -or !(Find-NexusCodex)){throw 'Native Codex install failed.'}
    return
}
if(!$bin){throw 'Native Codex missing. Use option 3.'}
if($env:OPENAI_API_KEY -or $env:CODEX_API_KEY){throw 'Use a Windows account with no OpenAI or Codex API keys.'}
if($Action -in 4,5,7){
    Write-Host 'Use a separate standard Windows user with only a dedicated review checkout. Never use your everyday profile.'
    if(([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){throw 'Do not run elevated.'}
    if((Read-Host "Confirm this is a dedicated account by typing $account") -cne $account){throw 'Account not confirmed.'}
}
if($Action -eq 4){ & $bin login; return }
$start=[Diagnostics.ProcessStartInfo]::new()
$start.FileName=$bin
$start.Arguments='login status'
$start.UseShellExecute=$false
$start.RedirectStandardOutput=$true
$start.RedirectStandardError=$true
$process=[Diagnostics.Process]::Start($start)
$out=$process.StandardOutput.ReadToEndAsync()
$err=$process.StandardError.ReadToEndAsync()
if(!$process.WaitForExit(15000)){ $process.Kill(); throw 'Login check timed out.' }
$login=$out.Result+$err.Result
if($process.ExitCode -ne 0 -or $login -notmatch 'Logged in (using|with) ChatGPT'){throw 'Sign in with ChatGPT using option 4.'}
if($Action -eq 5){
    Write-Host "Pinned endpoint $endpoint"
    $dir=(Get-Item -LiteralPath (Read-Host 'Absolute path to dedicated trusted Git checkout')).FullName
    if(!(Test-Path -LiteralPath (Join-Path $dir '.git'))){throw 'Missing Git checkout.'}
    $key=Read-Host 'Worker token only (DISPATCH_CODEX)' -AsSecureString
    $settings=[pscustomobject]@{Url=$endpoint;Sid=$identity.User.Value;Directory=$dir;Token=$key}
}else{
    if(!(Test-Path $config)){throw 'Use option 5 first.'}
    $settings=Import-Clixml -LiteralPath $config
}
if($settings.Url -cne $endpoint -or $settings.Sid -ne $identity.User.Value){throw 'Invalid endpoint or account. Reconfigure via option 5.'}
if($Action -eq 5 -or $Action -eq 7){
    $headers=@{Authorization='Bearer '+[Net.NetworkCredential]::new('',$settings.Token).Password}
    $r=Invoke-RestMethod -Method Post -Uri $settings.Url -Headers $headers -MaximumRedirection 0 -TimeoutSec 15 -ContentType 'application/json' -Body '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
    if('claim_task' -notin $r.result.tools.name -or 'dispatch_task' -in $r.result.tools.name){throw 'Wrong service or credential role.'}
    if($Action -eq 5){
        $settings | Export-Clixml -LiteralPath $config
        Write-Host 'Worker access verified. Settings saved for this Windows user. No job claimed.'
        return
    }
    $shortcut=(New-Object -ComObject WScript.Shell).CreateShortcut($startup)
    $shortcut.TargetPath=Join-Path $PSHOME 'powershell.exe'
    $shortcut.Arguments='-NoProfile -NonInteractive -WindowStyle Minimized -File "'+$installed+'" -Action 6'
    $shortcut.WorkingDirectory=$root
    $shortcut.Save()
    Start-Process -FilePath $startup
    return
}
$lock=[IO.File]::Open((Join-Path $root 'worker.lock'),'OpenOrCreate','ReadWrite','None')
try{
    $env:DISPATCH_URL=$endpoint
    $env:REVIEW_DIR=$settings.Directory
    $env:CODEX_BIN=$bin
    $env:RUN_CODEX='yes'
    $env:DISPATCH_CODEX=[Net.NetworkCredential]::new('',$settings.Token).Password
    Write-Host 'Polling for approved reviews. Ctrl+C stops this worker.'
    & $node.Source $worker
}finally{
    Remove-Item Env:DISPATCH_CODEX -ErrorAction SilentlyContinue
    $lock.Dispose()
}
