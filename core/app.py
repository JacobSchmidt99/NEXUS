import os
from contextlib import asynccontextmanager
from uuid import uuid4
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
import httpx
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from policy import authorize


def db():
    return psycopg.connect(host='db', dbname='nexus', user='nexus', password=os.environ['DB_PASSWORD'], row_factory=dict_row)

@asynccontextmanager
async def lifespan(app):
    with db() as c:
        c.execute('CREATE EXTENSION IF NOT EXISTS vector')
        c.execute('CREATE TABLE IF NOT EXISTS projects (id uuid PRIMARY KEY, name text NOT NULL, created_at timestamptz DEFAULT now())')
        c.execute('CREATE TABLE IF NOT EXISTS sessions (id uuid PRIMARY KEY, project_id uuid REFERENCES projects(id), objective text NOT NULL, result jsonb NOT NULL, created_at timestamptz DEFAULT now())')
        c.execute('CREATE TABLE IF NOT EXISTS notes (id uuid PRIMARY KEY, project_id uuid REFERENCES projects(id), body text NOT NULL, created_at timestamptz DEFAULT now())')
    yield

app = FastAPI(title='NEXUS Core', lifespan=lifespan)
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
