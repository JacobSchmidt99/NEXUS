import asyncio
import os
import queue
import threading
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from decimal import Decimal
from urllib.parse import urlparse
from uuid import UUID, uuid4
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse, StreamingResponse
from psycopg.errors import UniqueViolation
from psycopg.types.json import Jsonb
from pydantic import BaseModel, Field
from starlette.routing import Route
from policy import authorize, simulation_result
from handoff import make_prompt, permit_request
from proposals import approved_note, review_decision, MAX_PENDING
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
from siwc import (
    OAuthError, agent_name_from, begin_login, complete_login, configured_key,
    disconnect_login, fetch_discovery, fetch_jwks, official_endpoints, redirect_from,
    resource_from, resolve_endpoints, set_api_key, usable_access_token, refresh_login,
    clean_api_key,
)
from spend import (
    CapExceeded, cap_decision, charges_byok, daily_cap_from, money, output_limit_from,
    rates_for, start_of_month, static_xai_models, summarize,
)
from providers import (
    ProviderError, assemble_prompt, assign_active, bounded_text, complete_model,
    connection_view, detect_api_key_provider, encode_sse, fetch_model_list, guarded_estimate,
    https_base, merge_provider_streams, priced_models, proposal_draft, remembered_model,
    reserve_calls, resolve_active, route_targets, run_fanout, settle_usage, stream_model,
    verify_api_key,
)
from hub import hub_summary
from collab import (
    PROPOSAL_SOURCE as COLLAB_PROPOSAL_SOURCE,
    CollabCancelled, CollaborationError, cancel_run, finish_run, insert_output, insert_run,
    load_runs, parse_run_id, prepare_paid_call, required_run_id, run_cancelled, run_rounds,
    synthesis_excerpt,
)
from user_state import EncryptedUserStore


@asynccontextmanager
async def lifespan(app):
    with db() as conn:
        apply_migrations(conn)
    async with mcp_lifespan():
        yield

_ENDPOINTS = {"at": 0.0, "value": None}
_JWKS = {"at": 0.0, "value": None}
_MODELS = {}
NO_STORE = {"Cache-Control": "no-store"}

def state_store(user_id):
    return EncryptedUserStore(user_id)

def runtime_settings():
    return {
        "cap": daily_cap_from(os.environ.get("NEXUS_BYOK_DAILY_USD_CAP", "1.00")),
        "max_output": output_limit_from(os.environ.get("NEXUS_MAX_OUTPUT_TOKENS", "1024")),
        "openai_base": https_base(os.environ.get("NEXUS_OPENAI_API_BASE"), "https://api.openai.com/v1"),
        "xai_base": https_base(os.environ.get("NEXUS_XAI_BASE"), "https://api.x.ai/v1"),
    }

def oauth_endpoints(discover=False):
    now = time.time()
    if _ENDPOINTS["value"] and now - _ENDPOINTS["at"] < 3600 and not discover:
        return _ENDPOINTS["value"]
    discovery = None
    if discover and not os.environ.get("NEXUS_OPENAI_AUTHORIZE_URL"):
        issuer = (os.environ.get("NEXUS_OPENAI_ISSUER") or "https://auth.openai.com").rstrip("/")
        try:
            discovery = fetch_discovery(issuer)
        except Exception:
            discovery = None
    resolved = resolve_endpoints(os.environ, discovery)
    _ENDPOINTS.update(at=now, value=resolved)
    return resolved

def signing_keys():
    now = time.time()
    if _JWKS["value"] and now - _JWKS["at"] < 900:
        return _JWKS["value"]
    keys = fetch_jwks(oauth_endpoints()["jwks_uri"])
    _JWKS.update(at=now, value=keys)
    return keys

def usage_totals(c, user_id, now=None):
    clock = now or datetime.now(timezone.utc)
    rows = c.execute(
        "SELECT billing, input_tokens, output_tokens, estimated_usd, created_at FROM provider_usage WHERE user_id=%s AND created_at >= %s",
        (user_id, start_of_month(clock)),
    ).fetchall()
    return summarize(rows, clock)

def usage_ledger(c, user_id, now=None):
    """Per-provider usage rows for the hub. Same window as usage_totals."""
    clock = now or datetime.now(timezone.utc)
    return c.execute(
        "SELECT provider, billing, input_tokens, output_tokens, estimated_usd, created_at FROM provider_usage WHERE user_id=%s AND created_at >= %s",
        (user_id, start_of_month(clock)),
    ).fetchall()

def _remember_models(user_id, kind, loader, force):
    now = time.time()
    kind = (str(user_id), kind)
    hit = _MODELS.get(kind)
    if hit and not force and now - hit["at"] < hit["ttl"]:
        return hit["models"], hit["error"]
    try:
        models = loader()
        error = None
        ttl = 600
    except (ProviderError, OAuthError) as exc:
        models = hit["models"] if hit else []
        error = str(exc)
        ttl = 30
    _MODELS[kind] = {"at": now, "ttl": ttl, "models": models, "error": error}
    return models, error

def model_catalog(user_id, state, force=False):
    cfg = runtime_settings()
    catalog = {
        "chatgpt": [], "xai": static_xai_models(), "openai": [],
        "chatgpt_error": None, "openai_error": None, "xai_error": None,
    }
    account = state.get("account") or {}
    if account.get("access_token") and account.get("plan_usage_enabled"):
        def load_chatgpt():
            token = usable_access_token(
                state_store(user_id), endpoints=oauth_endpoints(), resource=resource_from(os.environ),
                jwks=signing_keys(), now=time.time(),
            )
            return fetch_model_list(cfg["openai_base"] + "/models", token)
        catalog["chatgpt"], catalog["chatgpt_error"] = _remember_models(user_id, "chatgpt", load_chatgpt, force)
    if configured_key(state, "xai"):
        def load_xai():
            found = priced_models(fetch_model_list(cfg["xai_base"] + "/models", configured_key(state, "xai")))
            return found or static_xai_models()
        catalog["xai"], catalog["xai_error"] = _remember_models(user_id, "xai", load_xai, force)
        if not catalog["xai"]:
            catalog["xai"] = static_xai_models()
    if configured_key(state, "openai"):
        def load_openai():
            return priced_models(fetch_model_list(cfg["openai_base"] + "/models", configured_key(state, "openai")))
        catalog["openai"], catalog["openai_error"] = _remember_models(user_id, "openai", load_openai, force)
    return catalog

def provider_snapshot(user_id, force=False):
    store = state_store(user_id)
    state = store.read()
    try:
        ends = oauth_endpoints(discover=False)
        host = urlparse(ends["authorization_endpoint"]).hostname or "auth.openai.com"
        official = official_endpoints(ends)
        catalog = model_catalog(user_id, state, force)
        state = store.read()
    except ValueError:
        host = "auth.openai.com"
        official = False
        catalog = {"chatgpt": [], "xai": static_xai_models(), "openai": [], "chatgpt_error": "Authorization settings are invalid.", "openai_error": None, "xai_error": None}
    cfg = runtime_settings()
    with db() as c:
        totals = usage_totals(c, user_id)
    return connection_view(
        state, totals=totals, cap=cfg["cap"], models=catalog, max_output=cfg["max_output"],
        authorize_host=host, official=official,
    ), state

def drop_reservation(reservation):
    if not reservation:
        return
    with db() as c:
        c.execute("DELETE FROM provider_usage WHERE id=%s", (reservation,))

def call_provider(user_id, provider, model, packed):
    cfg = runtime_settings()
    if provider == "chatgpt":
        token = usable_access_token(
            state_store(user_id), endpoints=oauth_endpoints(), resource=resource_from(os.environ),
            jwks=signing_keys(), now=time.time(),
        )
        credential, base = token, cfg["openai_base"]
    elif provider == "xai":
        credential, base = configured_key(state_store(user_id).read(), "xai"), cfg["xai_base"]
    else:
        credential, base = configured_key(state_store(user_id).read(), "openai"), cfg["openai_base"]
    return complete_model(
        provider, credential=credential, model=model, instructions=packed["instructions"],
        prompt=packed["prompt"], max_output=cfg["max_output"], base_url=base,
    )

def _collab_complete(user_id, provider, model, instructions, prompt):
    packed = {"instructions": instructions, "prompt": prompt}
    try:
        return call_provider(user_id, provider, model, packed)
    except ProviderError as exc:
        if exc.status != 401 or provider != "chatgpt":
            raise
        _JWKS["value"] = None
        refresh_login(
            state_store(user_id), endpoints=oauth_endpoints(), resource=resource_from(os.environ),
            jwks=signing_keys(), now=time.time(), force=True,
        )
        return call_provider(user_id, provider, model, packed)

def invoke_collab_model(user_id, project_id, provider, model, instructions, prompt):
    """One collaboration call. The daily cap is checked before a paid request is sent."""
    cfg = runtime_settings()
    estimate = Decimal("0")
    reservation = None
    if charges_byok(provider):
        with db() as c:
            # Same lock as single-turn chat so the account cap is one total.
            c.execute("SELECT pg_advisory_xact_lock(872341)")
            totals = usage_totals(c, user_id)
            estimate = prepare_paid_call(
                provider, model, instructions, prompt, cfg["max_output"],
                totals["byok_daily_usd"], cfg["cap"],
            )
            reservation = c.execute(
                """INSERT INTO provider_usage (id, project_id, user_id, provider, billing, model, input_tokens, output_tokens, estimated_usd)
                   VALUES (%s,%s,%s,%s,'byok',%s,0,0,%s) RETURNING id""",
                (uuid4(), project_id, user_id, provider, model, estimate),
            ).fetchone()["id"]
    try:
        text, usage = _collab_complete(user_id, provider, model, instructions, prompt)
    except Exception:
        drop_reservation(reservation)
        raise
    text = bounded_text(text)
    cost = settle_usage(provider, model, usage, estimate)
    billing = "chatgpt_plan" if provider == "chatgpt" else "byok"
    with db() as c:
        if reservation:
            c.execute(
                "UPDATE provider_usage SET input_tokens=%s, output_tokens=%s, estimated_usd=%s WHERE id=%s AND user_id=%s",
                (usage["input_tokens"], usage["output_tokens"], cost, reservation, user_id),
            )
        elif provider == "chatgpt":
            c.execute(
                """INSERT INTO provider_usage (id, project_id, user_id, provider, billing, model, input_tokens, output_tokens, estimated_usd)
                   VALUES (%s,%s,%s,'chatgpt','chatgpt_plan',%s,%s,%s,0)""",
                (uuid4(), project_id, user_id, model, usage["input_tokens"], usage["output_tokens"]),
            )
    return {
        "text": text,
        "usage": {
            "input_tokens": usage["input_tokens"],
            "output_tokens": usage["output_tokens"],
            "estimated_usd": money(cost),
            "billing": billing,
            "reported": bool(usage.get("reported")),
        },
    }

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

def insert_claude_task(conn, key, user_id, title, objective, assignee):
    conn.execute('SELECT id FROM projects WHERE id=%s AND user_id=%s FOR UPDATE', (key, user_id))
    n = conn.execute(
        "SELECT count(*) AS n FROM tasks WHERE project_id=%s AND user_id=%s AND status<>'accepted'",
        (key, user_id),
    ).fetchone()['n']
    if n >= MAX_OPEN_TASKS:
        raise HTTPException(409, 'Open task limit reached.')
    return conn.execute(
        'INSERT INTO tasks (id, project_id, title, objective, assignee, user_id) VALUES (%s, %s, %s, %s, %s, %s) RETURNING *',
        (uuid4(), key, title, objective, assignee, user_id),
    ).fetchone()

@app.post('/api/projects/{project_id}/tasks', status_code=201)
def create_task(project_id: str, task: TaskCreate, request: Request):
    user = actor(request)
    try:
        title, objective, assignee = task_fields(task.title, task.objective, task.assignee)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        return insert_claude_task(c, key, user['id'], title, objective, assignee)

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

class SignIn(BaseModel):
    purpose: str = "signin"

class ByokBody(BaseModel):
    provider: str = ""
    api_key: str = ""

class ActiveBody(BaseModel):
    provider: str
    model: str | None = None

class ChatBody(BaseModel):
    prompt: str = Field(min_length=1, max_length=3000)
    include_notes: bool = False
    model: str | None = None
    target: str | None = None

class CollabBody(BaseModel):
    prompt: str = Field(min_length=1, max_length=3000)
    include_notes: bool = False
    target: str | None = Field(default=None, max_length=32)
    model: str | None = Field(default=None, max_length=80)
    id: str | None = Field(default=None, max_length=80)

def private(payload, status_code=200):
    return JSONResponse(payload, status_code=status_code, headers=NO_STORE)

@app.get('/api/providers')
def provider_status(request: Request, refresh: bool = False):
    view, _state = provider_snapshot(actor(request)['id'], force=refresh)
    return private(view)

@app.get('/api/hub')
def hub_status(request: Request):
    user = actor(request)
    view, _state = provider_snapshot(user['id'])
    clock = datetime.now(timezone.utc)
    with db() as c:
        rows = usage_ledger(c, user['id'], clock)
    return private(hub_summary(view, rows, clock))

@app.post('/api/auth/chatgpt/start')
def chatgpt_start(body: SignIn, request: Request):
    user = actor(request)
    try:
        url = begin_login(
            state_store(user['id']), endpoints=oauth_endpoints(discover=True), redirect_uri=redirect_from(os.environ),
            resource=resource_from(os.environ), agent_name=agent_name_from(os.environ),
            purpose=body.purpose, now=time.time(),
        )
    except (OAuthError, ValueError) as exc:
        raise HTTPException(400, str(exc))
    return private({"authorize_url": url})

@app.get('/api/auth/chatgpt/callback')
def chatgpt_callback(request: Request, code: str | None = None, state: str | None = None, client_id: str | None = None, error: str | None = None, iss: str | None = None):
    user = actor(request)
    flag = "exchange"
    try:
        result = complete_login(
            state_store(user['id']),
            {"code": code or "", "state": state or "", "client_id": client_id or "", "error": error or "", "iss": iss or ""},
            endpoints=oauth_endpoints(), redirect_uri=redirect_from(os.environ),
            resource=resource_from(os.environ), jwks=signing_keys(), now=time.time(),
        )
        flag = "connected" if result["plan_usage_enabled"] else "plan_off"
        _MODELS.pop((str(user['id']), "chatgpt"), None)
    except OAuthError as exc:
        flag = exc.code if exc.code in {"denied", "state", "incomplete", "exchange", "identity"} else "exchange"
    except Exception:
        flag = "exchange"
    host = request.headers.get("host") or "127.0.0.1:3000"
    return RedirectResponse("http://" + host + "/?chatgpt=" + flag, status_code=303, headers=NO_STORE)

@app.post('/api/auth/chatgpt/disconnect')
def chatgpt_disconnect(request: Request):
    user = actor(request)
    result = disconnect_login(state_store(user['id']), endpoints=oauth_endpoints())
    _MODELS.pop((str(user['id']), "chatgpt"), None)
    view, _state = provider_snapshot(user['id'])
    view["revocation_confirmed"] = bool(result["revoked"])
    return private(view)

@app.post('/api/providers/byok')
def save_byok(body: ByokBody, request: Request):
    user = actor(request)
    raw = (body.api_key or "").strip()
    provider = (body.provider or "").strip()
    if raw:
        try:
            key = clean_api_key(raw)
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        detected = detect_api_key_provider(key)
        if not detected:
            raise HTTPException(400, "The API key prefix was not recognized. The key was not saved.")
        if provider and provider != detected:
            raise HTTPException(400, "The API key does not match the selected provider. The key was not saved.")
        provider = detected
        cfg = runtime_settings()
        base = cfg["xai_base"] if provider == "xai" else cfg["openai_base"]
        try:
            verify_api_key(provider, key, base)
        except ProviderError as exc:
            raise HTTPException(exc.status, str(exc))
    elif provider not in ("xai", "openai"):
        raise HTTPException(400, "Choose a saved API key to remove.")
    try:
        with state_store(user['id']).exclusive() as (data, save):
            set_api_key(data, provider, raw)
            save()
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    _MODELS.pop((str(user['id']), provider), None)
    view, _state = provider_snapshot(user['id'], force=True)
    return private(view)

@app.post('/api/providers/active')
def save_active(body: ActiveBody, request: Request):
    user = actor(request)
    view, state = provider_snapshot(user['id'])
    account = state.get("account") or {}
    try:
        with state_store(user['id']).exclusive() as (data, save):
            assign_active(
                data, body.provider, body.model, view["models"].get(body.provider) or [],
                connected=bool(account.get("access_token")), plan=bool(account.get("plan_usage_enabled")),
                xai_key=bool(configured_key(data, "xai")), openai_key=bool(configured_key(data, "openai")),
            )
            save()
    except ProviderError as exc:
        raise HTTPException(exc.status, str(exc))
    refreshed, _state = provider_snapshot(user['id'])
    return private(refreshed)

@app.get('/api/projects/{project_id}/chat')
def list_chat(project_id: str, request: Request):
    user = actor(request)
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        return c.execute(
            """SELECT * FROM (SELECT * FROM chat_turns WHERE project_id=%s AND user_id=%s ORDER BY created_at DESC, id DESC LIMIT 50) recent
               ORDER BY created_at ASC, id ASC""",
            (key, user['id']),
        ).fetchall()

def _error_text(exc):
    if isinstance(exc, HTTPException):
        return exc.status_code, exc.detail if isinstance(exc.detail, str) else "Request failed."
    return getattr(exc, "status", 502), str(exc)


def remember_choice(user_id, provider, model, single):
    with state_store(user_id).exclusive() as (data, save):
        remembered = data.get("provider_models")
        if not isinstance(remembered, dict):
            remembered = {}
        changed = remembered.get(provider) != model
        remembered[provider] = model
        data["provider_models"] = remembered
        if single and resolve_active(data) == provider and data.get("active_model") != model:
            data["active_model"] = model
            changed = True
        if changed:
            save()


def _readiness(state, view):
    account = state.get("account") or {}
    byok = state.get("byok") or {}
    return {
        "connected": bool(account.get("access_token")),
        "plan": bool(view["chatgpt"]["plan_usage_enabled"]),
        "xai_key": bool(byok.get("xai")),
        "openai_key": bool(byok.get("openai")),
        "models": view.get("models") or {},
    }


@app.post('/api/projects/{project_id}/chat')
def chat(project_id: str, body: ChatBody, request: Request):
    user = actor(request)
    view, state = provider_snapshot(user['id'])
    requested = body.target or resolve_active(state)
    try:
        targets = route_targets(requested, **_readiness(state, view))
    except ProviderError as exc:
        raise HTTPException(exc.status, str(exc))
    live = [name for name in targets if name != "mcp"]
    bundle = requested == "all"
    if not live:
        raise HTTPException(409, "No live model is selected. The prompt was not sent.")
    plans = []
    model_errors = []
    for provider in live:
        available = view["models"].get(provider) or []
        explicit = None if bundle else body.model
        try:
            chosen = remembered_model(state, provider, available, explicit)
        except ProviderError as exc:
            if not bundle:
                raise HTTPException(exc.status, str(exc))
            model_errors.append({"provider": provider, "detail": str(exc), "status": exc.status})
            continue
        if charges_byok(provider) and rates_for(chosen) is None:
            message = f"No local price for {chosen}. The API call was not sent."
            if not bundle:
                raise HTTPException(400, message)
            model_errors.append({"provider": provider, "detail": message, "status": 400})
            continue
        plans.append((provider, chosen))
    if not plans and not bundle:
        raise HTTPException(409, "The selected provider is not ready. Nothing was sent.")
    cfg = runtime_settings()
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        notes = []
        if body.include_notes:
            notes = [row["body"] for row in c.execute(
                "SELECT body FROM notes WHERE project_id=%s AND user_id=%s ORDER BY created_at DESC, id DESC LIMIT 20",
                (key, user['id']),
            ).fetchall()]
    try:
        packed = assemble_prompt(body.prompt, notes, body.include_notes)
    except ValueError as exc:
        raise HTTPException(400, str(exc))

    def attempt_live(provider, chosen, fanout, task_id):
        reservation = None
        estimate = Decimal("0")
        if charges_byok(provider):
            try:
                estimate = guarded_estimate(chosen, packed["instructions"], packed["prompt"], cfg["max_output"])
                with db() as c:
                    c.execute("SELECT pg_advisory_xact_lock(872341)")
                    totals = usage_totals(c, user['id'])
                    cap_decision(totals["byok_daily_usd"], estimate, cfg["cap"])
                    reservation = c.execute(
                        """INSERT INTO provider_usage (id, project_id, user_id, provider, billing, model, input_tokens, output_tokens, estimated_usd)
                           VALUES (%s,%s,%s,%s,'byok',%s,0,0,%s) RETURNING id""",
                        (uuid4(), key, user['id'], provider, chosen, estimate),
                    ).fetchone()["id"]
            except CapExceeded as exc:
                raise HTTPException(402, str(exc))
            except ProviderError as exc:
                raise HTTPException(exc.status, str(exc))
        try:
            text, usage = call_provider(user['id'], provider, chosen, packed)
        except ProviderError as exc:
            if exc.status == 401 and provider == "chatgpt":
                _JWKS["value"] = None
                try:
                    refresh_login(
                        state_store(user['id']), endpoints=oauth_endpoints(), resource=resource_from(os.environ),
                        jwks=signing_keys(), now=time.time(), force=True,
                    )
                    text, usage = call_provider(user['id'], provider, chosen, packed)
                except (ProviderError, OAuthError) as retry:
                    drop_reservation(reservation)
                    raise HTTPException(getattr(retry, "status", 401), str(retry))
            else:
                drop_reservation(reservation)
                raise HTTPException(exc.status, str(exc))
        except OAuthError as exc:
            drop_reservation(reservation)
            raise HTTPException(401, str(exc))
        text = bounded_text(text)
        cost = settle_usage(provider, chosen, usage, estimate)
        billing = "chatgpt_plan" if provider == "chatgpt" else "byok"
        usage_json = {
            "input_tokens": usage["input_tokens"], "output_tokens": usage["output_tokens"],
            "estimated_usd": money(cost), "billing": billing, "reported": bool(usage.get("reported")),
            "model": chosen, "provider": provider,
        }
        if fanout:
            usage_json["fanout"] = fanout
        if task_id:
            usage_json["task_id"] = str(task_id)
        with db() as c:
            if reservation:
                c.execute(
                    "UPDATE provider_usage SET input_tokens=%s, output_tokens=%s, estimated_usd=%s WHERE id=%s AND user_id=%s",
                    (usage["input_tokens"], usage["output_tokens"], cost, reservation, user['id']),
                )
            elif provider == "chatgpt":
                c.execute(
                    """INSERT INTO provider_usage (id, project_id, user_id, provider, billing, model, input_tokens, output_tokens, estimated_usd)
                       VALUES (%s,%s,%s,'chatgpt','chatgpt_plan',%s,%s,%s,0)""",
                    (uuid4(), key, user['id'], chosen, usage["input_tokens"], usage["output_tokens"]),
                )
            turn = c.execute(
                """INSERT INTO chat_turns (id, project_id, user_id, provider, model, prompt, response, usage)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *""",
                (uuid4(), key, user['id'], provider, chosen, packed["prompt"], text, Jsonb(usage_json)),
            ).fetchone()
        return turn

    if not bundle:
        provider, chosen = plans[0]
        turn = attempt_live(provider, chosen, None, None)
        remember_choice(user['id'], provider, chosen, True)
        return turn

    task = None
    errors = list(model_errors)
    fanout = str(uuid4())
    try:
        title = " ".join(packed["prompt"].split())[:116]
        with db() as c:
            task = insert_claude_task(c, key, user['id'], title, packed["prompt"], "Claude")
    except HTTPException as exc:
        _status, detail = _error_text(exc)
        errors.append({"provider": "mcp", "detail": detail, "status": _status})
    task_id = task["id"] if task else None
    jobs = []
    for provider, chosen in plans:
        def run(provider=provider, chosen=chosen):
            return attempt_live(provider, chosen, fanout, task_id)
        jobs.append((provider, run))
    done, failed = run_fanout(jobs)
    turns = []
    for item in done:
        turns.append(item["value"])
        remember_choice(user['id'], item["provider"], item["value"]["model"], False)
    for item in failed:
        status, detail = _error_text(item["error"])
        errors.append({"provider": item["provider"], "detail": detail, "status": status})
    if not turns and task is None:
        status = errors[0]["status"] if errors else 409
        if len(errors) > 1:
            detail = " ".join(f"{item['provider']}: {item['detail']}" for item in errors)
        else:
            detail = errors[0]["detail"] if errors else "Nothing was sent."
        raise HTTPException(status, detail)
    return {
        "turns": turns,
        "task": task,
        "errors": [{"provider": item["provider"], "detail": item["detail"]} for item in errors],
    }


def _jsonable(value):
    if isinstance(value, dict):
        return {key: _jsonable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, Decimal):
        return money(value)
    return value


@app.post('/api/projects/{project_id}/chat/stream')
async def chat_stream(project_id: str, body: ChatBody, request: Request):
    """Stream live tokens as Server-Sent Events. The JSON chat route stays unchanged."""
    user = actor(request)
    view, state = provider_snapshot(user['id'])
    requested = body.target or resolve_active(state)
    try:
        targets = route_targets(requested, **_readiness(state, view))
    except ProviderError as exc:
        raise HTTPException(exc.status, str(exc))
    live = [name for name in targets if name != "mcp"]
    bundle = requested == "all"
    if not live:
        raise HTTPException(409, "No live model is selected. The prompt was not sent.")
    plans = []
    early = []
    for provider in live:
        available = view["models"].get(provider) or []
        explicit = None if bundle else body.model
        try:
            chosen = remembered_model(state, provider, available, explicit)
        except ProviderError as exc:
            if not bundle:
                raise HTTPException(exc.status, str(exc))
            early.append({"provider": provider, "detail": str(exc), "status": exc.status})
            continue
        if charges_byok(provider) and rates_for(chosen) is None:
            message = f"No local price for {chosen}. The API call was not sent."
            if not bundle:
                raise HTTPException(400, message)
            early.append({"provider": provider, "detail": message, "status": 400})
            continue
        plans.append((provider, chosen))
    if not plans and not bundle:
        raise HTTPException(409, "The selected provider is not ready. Nothing was sent.")
    cfg = runtime_settings()
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        notes = []
        if body.include_notes:
            notes = [row["body"] for row in c.execute(
                "SELECT body FROM notes WHERE project_id=%s AND user_id=%s ORDER BY created_at DESC, id DESC LIMIT 20",
                (key, user['id']),
            ).fetchall()]
    try:
        packed = assemble_prompt(body.prompt, notes, body.include_notes)
    except ValueError as exc:
        raise HTTPException(400, str(exc))

    estimates = {}
    priced = []
    for provider, chosen in plans:
        if charges_byok(provider):
            try:
                estimates[provider] = guarded_estimate(chosen, packed["instructions"], packed["prompt"], cfg["max_output"])
            except ProviderError as exc:
                if not bundle:
                    raise HTTPException(exc.status, str(exc))
                early.append({"provider": provider, "detail": str(exc), "status": exc.status})
                continue
        else:
            estimates[provider] = Decimal("0")
        priced.append((provider, chosen))

    admitted_pairs = []
    with db() as c:
        c.execute("SELECT pg_advisory_xact_lock(872341)")
        totals = usage_totals(c, user['id'])
        admitted, blocked = reserve_calls(
            [provider for provider, _chosen in priced],
            spent=totals["byok_daily_usd"], cap=cfg["cap"], estimates=estimates,
        )
        allowed = {item["provider"]: item["estimate"] for item in admitted}
        running = totals["byok_daily_usd"]
        for provider, chosen in priced:
            if provider not in allowed:
                continue
            estimate = allowed[provider]
            reservation = None
            if charges_byok(provider):
                try:
                    cap_decision(running, estimate, cfg["cap"])
                except CapExceeded as exc:
                    early.append({"provider": provider, "detail": str(exc), "status": 402})
                    continue
                running += estimate
                reservation = c.execute(
                    """INSERT INTO provider_usage (id, project_id, user_id, provider, billing, model, input_tokens, output_tokens, estimated_usd)
                       VALUES (%s,%s,%s,%s,'byok',%s,0,0,%s) RETURNING id""",
                    (uuid4(), key, user['id'], provider, chosen, estimate),
                ).fetchone()["id"]
            admitted_pairs.append((provider, chosen, estimate, reservation))
        for item in blocked:
            if any(error["provider"] == item["provider"] for error in early):
                continue
            early.append({"provider": item["provider"], "detail": str(item["error"]), "status": 402})

    task = None
    fanout = str(uuid4()) if bundle else None
    if bundle:
        try:
            title = " ".join(packed["prompt"].split())[:116]
            with db() as c:
                task = insert_claude_task(c, key, user['id'], title, packed["prompt"], "Claude")
        except HTTPException as exc:
            _status, detail = _error_text(exc)
            early.append({"provider": "mcp", "detail": detail, "status": _status})
    if not admitted_pairs and task is None:
        status = early[0]["status"] if early else 409
        if len(early) > 1:
            detail = " ".join(f"{item['provider']}: {item['detail']}" for item in early)
        else:
            detail = early[0]["detail"] if early else "Nothing was sent."
        raise HTTPException(status, detail)

    task_id = task["id"] if task else None
    cancel = threading.Event()
    closers = []
    closers_lock = threading.Lock()

    def add_closer(fn):
        with closers_lock:
            closers.append(fn)

    def close_upstreams():
        with closers_lock:
            fns = list(closers)
        for fn in fns:
            try:
                fn()
            except Exception:
                pass

    def open_provider_stream(provider, chosen):
        produced = {"yes": False}

        def once():
            try:
                if provider == "chatgpt":
                    token = usable_access_token(
                        state_store(user['id']), endpoints=oauth_endpoints(), resource=resource_from(os.environ),
                        jwks=signing_keys(), now=time.time(),
                    )
                    credential, base = token, cfg["openai_base"]
                elif provider == "xai":
                    credential, base = configured_key(state_store(user['id']).read(), "xai"), cfg["xai_base"]
                else:
                    credential, base = configured_key(state_store(user['id']).read(), "openai"), cfg["openai_base"]
            except OAuthError as exc:
                raise ProviderError(str(exc), 401, "unauthorized") from exc
            return stream_model(
                provider, credential=credential, model=chosen, instructions=packed["instructions"],
                prompt=packed["prompt"], max_output=cfg["max_output"], base_url=base,
                cancel=cancel, on_open=add_closer,
            )

        def pull(gen):
            while True:
                if cancel.is_set():
                    raise ProviderError("Stopped.", 499, "cancelled")
                try:
                    item = next(gen)
                except StopIteration as stop:
                    return stop.value
                produced["yes"] = True
                yield item

        gen = None
        try:
            gen = once()
            return (yield from pull(gen))
        except ProviderError as exc:
            if produced["yes"] or cancel.is_set() or exc.status != 401 or provider != "chatgpt":
                raise
        finally:
            if gen is not None:
                gen.close()
                gen = None
        _JWKS["value"] = None
        try:
            refresh_login(
                state_store(user['id']), endpoints=oauth_endpoints(), resource=resource_from(os.environ),
                jwks=signing_keys(), now=time.time(), force=True,
            )
        except OAuthError as exc:
            raise ProviderError(str(exc), 401, "unauthorized") from exc
        gen = once()
        try:
            return (yield from pull(gen))
        finally:
            gen.close()

    def save_turn(provider, chosen, estimate, reservation, text, usage):
        text = bounded_text(text)
        cost = settle_usage(provider, chosen, usage, estimate)
        billing = "chatgpt_plan" if provider == "chatgpt" else "byok"
        usage_json = {
            "input_tokens": usage["input_tokens"], "output_tokens": usage["output_tokens"],
            "estimated_usd": money(cost), "billing": billing, "reported": bool(usage.get("reported")),
            "model": chosen, "provider": provider,
        }
        if fanout:
            usage_json["fanout"] = fanout
        if task_id:
            usage_json["task_id"] = str(task_id)
        with db() as c:
            if reservation:
                c.execute(
                    "UPDATE provider_usage SET input_tokens=%s, output_tokens=%s, estimated_usd=%s WHERE id=%s AND user_id=%s",
                    (usage["input_tokens"], usage["output_tokens"], cost, reservation, user['id']),
                )
            elif provider == "chatgpt":
                c.execute(
                    """INSERT INTO provider_usage (id, project_id, user_id, provider, billing, model, input_tokens, output_tokens, estimated_usd)
                       VALUES (%s,%s,%s,'chatgpt','chatgpt_plan',%s,%s,%s,0)""",
                    (uuid4(), key, user['id'], chosen, usage["input_tokens"], usage["output_tokens"]),
                )
            return c.execute(
                """INSERT INTO chat_turns (id, project_id, user_id, provider, model, prompt, response, usage)
                   VALUES (%s,%s,%s,%s,%s,%s,%s,%s) RETURNING *""",
                (uuid4(), key, user['id'], provider, chosen, packed["prompt"], text, Jsonb(usage_json)),
            ).fetchone()

    def iter_saved_stream(provider, chosen, estimate, reservation):
        saved = False
        try:
            text, usage = yield from open_provider_stream(provider, chosen)
            turn = save_turn(provider, chosen, estimate, reservation, text, usage)
            saved = True
            try:
                remember_choice(user['id'], provider, chosen, not bundle)
            except Exception:
                pass
            return _jsonable(turn)
        finally:
            if not saved:
                drop_reservation(reservation)

    jobs = []
    for provider, chosen, estimate, reservation in admitted_pairs:
        def factory(provider=provider, chosen=chosen, estimate=estimate, reservation=reservation):
            return iter_saved_stream(provider, chosen, estimate, reservation)
        jobs.append((provider, factory))

    async def generate():
        task_view = None
        if task is not None:
            task_view = _jsonable(dict(task))
            task_view["submissions"] = []
        ready = {
            "providers": [{"provider": provider, "model": chosen} for provider, chosen, _estimate, _reservation in admitted_pairs],
            "fanout": fanout,
            "task": task_view,
        }
        errors = [{"provider": item["provider"], "detail": item["detail"]} for item in early]
        try:
            yield encode_sse("ready", ready)
            for item in early:
                yield encode_sse("error", {"provider": item["provider"], "detail": item["detail"], "status": item["status"]})
            outbox = queue.Queue()

            def pump():
                try:
                    for event in merge_provider_streams(jobs, cancel=cancel):
                        outbox.put(event)
                except Exception:
                    outbox.put({
                        "event": "error", "provider": "model",
                        "detail": "The model stopped before it finished.", "status": 502, "code": "incomplete",
                    })
                finally:
                    outbox.put(None)

            threading.Thread(target=pump, daemon=True).start()

            def take():
                return outbox.get(timeout=0.3)

            while True:
                if await request.is_disconnected():
                    cancel.set()
                    close_upstreams()
                    break
                try:
                    event = await asyncio.get_running_loop().run_in_executor(None, take)
                except queue.Empty:
                    continue
                if event is None:
                    break
                if event["event"] == "done":
                    turn = event.get("result")
                    payload = {"provider": event["provider"], "turn": turn}
                elif event["event"] == "error":
                    errors.append({"provider": event["provider"], "detail": event["detail"]})
                    payload = {"provider": event["provider"], "detail": event["detail"], "status": event.get("status", 502)}
                else:
                    payload = {"provider": event["provider"], "text": event.get("text") or ""}
                yield encode_sse(event["event"], payload)
            yield encode_sse("end", {"errors": errors})
        finally:
            cancel.set()
            close_upstreams()

    return StreamingResponse(
        generate(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-store",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )

@app.post('/api/projects/{project_id}/chat/{turn_id}/propose', status_code=201)
def propose_chat(project_id: str, turn_id: str, request: Request):
    user = actor(request)
    try:
        turn_key = UUID(turn_id)
    except ValueError:
        raise HTTPException(400, "Invalid chat ID")
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        c.execute("SELECT id FROM projects WHERE id=%s AND user_id=%s FOR UPDATE", (key, user['id']))
        turn = c.execute(
            "SELECT response FROM chat_turns WHERE id=%s AND project_id=%s AND user_id=%s",
            (turn_key, key, user['id']),
        ).fetchone()
        if not turn:
            raise HTTPException(404, "Chat reply not found.")
        try:
            body, source = proposal_draft(turn["response"])
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        existing = c.execute(
            "SELECT * FROM memory_proposals WHERE project_id=%s AND user_id=%s AND body=%s AND status='pending' LIMIT 1",
            (key, user['id'], body),
        ).fetchone()
        if existing:
            return existing
        count = c.execute(
            "SELECT count(*) AS n FROM memory_proposals WHERE project_id=%s AND user_id=%s AND status='pending'",
            (key, user['id']),
        ).fetchone()["n"]
        if count >= MAX_PENDING:
            raise HTTPException(409, "Pending proposal limit reached. Review existing suggestions first.")
        return c.execute(
            "INSERT INTO memory_proposals (id, project_id, user_id, source, body) VALUES (%s,%s,%s,%s,%s) RETURNING *",
            (uuid4(), key, user['id'], source, body),
        ).fetchone()

def _collab_run_id(value, optional):
    try:
        return parse_run_id(value) if optional else required_run_id(value)
    except CollaborationError as exc:
        raise HTTPException(400, str(exc))

def _owned_collab(conn, project_id, run_id, user_id):
    key = project_owned(conn, project_id, user_id)
    run_key = _collab_run_id(run_id, False)
    return key, run_key

def _close_collab(run_id, user_id, status, synthesizer, synthesis, error):
    with db() as c:
        finish_run(c, run_id, user_id, status=status, synthesizer=synthesizer, synthesis=synthesis, error=error)

@app.post('/api/projects/{project_id}/collab', status_code=201)
def start_collab(project_id: str, body: CollabBody, request: Request):
    user = actor(request)
    run_id = _collab_run_id(body.id, True)
    view, state = provider_snapshot(user['id'])
    requested = body.target or resolve_active(state)
    try:
        targets = route_targets(requested, **_readiness(state, view))
    except ProviderError as exc:
        raise HTTPException(exc.status, str(exc))
    live = [name for name in targets if name != "mcp"]
    if not live:
        raise HTTPException(409, "Collaboration needs a connected live model. Nothing was sent.")
    bundle = requested == "all"
    plans, plan_errors = [], []
    for provider in live:
        available = view["models"].get(provider) or []
        explicit = None if bundle else body.model
        try:
            chosen = remembered_model(state, provider, available, explicit)
        except ProviderError as exc:
            if not bundle:
                raise HTTPException(exc.status, str(exc))
            plan_errors.append({"provider": provider, "model": None, "error": str(exc)})
            continue
        if charges_byok(provider) and rates_for(chosen) is None:
            message = f"No local price for {chosen}. The API call was not sent."
            if not bundle:
                raise HTTPException(400, message)
            plan_errors.append({"provider": provider, "model": chosen, "error": message})
            continue
        plans.append({"provider": provider, "model": chosen})
    if not plans:
        if plan_errors:
            raise HTTPException(409, " ".join(f"{row['provider']}: {row['error']}" for row in plan_errors))
        raise HTTPException(409, "No live model is ready. Nothing was sent.")
    try:
        prompt = assemble_prompt(body.prompt, [], False)["prompt"]
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        notes = []
        if body.include_notes:
            notes = [row["body"] for row in c.execute(
                "SELECT body FROM notes WHERE project_id=%s AND user_id=%s ORDER BY created_at DESC, id DESC LIMIT 20",
                (key, user['id']),
            ).fetchall()]
        task, task_error = None, None
        if "mcp" in targets:
            try:
                title = " ".join(prompt.split())[:116] or "Collaboration"
                task = insert_claude_task(c, key, user['id'], title, prompt, "Claude")
            except HTTPException as exc:
                task_error = exc.detail if isinstance(exc.detail, str) else "Claude was not queued."
        alone = len(plans) == 1 and not plan_errors
        try:
            insert_run(
                c, run_id, user['id'], key, prompt, body.include_notes, alone,
                task["id"] if task else None, task_error,
            )
        except UniqueViolation:
            raise HTTPException(409, "That collaboration id is already in use.")

    def cancelled():
        with db() as c:
            return run_cancelled(c, run_id, user['id'])

    def on_output(round_index, role, row):
        with db() as c:
            insert_output(c, uuid4(), run_id, user['id'], round_index, role, row)

    def call(provider, model, instructions, user_prompt):
        if cancelled():
            raise CollabCancelled()
        return invoke_collab_model(user['id'], key, provider, model, instructions, user_prompt)

    try:
        result = run_rounds(
            plans, prompt, notes, include_notes=body.include_notes, call=call, cancelled=cancelled,
            on_output=on_output, prefailed=plan_errors, self_critique=alone,
        )
    except CollaborationError as exc:
        _close_collab(run_id, user['id'], "failed", None, None, str(exc))
        raise HTTPException(400, str(exc))
    except Exception:
        _close_collab(run_id, user['id'], "failed", None, None, "The collaboration stopped because of an internal error.")
        raise
    error = None
    if result["status"] == "failed":
        error = "The collaboration did not produce a final synthesis."
    _close_collab(run_id, user['id'], result["status"], result["synthesizer"], result["synthesis"], error)
    single = not bundle
    for row in result["rounds"][0]["outputs"] + result["rounds"][1]["outputs"] + result["rounds"][2]["outputs"]:
        if row.get("status") == "ok" and row.get("model"):
            remember_choice(user['id'], row["provider"], row["model"], single)
    with db() as c:
        found = load_runs(c, user['id'], key, run_id)
    if not found:
        raise HTTPException(404, "Collaboration not found.")
    return private(found[0], 201)

@app.get('/api/projects/{project_id}/collab')
def list_collab(project_id: str, request: Request):
    user = actor(request)
    with db() as c:
        key = project_owned(c, project_id, user['id'])
        return private(load_runs(c, user['id'], key))

@app.get('/api/projects/{project_id}/collab/{run_id}')
def get_collab(project_id: str, run_id: str, request: Request):
    user = actor(request)
    with db() as c:
        key, run_key = _owned_collab(c, project_id, run_id, user['id'])
        found = load_runs(c, user['id'], key, run_key)
    if not found:
        raise HTTPException(404, "Collaboration not found.")
    return private(found[0])

@app.post('/api/projects/{project_id}/collab/{run_id}/cancel')
def cancel_collab(project_id: str, run_id: str, request: Request):
    user = actor(request)
    with db() as c:
        key, run_key = _owned_collab(c, project_id, run_id, user['id'])
        current = c.execute(
            "SELECT status FROM collab_runs WHERE id=%s AND user_id=%s AND project_id=%s",
            (run_key, user['id'], key),
        ).fetchone()
        if not current:
            raise HTTPException(404, "Collaboration not found.")
        if current["status"] != "running":
            raise HTTPException(409, "This collaboration is no longer running.")
        cancel_run(c, run_key, user['id'], key)
        found = load_runs(c, user['id'], key, run_key)
    return private(found[0])

@app.post('/api/projects/{project_id}/collab/{run_id}/propose', status_code=201)
def propose_collab(project_id: str, run_id: str, request: Request):
    user = actor(request)
    with db() as c:
        key, run_key = _owned_collab(c, project_id, run_id, user['id'])
        c.execute("SELECT id FROM projects WHERE id=%s AND user_id=%s FOR UPDATE", (key, user['id']))
        run = c.execute(
            "SELECT status, synthesis FROM collab_runs WHERE id=%s AND project_id=%s AND user_id=%s",
            (run_key, key, user['id']),
        ).fetchone()
        if not run:
            raise HTTPException(404, "Collaboration not found.")
        if run["status"] == "running":
            raise HTTPException(409, "This collaboration is still running.")
        try:
            body = synthesis_excerpt(run["synthesis"])
        except CollaborationError as exc:
            raise HTTPException(400, str(exc))
        existing = c.execute(
            "SELECT * FROM memory_proposals WHERE project_id=%s AND user_id=%s AND body=%s AND status='pending' LIMIT 1",
            (key, user['id'], body),
        ).fetchone()
        if existing:
            return existing
        count = c.execute(
            "SELECT count(*) AS n FROM memory_proposals WHERE project_id=%s AND user_id=%s AND status='pending'",
            (key, user['id']),
        ).fetchone()["n"]
        if count >= MAX_PENDING:
            raise HTTPException(409, "Pending proposal limit reached. Review existing suggestions first.")
        return c.execute(
            "INSERT INTO memory_proposals (id, project_id, user_id, source, body) VALUES (%s,%s,%s,%s,%s) RETURNING *",
            (uuid4(), key, user['id'], COLLAB_PROPOSAL_SOURCE, body),
        ).fetchone()
