param([switch]$AllowProposals, [switch]$AllowTasks)
$ErrorActionPreference = 'Stop'
# Outputs a config entry only. Does not change Claude settings or contact a provider.
$docker = (Get-Command docker.exe -ErrorAction Stop).Source
$projects = Invoke-RestMethod -Uri 'http://127.0.0.1:3000/api/projects'
$projects = @($projects)
if ($projects.Count -eq 0) { throw 'Create a NEXUS workspace first.' }
for ($i=0; $i -lt $projects.Count; $i++) { Write-Host "$($i+1). $($projects[$i].name)" }
$choice = 0
if (-not [int]::TryParse((Read-Host 'Choose one workspace to connect to Claude'), [ref]$choice) -or $choice -lt 1 -or $choice -gt $projects.Count) { throw 'Invalid selection.' }
$id = [Guid]::Parse($projects[$choice-1].id).ToString()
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
