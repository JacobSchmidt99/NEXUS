from contextlib import asynccontextmanager
from uuid import UUID, uuid4
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from starlette.routing import Route
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field
from policy import authorize, simulation_result
from handoff import make_prompt, permit_request
from proposals import approved_note, review_decision
from task_policy import MAX_OPEN_TASKS, reviewed_status, task_fields, task_key
from db import db
from migrate import apply_migrations
from auth import (
    DuplicateEmail, apply_session_cookie, auth_attempts, authenticate, check_password,
    clear_session_cookie, client_ip, create_account, csrf_ok, delete_session,
    normalize_email, session_user,
)
from secret_box import SECRET_KINDS, encrypt_secret
from mcp_auth import create_mcp_token, list_mcp_tokens, revoke_mcp_token, token_name
from mcp_http import http_asgi, mcp_lifespan


@asynccontextmanager
async def lifespan(app):
    with db() as conn:
        apply_migrations(conn)
    async with mcp_lifespan():
        yield

app = FastAPI(title='NEXUS Core', lifespan=lifespan)

class _McpAtRoot:
    """Serve Streamable HTTP at /mcp without a slash redirect that can drop Authorization."""
    def __init__(self, asgi):
        self.asgi = asgi

    async def __call__(self, scope, receive, send):
        if scope.get('type') == 'http':
            scope = dict(scope)
            scope['path'] = '/'
            scope['raw_path'] = b'/'
        await self.asgi(scope, receive, send)

_mcp = http_asgi()
app.mount('/mcp', _mcp)
app.router.routes.insert(0, Route('/mcp', endpoint=_McpAtRoot(_mcp), methods=['GET', 'POST', 'DELETE', 'HEAD', 'OPTIONS']))

@app.middleware('http')
async def attach_user(request: Request, call_next):
    if request.url.path.startswith('/api/') and request.url.path != '/api/health':
        user = session_user(request)
        if not user:
            return JSONResponse({'detail': 'Sign in required.'}, status_code=401, headers={'cache-control': 'no-store'})
        if request.method not in ('GET', 'HEAD', 'OPTIONS') and not csrf_ok(user['csrf_token'], request.headers.get('x-csrf-token')):
            return JSONResponse({'detail': 'CSRF check failed.'}, status_code=403)
        request.state.user = user
    return await call_next(request)

@app.middleware('http')
async def local_browser_guard(request: Request, call_next):
    # Registered after attach_user so this guard runs first.
    if (request.url.path.startswith('/api/') or request.url.path.startswith('/auth/')) and not permit_request(
        request.method, request.headers.get('host'), request.headers.get('origin'),
        request.headers.get('x-nexus-client')
    ):
        return JSONResponse({'detail': 'Untrusted local request.'}, status_code=403)
    return await call_next(request)

class TaskCreate(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    objective: str = Field(min_length=1, max_length=3000)
    assignee: str = 'Claude'

class TaskReview(BaseModel):
    decision: str
    submission_id: str
    remember: bool = False

class ProposalReview(BaseModel):
    decision: str

class Handoff(BaseModel):
    provider: str
    role: str = Field(min_length=1, max_length=120)
    objective: str = Field(min_length=1, max_length=4000)
    include_notes: bool = False

class HandoffResponse(BaseModel):
    text: str = Field(min_length=1, max_length=12000)

class Project(BaseModel):
    name: str = Field(min_length=1, max_length=120)

class Note(BaseModel):
    body: str = Field(min_length=1, max_length=8000)

class Brainstorm(BaseModel):
    project_id: str
    objective: str = Field(min_length=1, max_length=4000)
    agents: list[str] = Field(min_length=1, max_length=3)
    mode: str = 'simulation'
    rounds: int = 1

def actor(request):
    user = getattr(request.state, 'user', None)
    if not user:
        raise HTTPException(401, 'Sign in required.')
    return user

def project_owned(conn, project_id, user_id):
    try:
        key = UUID(str(project_id))
    except ValueError:
        raise HTTPException(400, 'Invalid project ID')
    if not conn.execute('SELECT 1 FROM projects WHERE id=%s AND user_id=%s', (key, user_id)).fetchone():
        raise HTTPException(404, 'Project not found')
    return key

def no_store(response):
    response.headers['Cache-Control'] = 'no-store'
    return response

def public_user(user):
    return {'id': str(user['id']), 'email': user['email'], 'csrf_token': user['csrf_token']}

async def credentials(request):
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(400, 'Enter a valid email and a password of 10–200 characters.')
    if not isinstance(body, dict):
        raise HTTPException(400, 'Enter a valid email and a password of 10–200 characters.')
    try:
        return normalize_email(body.get('email', '')), check_password(body.get('password', ''))
    except ValueError as exc:
        raise HTTPException(400, str(exc))

@app.post('/auth/signup', status_code=201)
async def signup(request: Request):
    if not auth_attempts.allow('signup', client_ip(request)):
        raise HTTPException(429, 'Too many attempts. Try again later.')
    email, password = await credentials(request)
    if not auth_attempts.allow('signup-email', email):
        raise HTTPException(429, 'Too many attempts. Try again later.')
    try:
        user, token = create_account(email, password)
    except DuplicateEmail:
        raise HTTPException(409, 'An account with that email already exists.')
    response = JSONResponse(public_user(user), status_code=201)
    apply_session_cookie(response, request, token)
    return no_store(response)

@app.post('/auth/login')
async def login(request: Request):
    if not auth_attempts.allow('login', client_ip(request)):
        raise HTTPException(429, 'Too many attempts. Try again later.')
    email, password = await credentials(request)
    if not auth_attempts.allow('login-email', email):
        raise HTTPException(429, 'Too many attempts. Try again later.')
    result = authenticate(email, password)
    if not result:
        raise HTTPException(401, 'Invalid email or password.')
    user, token = result
    response = JSONResponse(public_user(user))
    apply_session_cookie(response, request, token)
    return no_store(response)

@app.post('/auth/logout')
def logout(request: Request):
    user = session_user(request)
    if user and not csrf_ok(user['csrf_token'], request.headers.get('x-csrf-token')):
        raise HTTPException(403, 'CSRF check failed.')
    if user:
        delete_session(request)
    response = JSONResponse({'ok': True})
    clear_session_cookie(response, request)
    return no_store(response)

@app.get('/auth/me')
def me(request: Request):
    user = session_user(request)
    if not user:
        raise HTTPException(401, 'Sign in required.')
    return no_store(JSONResponse(public_user(user)))

@app.get('/api/health')
def health():
    with db() as c:
        c.execute('SELECT 1')
    return {'status': 'ok', 'mode': 'simulation', 'provider_calls': 0, 'extra_budget_usd': 0}

@app.get('/api/projects')
def projects(request: Request):
    user = actor(request)
    with db() as c:
        return c.execute('SELECT * FROM projects WHERE user_id=%s ORDER BY created_at', (user['id'],)).fetchall()

@app.post('/api/projects', status_code=201)
def create_project(p: Project, request: Request):
    user = actor(request)
    if not p.name.strip():
        raise HTTPException(400, 'Name is empty')
    with db() as c:
        return c.execute(
            'INSERT INTO projects (id, name, user_id) VALUES (%s, %s, %s) RETURNING *',
            (uuid4(), p.name.strip(), user['id']),
        ).fetchone()

@app.get('/api/projects/{project_id}/history')
def history(project_id: str, request: Request):
    user = actor(request)
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        return {
            'sessions': c.execute(
                'SELECT * FROM brainstorm_sessions WHERE project_id=%s AND user_id=%s ORDER BY created_at DESC LIMIT 50',
                (key, user['id']),
            ).fetchall(),
            'notes': c.execute(
                'SELECT * FROM notes WHERE project_id=%s AND user_id=%s ORDER BY created_at DESC LIMIT 100',
                (key, user['id']),
            ).fetchall(),
        }

@app.post('/api/projects/{project_id}/notes', status_code=201)
def note(project_id: str, n: Note, request: Request):
    user = actor(request)
    if not n.body.strip():
        raise HTTPException(400, 'Note is empty')
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        return c.execute(
            'INSERT INTO notes (id, project_id, body, user_id) VALUES (%s, %s, %s, %s) RETURNING *',
            (uuid4(), key, n.body.strip(), user['id']),
        ).fetchone()

@app.post('/api/brainstorm')
def brainstorm(b: Brainstorm, request: Request):
    user = actor(request)
    try:
        policy = authorize(b.mode, b.agents, b.rounds)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    if not b.objective.strip():
        raise HTTPException(400, 'Objective is empty')
    result = simulation_result(b.agents)
    result['policy'] = policy
    with db() as c:
        key = project_owned(c, b.project_id, user['id'])
        return c.execute(
            'INSERT INTO brainstorm_sessions (id, project_id, objective, result, user_id) VALUES (%s, %s, %s, %s, %s) RETURNING *',
            (uuid4(), key, b.objective, Jsonb(result), user['id']),
        ).fetchone()

@app.get('/api/projects/{project_id}/handoffs')
def handoffs(project_id: str, request: Request):
    user = actor(request)
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        return c.execute(
            'SELECT * FROM handoffs WHERE project_id=%s AND user_id=%s ORDER BY created_at DESC, id DESC LIMIT 100',
            (key, user['id']),
        ).fetchall()

@app.post('/api/projects/{project_id}/handoffs', status_code=201)
def create_handoff(project_id: str, h: Handoff, request: Request):
    user = actor(request)
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        notes = []
        if h.include_notes:
            notes = [n['body'] for n in c.execute(
                'SELECT body FROM notes WHERE project_id=%s AND user_id=%s ORDER BY created_at DESC, id DESC LIMIT 20',
                (key, user['id']),
            ).fetchall()]
        try:
            prompt = make_prompt(h.provider, h.role, h.objective, notes)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        return c.execute(
            'INSERT INTO handoffs (id, project_id, provider, role, objective, prompt, user_id) VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING *',
            (uuid4(), key, h.provider, h.role.strip(), h.objective.strip(), prompt, user['id']),
        ).fetchone()

@app.post('/api/projects/{project_id}/handoffs/{handoff_id}/response')
def complete_handoff(project_id: str, handoff_id: str, response: HandoffResponse, request: Request):
    user = actor(request)
    try:
        handoff_key = UUID(handoff_id)
    except ValueError:
        raise HTTPException(400, 'Invalid handoff ID')
    if not response.text.strip():
        raise HTTPException(400, 'Response is empty')
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        row = c.execute(
            'UPDATE handoffs SET response=%s, completed_at=now() WHERE id=%s AND project_id=%s AND user_id=%s AND response IS NULL RETURNING *',
            (response.text.strip(), handoff_key, key, user['id']),
        ).fetchone()
        if row:
            return row
        if c.execute('SELECT 1 FROM handoffs WHERE id=%s AND project_id=%s AND user_id=%s', (handoff_key, key, user['id'])).fetchone():
            raise HTTPException(409, 'This handoff already has a saved response.')
        raise HTTPException(404, 'Handoff not found')

@app.get('/api/projects/{project_id}/proposals')
def list_proposals(project_id: str, request: Request):
    user = actor(request)
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        return c.execute(
            "SELECT * FROM memory_proposals WHERE project_id=%s AND user_id=%s ORDER BY (status='pending') DESC, created_at DESC, id DESC LIMIT 100",
            (key, user['id']),
        ).fetchall()

@app.post('/api/projects/{project_id}/proposals/{proposal_id}/review')
def review_proposal(project_id: str, proposal_id: str, review: ProposalReview, request: Request):
    user = actor(request)
    try:
        pid = UUID(proposal_id)
        status = review_decision(review.decision)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        row = c.execute(
            'SELECT * FROM memory_proposals WHERE id=%s AND project_id=%s AND user_id=%s FOR UPDATE',
            (pid, key, user['id']),
        ).fetchone()
        if not row:
            raise HTTPException(404, 'Proposal not found')
        if row['status'] != 'pending':
            raise HTTPException(409, 'Proposal already reviewed')
        note_id = None
        if status == 'approved':
            note_id = uuid4()
            c.execute(
                'INSERT INTO notes (id, project_id, body, user_id) VALUES (%s, %s, %s, %s)',
                (note_id, key, approved_note(pid, row['source'], row['body']), user['id']),
            )
        return c.execute(
            'UPDATE memory_proposals SET status=%s, reviewed_at=now(), note_id=%s WHERE id=%s AND project_id=%s AND user_id=%s RETURNING *',
            (status, note_id, pid, key, user['id']),
        ).fetchone()

@app.get('/api/projects/{project_id}/tasks')
def list_tasks(project_id: str, request: Request):
    user = actor(request)
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        rows = c.execute(
            "SELECT * FROM tasks WHERE project_id=%s AND user_id=%s ORDER BY (status='accepted'), created_at DESC, id DESC LIMIT 100",
            (key, user['id']),
        ).fetchall()
        for row in rows:
            row['submissions'] = c.execute(
                'SELECT * FROM task_submissions WHERE task_id=%s AND user_id=%s ORDER BY created_at DESC, id DESC LIMIT 5',
                (row['id'], user['id']),
            ).fetchall()
        return rows

@app.post('/api/projects/{project_id}/tasks', status_code=201)
def create_task(project_id: str, task: TaskCreate, request: Request):
    user = actor(request)
    try:
        title, objective, assignee = task_fields(task.title, task.objective, task.assignee)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        c.execute('SELECT id FROM projects WHERE id=%s AND user_id=%s FOR UPDATE', (key, user['id']))
        n = c.execute(
            "SELECT count(*) AS n FROM tasks WHERE project_id=%s AND user_id=%s AND status<>'accepted'",
            (key, user['id']),
        ).fetchone()['n']
        if n >= MAX_OPEN_TASKS:
            raise HTTPException(409, 'Open task limit reached.')
        return c.execute(
            'INSERT INTO tasks (id, project_id, title, objective, assignee, user_id) VALUES (%s, %s, %s, %s, %s, %s) RETURNING *',
            (uuid4(), key, title, objective, assignee, user['id']),
        ).fetchone()

@app.post('/api/projects/{project_id}/tasks/{task_id}/review')
def review_task(project_id: str, task_id: str, review: TaskReview, request: Request):
    user = actor(request)
    try:
        task_id = task_key(task_id)
        submission_id = task_key(review.submission_id)
        status = reviewed_status(review.decision)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        c.execute('SELECT id FROM projects WHERE id=%s AND user_id=%s FOR UPDATE', (key, user['id']))
        task = c.execute(
            'SELECT * FROM tasks WHERE id=%s AND project_id=%s AND user_id=%s FOR UPDATE',
            (task_id, key, user['id']),
        ).fetchone()
        if not task:
            raise HTTPException(404, 'Task not found.')
        if task['status'] != 'submitted':
            raise HTTPException(409, 'Task is not awaiting review.')
        submission = c.execute(
            "UPDATE task_submissions SET status=%s, reviewed_at=now() WHERE id=%s AND task_id=%s AND user_id=%s AND status='pending' RETURNING id, body, source",
            ('accepted' if status == 'accepted' else 'returned', submission_id, task_id, user['id']),
        ).fetchone()
        if not submission:
            raise HTTPException(409, 'Submission is no longer pending.')
        if review.remember and status == 'accepted':
            raw = submission['body']
            excerpt = raw[:7400] + ('\n[Excerpt truncated; complete result remains in task history.]' if len(raw) > 7400 else '')
            body = f"Source: {submission['source']}; owner-accepted task {task_id}, submission {submission_id}\n\n{excerpt}"
            c.execute(
                'INSERT INTO notes (id, project_id, body, user_id) VALUES (%s, %s, %s, %s)',
                (uuid4(), key, body, user['id']),
            )
        return c.execute(
            'UPDATE tasks SET status=%s, claimed_at=NULL, updated_at=now() WHERE id=%s AND project_id=%s AND user_id=%s RETURNING *',
            (status, task_id, key, user['id']),
        ).fetchone()

def _kind(kind):
    if kind not in SECRET_KINDS:
        raise HTTPException(404, 'Unknown credential.')
    return kind

@app.get('/api/secrets')
def get_secrets(request: Request):
    user = actor(request)
    with db() as conn:
        rows = conn.execute('SELECT kind, updated_at FROM user_secrets WHERE user_id=%s', (user['id'],)).fetchall()
    found = {row['kind']: row['updated_at'] for row in rows}
    return [{'kind': kind, 'configured': kind in found, 'updated_at': found.get(kind)} for kind in SECRET_KINDS]

@app.post('/api/secrets/{kind}')
async def save_secret(kind: str, request: Request):
    user = actor(request)
    kind = _kind(kind)
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(400, 'Credential could not be saved.')
    if not isinstance(body, dict):
        raise HTTPException(400, 'Credential could not be saved.')
    try:
        ciphertext = encrypt_secret(body.get('value', ''))
    except RuntimeError:
        raise HTTPException(503, 'Secret storage is not configured.')
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    with db() as conn:
        conn.execute(
            'INSERT INTO user_secrets (id, user_id, kind, ciphertext) VALUES (%s, %s, %s, %s) '
            'ON CONFLICT (user_id, kind) DO UPDATE SET ciphertext=EXCLUDED.ciphertext, updated_at=now()',
            (uuid4(), user['id'], kind, ciphertext),
        )
    return {'kind': kind, 'configured': True}

@app.post('/api/secrets/{kind}/delete')
def delete_secret(kind: str, request: Request):
    user = actor(request)
    kind = _kind(kind)
    with db() as conn:
        conn.execute('DELETE FROM user_secrets WHERE user_id=%s AND kind=%s', (user['id'], kind))
    return {'kind': kind, 'configured': False}

@app.get('/api/mcp-tokens')
def get_mcp_tokens(request: Request):
    return list_mcp_tokens(actor(request)['id'])

@app.post('/api/mcp-tokens', status_code=201)
async def post_mcp_token(request: Request, response: Response):
    user = actor(request)
    try:
        body = await request.json()
    except Exception:
        raise HTTPException(400, 'Token name must be 1–80 characters.')
    if not isinstance(body, dict):
        raise HTTPException(400, 'Token name must be 1–80 characters.')
    try:
        name = token_name(body.get('name', ''))
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    created = create_mcp_token(user['id'], name)
    response.headers['Cache-Control'] = 'no-store'
    return created

@app.post('/api/mcp-tokens/{token_id}/revoke')
def revoke_token(token_id: str, request: Request):
    user = actor(request)
    try:
        key = UUID(token_id)
    except ValueError:
        raise HTTPException(400, 'Invalid token ID')
    row = revoke_mcp_token(user['id'], key)
    if not row:
        raise HTTPException(404, 'Token not found')
    return row
