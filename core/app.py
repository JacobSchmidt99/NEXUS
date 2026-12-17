import os
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from decimal import Decimal
from urllib.parse import urlparse
from uuid import UUID, uuid4
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field
from policy import authorize, simulation_result
from handoff import make_prompt, permit_request
from proposals import review_decision, approved_note, MAX_PENDING
from task_policy import task_fields, task_key, reviewed_status, MAX_OPEN_TASKS
from siwc import (
    OAuthError, StateStore, agent_name_from, begin_login, complete_login, configured_key,
    disconnect_login, fetch_discovery, fetch_jwks, official_endpoints, redirect_from,
    resource_from, resolve_endpoints, set_api_key, usable_access_token, refresh_login,
)
from spend import (
    CapExceeded, cap_decision, charges_byok, daily_cap_from, money, output_limit_from,
    rates_for, start_of_month, static_xai_models, summarize,
)
from providers import (
    ProviderError, assemble_prompt, assign_active, bounded_text, choose_model, complete_model,
    connection_view, fetch_model_list, guarded_estimate, https_base, priced_models,
    proposal_draft, resolve_active, settle_usage,
)


def db():
    return psycopg.connect(host='db', dbname='nexus', user='nexus', password=os.environ['DB_PASSWORD'], row_factory=dict_row)

@asynccontextmanager
async def lifespan(app):
    with db() as c:
        c.execute('CREATE EXTENSION IF NOT EXISTS vector')
        c.execute('CREATE TABLE IF NOT EXISTS projects (id uuid PRIMARY KEY, name text NOT NULL, created_at timestamptz DEFAULT now())')
        c.execute('CREATE TABLE IF NOT EXISTS sessions (id uuid PRIMARY KEY, project_id uuid REFERENCES projects(id), objective text NOT NULL, result jsonb NOT NULL, created_at timestamptz DEFAULT now())')
        c.execute('CREATE TABLE IF NOT EXISTS notes (id uuid PRIMARY KEY, project_id uuid REFERENCES projects(id), body text NOT NULL, created_at timestamptz DEFAULT now())')
        c.execute("""CREATE TABLE IF NOT EXISTS handoffs (id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id), provider text NOT NULL, role text NOT NULL, objective text NOT NULL, prompt text NOT NULL, response text, created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz)""")
        c.execute("""CREATE TABLE IF NOT EXISTS memory_proposals (
            id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id),
            source text NOT NULL, body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 6000),
            status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
            created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz,
            note_id uuid REFERENCES notes(id)
        )""")
        c.execute("CREATE INDEX IF NOT EXISTS memory_proposals_project_status_idx ON memory_proposals(project_id,status,created_at)")
        c.execute("""CREATE TABLE IF NOT EXISTS tasks (
          id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id),
          title text NOT NULL, objective text NOT NULL, assignee text NOT NULL,
          status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','claimed','submitted','accepted')),
          created_at timestamptz NOT NULL DEFAULT now(), claimed_at timestamptz, updated_at timestamptz NOT NULL DEFAULT now()
        )""")
        c.execute("""CREATE TABLE IF NOT EXISTS task_submissions (
          id uuid PRIMARY KEY, task_id uuid NOT NULL REFERENCES tasks(id),
          body text NOT NULL, source text NOT NULL,
          status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','returned')),
          created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz
        )""")
        c.execute("CREATE INDEX IF NOT EXISTS tasks_project_status_idx ON tasks(project_id,status,created_at)")
        c.execute("CREATE UNIQUE INDEX IF NOT EXISTS task_one_pending_submission_idx ON task_submissions(task_id) WHERE status='pending'")
        c.execute("""CREATE TABLE IF NOT EXISTS chat_turns (
          id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id),
          provider text NOT NULL, model text NOT NULL, prompt text NOT NULL, response text NOT NULL,
          usage jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
        )""")
        c.execute("CREATE INDEX IF NOT EXISTS chat_turns_project_idx ON chat_turns(project_id, created_at)")
        c.execute("""CREATE TABLE IF NOT EXISTS provider_usage (
          id uuid PRIMARY KEY, project_id uuid REFERENCES projects(id),
          provider text NOT NULL, billing text NOT NULL CHECK (billing IN ('byok','chatgpt_plan')),
          model text NOT NULL, input_tokens integer NOT NULL DEFAULT 0, output_tokens integer NOT NULL DEFAULT 0,
          estimated_usd numeric(14,6) NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now()
        )""")
        c.execute("CREATE INDEX IF NOT EXISTS provider_usage_created_idx ON provider_usage(created_at)")
    yield

_ENDPOINTS = {"at": 0.0, "value": None}
_JWKS = {"at": 0.0, "value": None}
_MODELS = {}
NO_STORE = {"Cache-Control": "no-store"}

def state_store():
    directory = os.environ.get("NEXUS_STATE_DIR") or os.path.join(os.path.expanduser("~"), ".nexus")
    return StateStore(directory)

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

def usage_totals(c, now=None):
    clock = now or datetime.now(timezone.utc)
    rows = c.execute(
        "SELECT billing, input_tokens, output_tokens, estimated_usd, created_at FROM provider_usage WHERE created_at >= %s",
        (start_of_month(clock),),
    ).fetchall()
    return summarize(rows, clock)

def _remember_models(kind, loader, force):
    now = time.time()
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

def model_catalog(state, force=False):
    cfg = runtime_settings()
    catalog = {
        "chatgpt": [], "xai": static_xai_models(), "openai": [],
        "chatgpt_error": None, "openai_error": None, "xai_error": None,
    }
    account = state.get("account") or {}
    if account.get("access_token") and account.get("plan_usage_enabled"):
        def load_chatgpt():
            token = usable_access_token(
                state_store(), endpoints=oauth_endpoints(), resource=resource_from(os.environ),
                jwks=signing_keys(), now=time.time(),
            )
            return fetch_model_list(cfg["openai_base"] + "/models", token)
        catalog["chatgpt"], catalog["chatgpt_error"] = _remember_models("chatgpt", load_chatgpt, force)
    if configured_key(state, "xai"):
        def load_xai():
            found = priced_models(fetch_model_list(cfg["xai_base"] + "/models", configured_key(state, "xai")))
            return found or static_xai_models()
        catalog["xai"], catalog["xai_error"] = _remember_models("xai", load_xai, force)
        if not catalog["xai"]:
            catalog["xai"] = static_xai_models()
    if configured_key(state, "openai"):
        def load_openai():
            return priced_models(fetch_model_list(cfg["openai_base"] + "/models", configured_key(state, "openai")))
        catalog["openai"], catalog["openai_error"] = _remember_models("openai", load_openai, force)
    return catalog

def provider_snapshot(force=False):
    store = state_store()
    state = store.read()
    try:
        ends = oauth_endpoints(discover=False)
        host = urlparse(ends["authorization_endpoint"]).hostname or "auth.openai.com"
        official = official_endpoints(ends)
        catalog = model_catalog(state, force)
        state = store.read()
    except ValueError:
        host = "auth.openai.com"
        official = False
        catalog = {"chatgpt": [], "xai": static_xai_models(), "openai": [], "chatgpt_error": "Authorization settings are invalid.", "openai_error": None, "xai_error": None}
    cfg = runtime_settings()
    with db() as c:
        totals = usage_totals(c)
    return connection_view(
        state, totals=totals, cap=cfg["cap"], models=catalog, max_output=cfg["max_output"],
        authorize_host=host, official=official,
    ), state

def drop_reservation(reservation):
    if not reservation:
        return
    with db() as c:
        c.execute("DELETE FROM provider_usage WHERE id=%s", (reservation,))

def call_provider(provider, model, packed):
    cfg = runtime_settings()
    if provider == "chatgpt":
        token = usable_access_token(
            state_store(), endpoints=oauth_endpoints(), resource=resource_from(os.environ),
            jwks=signing_keys(), now=time.time(),
        )
        credential, base = token, cfg["openai_base"]
    elif provider == "xai":
        credential, base = configured_key(state_store().read(), "xai"), cfg["xai_base"]
    else:
        credential, base = configured_key(state_store().read(), "openai"), cfg["openai_base"]
    return complete_model(
        provider, credential=credential, model=model, instructions=packed["instructions"],
        prompt=packed["prompt"], max_output=cfg["max_output"], base_url=base,
    )

app = FastAPI(title='NEXUS Core', lifespan=lifespan)
@app.middleware('http')
async def local_browser_guard(request: Request, call_next):
    if request.url.path.startswith('/api/') and not permit_request(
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
    name: str = Field(min_length=1,max_length=120)
class Note(BaseModel):
    body: str = Field(min_length=1,max_length=8000)
class Brainstorm(BaseModel):
    project_id: str
    objective: str = Field(min_length=1,max_length=4000)
    agents: list[str] = Field(min_length=1,max_length=3)
    mode: str = 'simulation'
    rounds: int = 1

def project_exists(c, project_id):
    from uuid import UUID
    try: key = UUID(project_id)
    except ValueError: raise HTTPException(400,'Invalid project ID')
    if not c.execute('SELECT 1 FROM projects WHERE id=%s',(key,)).fetchone():
        raise HTTPException(404,'Project not found')
    return key

@app.get('/api/health')
def health():
    with db() as c: c.execute('SELECT 1')
    return {'status':'ok','mode':'simulation','provider_calls':0,'extra_budget_usd':0}
@app.get('/api/projects')
def projects():
    with db() as c: return c.execute('SELECT * FROM projects ORDER BY created_at').fetchall()
@app.post('/api/projects',status_code=201)
def create_project(p: Project):
    if not p.name.strip(): raise HTTPException(400,'Name is empty')
    with db() as c: return c.execute('INSERT INTO projects(id,name) VALUES (%s,%s) RETURNING *',(uuid4(),p.name.strip())).fetchone()
@app.get('/api/projects/{project_id}/history')
def history(project_id: str):
    with db() as c:
        key=project_exists(c,project_id)
        return {'sessions':c.execute('SELECT * FROM sessions WHERE project_id=%s ORDER BY created_at DESC LIMIT 50',(key,)).fetchall(),'notes':c.execute('SELECT * FROM notes WHERE project_id=%s ORDER BY created_at DESC LIMIT 100',(key,)).fetchall()}
@app.post('/api/projects/{project_id}/notes',status_code=201)
def note(project_id: str,n: Note):
    if not n.body.strip(): raise HTTPException(400,'Note is empty')
    with db() as c:
        key=project_exists(c,project_id)
        return c.execute('INSERT INTO notes(id,project_id,body) VALUES (%s,%s,%s) RETURNING *',(uuid4(),key,n.body.strip())).fetchone()
@app.post('/api/brainstorm')
def brainstorm(b: Brainstorm):
    try: policy=authorize(b.mode,b.agents,b.rounds)
    except ValueError as e: raise HTTPException(400,str(e))
    if not b.objective.strip(): raise HTTPException(400,'Objective is empty')
    result=simulation_result(b.agents)
    result['policy']=policy
    with db() as c:
        key=project_exists(c,b.project_id)
        return c.execute('INSERT INTO sessions(id,project_id,objective,result) VALUES (%s,%s,%s,%s) RETURNING *',(uuid4(),key,b.objective,Jsonb(result))).fetchone()

@app.get('/api/projects/{project_id}/handoffs')
def handoffs(project_id: str):
    with db() as c:
        key = project_exists(c, project_id)
        return c.execute('SELECT * FROM handoffs WHERE project_id=%s ORDER BY created_at DESC,id DESC LIMIT 100', (key,)).fetchall()

@app.post('/api/projects/{project_id}/handoffs', status_code=201)
def create_handoff(project_id: str, h: Handoff):
    with db() as c:
        key = project_exists(c, project_id)
        notes = []
        if h.include_notes:
            notes = [n['body'] for n in c.execute(
                'SELECT body FROM notes WHERE project_id=%s ORDER BY created_at DESC,id DESC LIMIT 20', (key,)
            ).fetchall()]
        try:
            prompt = make_prompt(h.provider, h.role, h.objective, notes)
        except ValueError as e:
            raise HTTPException(400, str(e))
        return c.execute(
            'INSERT INTO handoffs(id,project_id,provider,role,objective,prompt) VALUES (%s,%s,%s,%s,%s,%s) RETURNING *',
            (uuid4(),key,h.provider,h.role.strip(),h.objective.strip(),prompt)
        ).fetchone()

@app.post('/api/projects/{project_id}/handoffs/{handoff_id}/response')
def complete_handoff(project_id: str, handoff_id: str, response: HandoffResponse):
    from uuid import UUID
    try:
        handoff_key = UUID(handoff_id)
    except ValueError:
        raise HTTPException(400, 'Invalid handoff ID')
    if not response.text.strip():
        raise HTTPException(400, 'Response is empty')
    with db() as c:
        key = project_exists(c, project_id)
        row = c.execute(
            'UPDATE handoffs SET response=%s,completed_at=now() WHERE id=%s AND project_id=%s AND response IS NULL RETURNING *',
            (response.text.strip(),handoff_key,key)
        ).fetchone()
        if row:
            return row
        if c.execute('SELECT 1 FROM handoffs WHERE id=%s AND project_id=%s', (handoff_key,key)).fetchone():
            raise HTTPException(409, 'This handoff already has a saved response.')
        raise HTTPException(404, 'Handoff not found')

@app.get('/api/projects/{project_id}/proposals')
def list_proposals(project_id: str):
    with db() as c:
        key = project_exists(c, project_id)
        return c.execute(
            "SELECT * FROM memory_proposals WHERE project_id=%s ORDER BY (status='pending') DESC,created_at DESC,id DESC LIMIT 100",
            (key,)
        ).fetchall()

@app.post('/api/projects/{project_id}/proposals/{proposal_id}/review')
def review_proposal(project_id: str, proposal_id: str, review: ProposalReview):
    from uuid import UUID
    try:
        pid = UUID(proposal_id)
        status = review_decision(review.decision)
    except ValueError as e:
        raise HTTPException(400, str(e))
    with db() as c:
        key = project_exists(c, project_id)
        row = c.execute(
            "SELECT * FROM memory_proposals WHERE id=%s AND project_id=%s FOR UPDATE",
            (pid,key)
        ).fetchone()
        if not row:
            raise HTTPException(404, 'Proposal not found')
        if row['status'] != 'pending':
            raise HTTPException(409, 'Proposal already reviewed')
        note_id = None
        if status == 'approved':
            note_id = uuid4()
            c.execute("INSERT INTO notes(id,project_id,body) VALUES (%s,%s,%s)",
                      (note_id,key,approved_note(pid,row['source'],row['body'])))
        return c.execute(
            "UPDATE memory_proposals SET status=%s,reviewed_at=now(),note_id=%s WHERE id=%s AND project_id=%s RETURNING *",
            (status,note_id,pid,key)
        ).fetchone()

@app.get('/api/projects/{project_id}/tasks')
def list_tasks(project_id: str):
    with db() as c:
        key = project_exists(c, project_id)
        rows = c.execute("SELECT * FROM tasks WHERE project_id=%s ORDER BY (status='accepted'),created_at DESC,id DESC LIMIT 100", (key,)).fetchall()
        for row in rows:
            row['submissions'] = c.execute("SELECT * FROM task_submissions WHERE task_id=%s ORDER BY created_at DESC,id DESC LIMIT 5", (row['id'],)).fetchall()
        return rows

@app.post('/api/projects/{project_id}/tasks', status_code=201)
def create_task(project_id: str, task: TaskCreate):
    try:
        title,objective,assignee = task_fields(task.title,task.objective,task.assignee)
    except ValueError as e:
        raise HTTPException(400,str(e))
    with db() as c:
        key = project_exists(c, project_id)
        c.execute("SELECT id FROM projects WHERE id=%s FOR UPDATE", (key,))
        n = c.execute("SELECT count(*) AS n FROM tasks WHERE project_id=%s AND status<>'accepted'", (key,)).fetchone()['n']
        if n >= MAX_OPEN_TASKS:
            raise HTTPException(409,"Open task limit reached.")
        return c.execute("INSERT INTO tasks(id,project_id,title,objective,assignee) VALUES (%s,%s,%s,%s,%s) RETURNING *",
                         (uuid4(),key,title,objective,assignee)).fetchone()

@app.post('/api/projects/{project_id}/tasks/{task_id}/review')
def review_task(project_id: str, task_id: str, review: TaskReview):
    try:
        task_id = task_key(task_id)
        submission_id = task_key(review.submission_id)
        status = reviewed_status(review.decision)
    except ValueError as e:
        raise HTTPException(400,str(e))
    with db() as c:
        key = project_exists(c, project_id)
        c.execute("SELECT id FROM projects WHERE id=%s FOR UPDATE", (key,))
        task = c.execute("SELECT * FROM tasks WHERE id=%s AND project_id=%s FOR UPDATE", (task_id,key)).fetchone()
        if not task:
            raise HTTPException(404,"Task not found.")
        if task['status'] != 'submitted':
            raise HTTPException(409,"Task is not awaiting review.")
        submission = c.execute("UPDATE task_submissions SET status=%s,reviewed_at=now() WHERE id=%s AND task_id=%s AND status='pending' RETURNING id,body,source",
                               ('accepted' if status=='accepted' else 'returned',submission_id,task_id)).fetchone()
        if not submission:
            raise HTTPException(409,"Submission is no longer pending.")
        if review.remember and status == 'accepted':
            raw = submission['body']
            excerpt = raw[:7400] + ('\n[Excerpt truncated; complete result remains in task history.]' if len(raw)>7400 else '')
            body = f"Source: {submission['source']}; owner-accepted task {task_id}, submission {submission_id}\n\n{excerpt}"
            c.execute("INSERT INTO notes(id,project_id,body) VALUES (%s,%s,%s)",(uuid4(),key,body))
        return c.execute("UPDATE tasks SET status=%s,claimed_at=NULL,updated_at=now() WHERE id=%s AND project_id=%s RETURNING *",
                         (status,task_id,key)).fetchone()

class SignIn(BaseModel):
    purpose: str = "signin"

class ByokBody(BaseModel):
    provider: str
    api_key: str = ""

class ActiveBody(BaseModel):
    provider: str
    model: str | None = None

class ChatBody(BaseModel):
    prompt: str = Field(min_length=1, max_length=3000)
    include_notes: bool = False
    model: str | None = None

def private(payload, status_code=200):
    return JSONResponse(payload, status_code=status_code, headers=NO_STORE)

@app.get('/api/providers')
def provider_status(refresh: bool = False):
    view, _state = provider_snapshot(force=refresh)
    return private(view)

@app.post('/api/auth/chatgpt/start')
def chatgpt_start(body: SignIn):
    try:
        url = begin_login(
            state_store(), endpoints=oauth_endpoints(discover=True), redirect_uri=redirect_from(os.environ),
            resource=resource_from(os.environ), agent_name=agent_name_from(os.environ),
            purpose=body.purpose, now=time.time(),
        )
    except (OAuthError, ValueError) as exc:
        raise HTTPException(400, str(exc))
    return private({"authorize_url": url})

@app.get('/api/auth/chatgpt/callback')
def chatgpt_callback(code: str | None = None, state: str | None = None, client_id: str | None = None, error: str | None = None, iss: str | None = None):
    flag = "exchange"
    try:
        result = complete_login(
            state_store(),
            {"code": code or "", "state": state or "", "client_id": client_id or "", "error": error or "", "iss": iss or ""},
            endpoints=oauth_endpoints(), redirect_uri=redirect_from(os.environ),
            resource=resource_from(os.environ), jwks=signing_keys(), now=time.time(),
        )
        flag = "connected" if result["plan_usage_enabled"] else "plan_off"
        _MODELS.pop("chatgpt", None)
    except OAuthError as exc:
        flag = exc.code if exc.code in {"denied", "state", "incomplete", "exchange", "identity"} else "exchange"
    except Exception:
        flag = "exchange"
    return RedirectResponse("http://127.0.0.1:3000/?chatgpt=" + flag, status_code=303, headers=NO_STORE)

@app.post('/api/auth/chatgpt/disconnect')
def chatgpt_disconnect():
    result = disconnect_login(state_store(), endpoints=oauth_endpoints())
    _MODELS.pop("chatgpt", None)
    view, _state = provider_snapshot()
    view["revocation_confirmed"] = bool(result["revoked"])
    return private(view)

@app.post('/api/providers/byok')
def save_byok(body: ByokBody):
    try:
        with state_store().exclusive() as (data, save):
            set_api_key(data, body.provider, body.api_key)
            save()
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    _MODELS.pop(body.provider, None)
    view, _state = provider_snapshot(force=True)
    return private(view)

@app.post('/api/providers/active')
def save_active(body: ActiveBody):
    view, state = provider_snapshot(force=True)
    account = state.get("account") or {}
    try:
        with state_store().exclusive() as (data, save):
            assign_active(
                data, body.provider, body.model, view["models"].get(body.provider) or [],
                connected=bool(account.get("access_token")), plan=bool(account.get("plan_usage_enabled")),
                xai_key=bool(configured_key(data, "xai")), openai_key=bool(configured_key(data, "openai")),
            )
            save()
    except ProviderError as exc:
        raise HTTPException(exc.status, str(exc))
    refreshed, _state = provider_snapshot()
    return private(refreshed)

@app.get('/api/projects/{project_id}/chat')
def list_chat(project_id: str):
    with db() as c:
        key = project_exists(c, project_id)
        return c.execute(
            """SELECT * FROM (SELECT * FROM chat_turns WHERE project_id=%s ORDER BY created_at DESC, id DESC LIMIT 50) recent
               ORDER BY created_at ASC, id ASC""",
            (key,),
        ).fetchall()

@app.post('/api/projects/{project_id}/chat')
def chat(project_id: str, body: ChatBody):
    _view, state = provider_snapshot()
    provider = resolve_active(state)
    if provider == "mcp":
        raise HTTPException(409, "No live model is selected. The prompt was not sent.")
    cfg = runtime_settings()
    if provider == "chatgpt" and not _view["chatgpt"]["plan_usage_enabled"]:
        raise HTTPException(409, "ChatGPT plan usage is not enabled. Enable it, or choose an API key. Nothing was sent.")
    if not _view["ready"] or _view["active"]["provider"] != provider:
        raise HTTPException(409, "The selected provider is not ready. Nothing was sent.")
    available = _view["models"].get(provider) or []
    try:
        chosen = choose_model(body.model or state.get("active_model"), available)
    except ProviderError as exc:
        raise HTTPException(exc.status, str(exc))
    if charges_byok(provider) and rates_for(chosen) is None:
        raise HTTPException(400, f"No local price for {chosen}. The API call was not sent.")
    with db() as c:
        key = project_exists(c, project_id)
        notes = []
        if body.include_notes:
            notes = [row["body"] for row in c.execute(
                "SELECT body FROM notes WHERE project_id=%s ORDER BY created_at DESC, id DESC LIMIT 20", (key,)
            ).fetchall()]
    try:
        packed = assemble_prompt(body.prompt, notes, body.include_notes)
    except ValueError as exc:
        raise HTTPException(400, str(exc))
    reservation = None
    estimate = Decimal("0")
    if charges_byok(provider):
        try:
            estimate = guarded_estimate(chosen, packed["instructions"], packed["prompt"], cfg["max_output"])
            with db() as c:
                c.execute("SELECT pg_advisory_xact_lock(872341)")
                totals = usage_totals(c)
                cap_decision(totals["byok_daily_usd"], estimate, cfg["cap"])
                reservation = c.execute(
                    """INSERT INTO provider_usage (id, project_id, provider, billing, model, input_tokens, output_tokens, estimated_usd)
                       VALUES (%s,%s,%s,'byok',%s,0,0,%s) RETURNING id""",
                    (uuid4(), key, provider, chosen, estimate),
                ).fetchone()["id"]
        except CapExceeded as exc:
            raise HTTPException(402, str(exc))
        except ProviderError as exc:
            raise HTTPException(exc.status, str(exc))
    try:
        text, usage = call_provider(provider, chosen, packed)
    except ProviderError as exc:
        if exc.status == 401 and provider == "chatgpt":
            _JWKS["value"] = None
            try:
                refresh_login(
                    state_store(), endpoints=oauth_endpoints(), resource=resource_from(os.environ),
                    jwks=signing_keys(), now=time.time(), force=True,
                )
                text, usage = call_provider(provider, chosen, packed)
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
    with db() as c:
        if reservation:
            c.execute(
                "UPDATE provider_usage SET input_tokens=%s, output_tokens=%s, estimated_usd=%s WHERE id=%s",
                (usage["input_tokens"], usage["output_tokens"], cost, reservation),
            )
        elif provider == "chatgpt":
            c.execute(
                """INSERT INTO provider_usage (id, project_id, provider, billing, model, input_tokens, output_tokens, estimated_usd)
                   VALUES (%s,%s,'chatgpt','chatgpt_plan',%s,%s,%s,0)""",
                (uuid4(), key, chosen, usage["input_tokens"], usage["output_tokens"]),
            )
        turn = c.execute(
            """INSERT INTO chat_turns (id, project_id, provider, model, prompt, response, usage)
               VALUES (%s,%s,%s,%s,%s,%s,%s) RETURNING *""",
            (uuid4(), key, provider, chosen, packed["prompt"], text, Jsonb(usage_json)),
        ).fetchone()
    if state.get("active_model") != chosen:
        with state_store().exclusive() as (data, save):
            if resolve_active(data) == provider:
                data["active_model"] = chosen
                save()
    return turn

@app.post('/api/projects/{project_id}/chat/{turn_id}/propose', status_code=201)
def propose_chat(project_id: str, turn_id: str):
    try:
        turn_key = UUID(turn_id)
    except ValueError:
        raise HTTPException(400, "Invalid chat ID")
    with db() as c:
        key = project_exists(c, project_id)
        c.execute("SELECT id FROM projects WHERE id=%s FOR UPDATE", (key,))
        turn = c.execute("SELECT response FROM chat_turns WHERE id=%s AND project_id=%s", (turn_key, key)).fetchone()
        if not turn:
            raise HTTPException(404, "Chat reply not found.")
        try:
            body, source = proposal_draft(turn["response"])
        except ValueError as exc:
            raise HTTPException(400, str(exc))
        existing = c.execute(
            "SELECT * FROM memory_proposals WHERE project_id=%s AND body=%s AND status='pending' LIMIT 1",
            (key, body),
        ).fetchone()
        if existing:
            return existing
        count = c.execute("SELECT count(*) AS n FROM memory_proposals WHERE project_id=%s AND status='pending'", (key,)).fetchone()["n"]
        if count >= MAX_PENDING:
            raise HTTPException(409, "Pending proposal limit reached. Review existing suggestions first.")
        return c.execute(
            "INSERT INTO memory_proposals (id, project_id, source, body) VALUES (%s,%s,%s,%s) RETURNING *",
            (uuid4(), key, source, body),
        ).fetchone()
