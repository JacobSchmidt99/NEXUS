$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) { throw 'Install and start Docker Desktop first.' }

function New-RandomHex {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return ([BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()
}

function New-FernetKey {
  $bytes = New-Object byte[] 32
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_')
}

function Get-EnvValue([string]$Name) {
  if (-not (Test-Path -LiteralPath '.env')) { return $null }
  foreach ($line in Get-Content -LiteralPath '.env' -Encoding ascii) {
    if ($line -match ('^' + [regex]::Escape($Name) + '=(.*)$')) {
      $value = $Matches[1].Trim()
      if ($value) { return $value }
      return $null
    }
  }
  return $null
}

function Set-EnvValue([string]$Name, [string]$Value) {
  $lines = New-Object System.Collections.Generic.List[string]
  $found = $false
  if (Test-Path -LiteralPath '.env') {
    foreach ($line in Get-Content -LiteralPath '.env' -Encoding ascii) {
      if ($line -match ('^' + [regex]::Escape($Name) + '=')) {
        $lines.Add("$Name=$Value")
        $found = $true
      } else {
        $lines.Add($line)
      }
    }
  }
  if (-not $found) { $lines.Add("$Name=$Value") }
  $lines | Set-Content -LiteralPath '.env' -Encoding ascii
}

if (-not (Get-EnvValue 'DB_PASSWORD')) { Set-EnvValue 'DB_PASSWORD' (New-RandomHex) }
if (-not (Get-EnvValue 'NEXUS_MASTER_KEY')) {
  Set-EnvValue 'NEXUS_MASTER_KEY' (New-FernetKey)
  Write-Host 'Saved a new NEXUS_MASTER_KEY in .env. Keep .env with your database backup.'
}
docker compose up -d --build
if ($LASTEXITCODE -ne 0) { throw 'Docker Compose failed. Check Docker Desktop and the output above.' }
Write-Host 'Dashboard: http://127.0.0.1:3000'
Write-Host 'Create an account in the browser. ChatGPT sign-in uses that loopback address.'
Write-Host 'Stack: db, core, and ui. Nothing is seeded.'
