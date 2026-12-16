# v0.4.0-dev — task delegation preview

The owner can create one project-scoped task for Claude in the Task Center. The task remains queued until Claude explicitly calls the MCP tool. The previous read and proposal tools and saved data are unchanged. This is a pull-based workflow: NEXUS does not automatically initiate a Claude conversation, spend API tokens, execute code, or trigger a provider. Results are text, not verified execution.

Enable task tools separately in the existing Claude Desktop NEXUS args, inserting `"-e", "NEXUS_MCP_ALLOW_TASKS=1"` before `"nexus-core-1"`. Or run setup-claude-mcp.ps1 with -AllowTasks and optionally -AllowProposals, merging only the NEXUS entry into existing preferences. The new tools are not available to existing configs by default.

- list_assigned_tasks: read summaries of queued/claimed owner-created tasks for the fixed Claude label and project.
- claim_task: claim and read the selected objective, repeat claim safely.
- submit_task_result: submit text for owner review. Only a claimed task may submit; row lock and one-pending-submission constraint prevent duplicate active results.
- Owner can accept a pending submission, or return to queue for another attempt. Review is scoped and checks exact submission ID to protect against stale approval. Returned submissions retain history, and task completion does not modify notes automatically. Max 20 open tasks per workspace.

The configured connector label does not verify provider identity. Keep Docker and local applications trusted. The existing localhost API origin guard is not full authentication. Further security tests and a usage governor are required before automated provider dispatch.

## Test on Windows

Switch to v0.4-task-center and rebuild using the same Compose project and volumes; maintain .env. Fully restart Claude after opting into task tools. Refresh desktop UI. Create a short task, ask Claude to use list_assigned_tasks, claim_task and submit_task_result. In Task Center refresh, review the result, accept it. Confirm status persists on restart. Test return to queue with a second result, duplicate submit rejection, project isolation and opt-in disabled. Confirm no memory changes without separately approved proposals. Unit tests and syntax checks pass; runtime tests are pending.
