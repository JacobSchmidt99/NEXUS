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
from task_policy import task_fields, task_key, reviewed_status, MAX_OPEN_TASKS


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
