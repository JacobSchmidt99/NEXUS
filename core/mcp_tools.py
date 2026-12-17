"""Register NEXUS MCP tools. Local STDIO stays opt-in. Remote bearer sessions are user-scoped."""
import os
from mcp.types import ToolAnnotations
import mcp_ops

READ_ONLY = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)


def register(server, remote=False):
    @server.tool(annotations=READ_ONLY)
    def get_project_memory(project_id: str = '') -> str:
        """Read recent owner-saved notes. Leave project_id empty on a local connector to use its configured workspace."""
        return mcp_ops.read_memory(project_id=project_id or None)

    @server.tool(annotations=READ_ONLY)
    def search_project_memory(query: str, project_id: str = '') -> str:
        """Find owner-saved notes containing literal text. Leave project_id empty on a local connector."""
        return mcp_ops.search_memory(query, project_id or None)

    if remote or os.environ.get('NEXUS_MCP_ALLOW_PROPOSALS') == '1':
        @server.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=False))
        def propose_project_memory(text: str, project_id: str = '') -> dict:
            """Submit one proposed memory for owner review. Never changes approved memory or existing notes."""
            return mcp_ops.submit_proposal(text, project_id or None)

    if remote or os.environ.get('NEXUS_MCP_ALLOW_TASKS') == '1':
        @server.tool(annotations=READ_ONLY)
        def list_assigned_tasks(project_id: str = '') -> dict:
            """List queued and claimed Claude tasks in the selected workspace."""
            return mcp_ops.list_tasks(project_id or None)

        @server.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=True, openWorldHint=False))
        def claim_task(task_id: str, project_id: str = '') -> dict:
            """Claim one owner-assigned task and retrieve its objective. Reclaiming the same active task is safe."""
            return mcp_ops.claim_task(task_id, project_id or None)

        @server.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=False))
        def submit_task_result(task_id: str, text: str, project_id: str = '') -> dict:
            """Submit a claimed task result for owner review. Does not approve the result or modify shared memory."""
            return mcp_ops.submit_task(task_id, text, project_id or None)
