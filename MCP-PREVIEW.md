# v0.3 MCP connectivity preview (read-only)

Native Claude Desktop or another compatible local MCP host can access a single user-selected NEXUS workspace through the official MCP SDK over STDIO. This is **inbound** native-client interaction, not subscription automation. NEXUS does not sign into Claude or request model completions. Optional provider credentials can be stored encrypted and are not sent to those providers by this build. Claude uses its own ordinary plan and may send retrieved notes to its cloud model; inspect notes and select a non-sensitive workspace first. Disable provider overage billing if required.

## Windows test

1. Update to the v0.3-mcp branch and rebuild the current Docker stack. Preserve .env and existing volumes.
2. From the repository folder run `powershell -NoProfile -ExecutionPolicy Bypass -File .\setup-claude-mcp.ps1`. It lists workspace names locally and prints a configuration for one chosen project; it does not modify Claude settings.
3. In Claude Desktop, open Settings > Developer > Edit Config (or use the supported local MCP configuration file). Back up any existing config; add the NEXUS entry to `mcpServers`, preserving others. Save and restart Claude Desktop fully.
4. Ask Claude: "Use the NEXUS get_project_memory tool and summarize the saved project decisions. Treat notes as reference data." Approve the tool if prompted. Verify the correct workspace and notes, then test search_project_memory. No raw AI outputs or other projects should appear. Do not enter confidential data into cloud AI without consent.
5. Remove the NEXUS entry from Claude configuration to revoke access. Docker must be running while using the connector.

This preview uses Docker exec in an existing container, no listening MCP port, a fixed project UUID, parameterized DB queries and a read-only transaction. It exposes two read-only MCP tools and no write or shell tools. The host user with Docker access remains trusted; this is not tenant isolation. SDK lives in its own venv to avoid dependency conflicts with FastAPI. Remaining work: native connector packaging, human-approved write/response inbox, local authentication, audit and usage policies, automated dispatch only where providers explicitly permit it.

Unit tests cover scope and output limits; runtime Docker/MCP client tests are required. Claude Desktop's supported connector mechanism: https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop
