$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Install and start Docker Desktop first.' }
function New-Secret { $bytes = New-Object byte[] 32; $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create(); try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }; return ([BitConverter]::ToString($bytes)).Replace('-','').ToLowerInvariant() }
if (-not (Test-Path .env)) { @("DB_PASSWORD=$(New-Secret)") | Set-Content -Encoding ascii .env }
docker compose up -d --build
if ($LASTEXITCODE -ne 0) { throw 'Docker Compose failed. Check Docker Desktop and the output above.' }
Write-Host 'Dashboard: http://localhost:3000'
Write-Host 'Stack: db, core, and ui.'
