"""Shared MCP data access for local STDIO and remote bearer sessions."""
import os
from uuid import uuid4
from db import db as connect
from mcp_auth import current_mcp_user
from mcp_memory import make_context, project_scope, search_text
from proposals import CONNECTOR, MAX_PENDING, proposal_body
import mcp_tasks


def configured_scope():
    raw = os.environ.get('NEXUS_MCP_PROJECT_ID')
    if not raw:
        return None
    return project_scope(raw)


def connect_db(read_only=False):
    return connect(read_only=read_only, statement_timeout=5000, lock_timeout=0 if read_only else 3000)


def resolve_project(conn, requested):
    user_id = current_mcp_user.get()
    if user_id is None:
        scope = configured_scope()
        if scope is None:
            raise ValueError('NEXUS_MCP_PROJECT_ID is required.')
        if requested:
            try:
                asked = project_scope(str(requested))
            except (ValueError, AttributeError):
                raise ValueError('Invalid project ID.')
            if asked != scope:
                raise ValueError('This connector is limited to its configured workspace.')
        project = conn.execute('SELECT id, name, user_id FROM projects WHERE id = %s', (scope,)).fetchone()
    elif requested:
        try:
            key = project_scope(str(requested))
        except (ValueError, AttributeError):
            raise ValueError('Invalid project ID.')
        project = conn.execute(
            'SELECT id, name, user_id FROM projects WHERE id = %s AND user_id = %s',
            (key, user_id),
        ).fetchone()
    else:
        rows = conn.execute(
            'SELECT id, name, user_id FROM projects WHERE user_id = %s ORDER BY created_at, id LIMIT 2',
            (user_id,),
        ).fetchall()
        if len(rows) == 1:
            project = rows[0]
        elif not rows:
            raise ValueError('No workspace is available for this account.')
        else:
            raise ValueError('Pass project_id for this account.')
    if not project:
        raise ValueError('The configured NEXUS workspace does not exist.')
    return project


def _notes(conn, project_id, query):
    user_id = current_mcp_user.get()
    if query is None and user_id is None:
        sql = 'SELECT id, body, created_at FROM notes WHERE project_id = %s ORDER BY created_at DESC, id DESC LIMIT 21'
        params = (project_id,)
    elif query is None:
        sql = 'SELECT id, body, created_at FROM notes WHERE project_id = %s AND user_id = %s ORDER BY created_at DESC, id DESC LIMIT 21'
        params = (project_id, user_id)
    elif user_id is None:
        sql = 'SELECT id, body, created_at FROM notes WHERE project_id = %s AND strpos(lower(body), lower(%s)) > 0 ORDER BY created_at DESC, id DESC LIMIT 21'
        params = (project_id, query)
    else:
        sql = 'SELECT id, body, created_at FROM notes WHERE project_id = %s AND user_id = %s AND strpos(lower(body), lower(%s)) > 0 ORDER BY created_at DESC, id DESC LIMIT 21'
        params = (project_id, user_id, query)
    return conn.execute(sql, params).fetchall()


def read_memory(query=None, project_id=None):
    with connect_db(read_only=True) as conn:
        project = resolve_project(conn, project_id)
        notes = _notes(conn, project['id'], query)
        return make_context(project, notes)


def search_memory(query, project_id=None):
    return read_memory(search_text(query), project_id)


def submit_proposal(text, project_id=None):
    body = proposal_body(text)
    with connect_db() as conn:
        project = resolve_project(conn, project_id)
        locked = conn.execute('SELECT id, user_id FROM projects WHERE id = %s FOR UPDATE', (project['id'],)).fetchone()
        if not locked:
            raise ValueError('The configured workspace does not exist.')
        user_id = current_mcp_user.get()
        if user_id is not None and locked['user_id'] != user_id:
            raise ValueError('The configured workspace does not exist.')
        existing = conn.execute(
            "SELECT id FROM memory_proposals WHERE project_id = %s AND body = %s AND status = 'pending' LIMIT 1",
            (locked['id'], body),
        ).fetchone()
        if existing:
            return {'proposal_id': str(existing['id']), 'status': 'pending', 'duplicate': True}
        count = conn.execute(
            "SELECT count(*) AS n FROM memory_proposals WHERE project_id = %s AND status = 'pending'",
            (locked['id'],),
        ).fetchone()['n']
        if count >= MAX_PENDING:
            raise ValueError('Pending proposal limit reached. Ask the owner to review existing proposals.')
        pid = uuid4()
        conn.execute(
            'INSERT INTO memory_proposals (id, project_id, source, body, user_id) VALUES (%s, %s, %s, %s, %s)',
            (pid, locked['id'], CONNECTOR, body, locked['user_id']),
        )
        return {'proposal_id': str(pid), 'status': 'pending', 'duplicate': False}


def _project_id(project_id):
    with connect_db(read_only=True) as conn:
        return resolve_project(conn, project_id)['id']


def list_tasks(project_id=None):
    return mcp_tasks.list_assigned(_project_id(project_id), current_mcp_user.get())


def claim_task(task_id, project_id=None):
    return mcp_tasks.claim(_project_id(project_id), task_id, current_mcp_user.get())


def submit_task(task_id, text, project_id=None):
    return mcp_tasks.submit(_project_id(project_id), task_id, text, current_mcp_user.get())
