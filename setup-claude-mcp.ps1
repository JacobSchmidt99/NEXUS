param([switch]$AllowProposals, [switch]$AllowTasks)
$ErrorActionPreference = 'Stop'
# Outputs a config entry only. Does not change Claude settings or contact a provider.
$docker = (Get-Command docker.exe -ErrorAction Stop).Source
$containers = @(docker ps --filter name=nexus-db --format '{{.Names}}')
if (-not $containers -or -not $containers[0]) { throw 'Start NEXUS with start.ps1 before configuring Claude.' }
$rows = @(docker exec $containers[0] psql -U nexus -d nexus -At -F '|' -c "SELECT coalesce(u.email,'(unclaimed)'), p.name, p.id FROM projects p LEFT JOIN users u ON u.id = p.user_id ORDER BY p.created_at, p.id")
$rows = @($rows | Where-Object { $_ -and $_.Trim() })
if ($rows.Count -eq 0) { throw 'Create a NEXUS workspace first.' }
for ($i=0; $i -lt $rows.Count; $i++) { $parts = $rows[$i].Split('|'); Write-Host "$($i+1). $($parts[1]) ($($parts[0]))" }
$choice = 0
if (-not [int]::TryParse((Read-Host 'Choose one workspace to connect to Claude'), [ref]$choice) -or $choice -lt 1 -or $choice -gt $rows.Count) { throw 'Invalid selection.' }
$id = [Guid]::Parse($rows[$choice-1].Split('|')[2].Trim()).ToString()
$serverArgs = @('exec','-i','-e',"NEXUS_MCP_PROJECT_ID=$id")
if ($AllowProposals) {
    $serverArgs += @('-e','NEXUS_MCP_ALLOW_PROPOSALS=1')
    Write-Host 'Proposal submission is enabled; Claude cannot approve notes.'
}
if ($AllowTasks) {
    $serverArgs += @('-e','NEXUS_MCP_ALLOW_TASKS=1')
    Write-Host 'Task retrieval, claim and submission enabled; only the owner can accept results.'
}
$serverArgs += @('nexus-core-1','/opt/nexus-mcp/bin/python','/app/mcp_server.py')
$config = @{mcpServers=@{NEXUS=@{command=$docker;args=$serverArgs}}} | ConvertTo-Json -Depth 8
Write-Host 'Copy the following configuration. Merge the NEXUS entry into existing mcpServers if you already have other integrations.'
Write-Output $config
