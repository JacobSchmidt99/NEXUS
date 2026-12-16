import os
from contextlib import asynccontextmanager
from uuid import uuid4
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from policy import authorize
from handoff import make_prompt, permit_request
from proposals import review_decision, approved_note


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
    yield

app = FastAPI(title='NEXUS Core', lifespan=lifespan)
@app.middleware('http')
async def local_browser_guard(request: Request, call_next):
    if request.url.path.startswith('/api/') and not permit_request(
        request.method, request.headers.get('host'), request.headers.get('origin'),
        request.headers.get('x-nexus-client')
    ):
        return JSONResponse({'detail': 'Untrusted local request.'}, status_code=403)
    return await call_next(request)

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
async def brainstorm(b: Brainstorm):
    try: policy=authorize(b.mode,b.agents,b.rounds)
    except ValueError as e: raise HTTPException(400,str(e))
    if not b.objective.strip(): raise HTTPException(400,'Objective is empty')
    with db() as c: key=project_exists(c,b.project_id)
    try:
        async with httpx.AsyncClient(timeout=15,trust_env=False) as client:
            r=await client.post(os.environ['WORKFLOW_URL'],json={'objective':b.objective,'agents':b.agents,'mode':'simulation'})
            r.raise_for_status(); result=r.json()
        if not isinstance(result,dict) or result.get('mode')!='simulation' or [x['agent'] for x in result['responses']]!=b.agents or not isinstance(result['consensus'],str): raise ValueError('Invalid workflow response')
    except (httpx.HTTPError,ValueError,KeyError,TypeError) as e:
        raise HTTPException(503,'Simulation workflow unavailable or invalid. Import and publish the bundled n8n workflow.') from e
    result['policy']=policy
    with db() as c:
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
