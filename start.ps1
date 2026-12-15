$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Install and start Docker Desktop first.' }
function New-Secret { $bytes = New-Object byte[] 32; $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create(); try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }; return ([BitConverter]::ToString($bytes)).Replace('-','').ToLowerInvariant() }
if (-not (Test-Path .env)) { @("DB_PASSWORD=$(New-Secret)", "N8N_KEY=$(New-Secret)", 'N8N_VERSION=2') | Set-Content -Encoding ascii .env }
docker compose up -d --build
if ($LASTEXITCODE -ne 0) { throw 'Docker Compose failed. Check Docker Desktop and the output above.' }
Write-Host 'Dashboard: http://localhost:3000'
Write-Host 'n8n: http://localhost:5678 - complete local setup, import workflows/brainstorm.json and publish it.'
