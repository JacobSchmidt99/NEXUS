# v0.3.1 — two-way memory proposals

The owner-validated v0.3 MCP read connector remains unchanged by default. Add `-e`, `NEXUS_MCP_ALLOW_PROPOSALS=1` before the container name in the existing Claude Desktop NEXUS args list to opt in to a third tool, `propose_project_memory`. Do not overwrite existing Claude preferences. The setup script supports `-AllowProposals` to print the new config if needed.

The tool writes **only** a pending suggestion to a new project-scoped table. It cannot approve, reject, edit, or delete memories. It rejects empty or oversized bodies, limits pending suggestions to 20 per workspace, and suppresses duplicate pending bodies. Read/search tools remain read-only and return only owner-saved notes. The Memory approval inbox is refreshed manually. Approval inserts a provenance-tagged note and marks the proposal approved in one transaction; rejection leaves the note store untouched. Review endpoints are local UI operations under the existing Host/Origin/custom-header guard, not full user authentication; the local user/Docker operator remains trusted. The source is a configured connector label, not verified model identity.

Read retrieval now also marks response truncation when more than 20 records match, in addition to the 12,000-character budget. Use search_project_memory to retrieve older notes by literal phrase.

## Upgrade test
- From the existing git checkout: git fetch origin; git switch v0.3.1-proposals; docker compose up -d --build. Preserve .env and volumes. Refresh the UI or restart the desktop window.
- Verify existing Claude configuration remains read-only. For proposals, opt in explicitly as above, then fully restart Claude Desktop. Ask Claude to use propose_project_memory to suggest a short test note.
- Refresh the NEXUS Memory approval inbox. Verify it is pending and not in shared notes, nor returned by Claude memory search. Approve, verify one new note including provenance, and retrieve it through Claude search.
- Submit a second suggestion and reject. Verify it does not appear in shared memory. Repeated approvals must not produce duplicate notes. Confirm proposals remain after Docker restart and are isolated to the selected project.
- All pure unit tests and syntax checks are local; PostgreSQL transactions, the Windows UI, actual MCP tool negotiation and security behavior still require runtime tests. This does not initiate external provider messages, enable direct API usage or implement automated delegation.
