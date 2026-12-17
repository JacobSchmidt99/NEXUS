"""MCP task operations, restricted to the configured project and Claude label."""
from uuid import uuid4
from db import db as connect
from task_policy import ASSIGNEE, task_key, task_result
from proposals import CONNECTOR

def db(read_only=False):
    return connect(read_only=read_only, statement_timeout=5000, lock_timeout=0 if read_only else 3000)

def _user_clause(user_id, params):
    if user_id is None:
        return ''
    params.append(user_id)
    return ' AND user_id=%s'

def list_assigned(scope, user_id=None):
    params = [scope, ASSIGNEE]
    user_sql = _user_clause(user_id, params)
    with db(read_only=True) as c:
        rows = c.execute(
            "SELECT id,title,status FROM tasks WHERE project_id=%s AND assignee=%s AND status IN ('queued','claimed')"
            + user_sql + " ORDER BY created_at,id LIMIT 20",
            params,
        ).fetchall()
        return {"tasks":[{"id":str(r["id"]),"title":r["title"],"status":r["status"]} for r in rows]}

def claim(scope, value, user_id=None):
    key = task_key(value)
    params = [key, scope, ASSIGNEE]
    user_sql = _user_clause(user_id, params)
    with db() as c:
        task = c.execute(
            "SELECT id,title,objective,status,user_id FROM tasks WHERE id=%s AND project_id=%s AND assignee=%s"
            + user_sql + " FOR UPDATE",
            params,
        ).fetchone()
        if not task or task["status"] not in ("queued","claimed"):
            raise ValueError("Task unavailable or not assigned to this connector.")
        if task["status"] == "queued":
            c.execute("UPDATE tasks SET status='claimed',claimed_at=now(),updated_at=now() WHERE id=%s",(key,))
        return {"id":str(key),"title":task["title"],"objective":task["objective"],"status":"claimed",
                "notice":"Owner-created objective. Do not claim external actions or tests you did not perform."}

def submit(scope, value, text, user_id=None):
    key = task_key(value)
    result = task_result(text)
    params = [key, scope, ASSIGNEE]
    user_sql = _user_clause(user_id, params)
    with db() as c:
        task = c.execute(
            "SELECT id,status,user_id FROM tasks WHERE id=%s AND project_id=%s AND assignee=%s"
            + user_sql + " FOR UPDATE",
            params,
        ).fetchone()
        if not task or task["status"] != "claimed":
            raise ValueError("Claim this assigned task before submitting; duplicate or reviewed submissions are blocked.")
        pid = uuid4()
        c.execute(
            "INSERT INTO task_submissions(id,task_id,body,source,user_id) VALUES (%s,%s,%s,%s,%s)",
            (pid, key, result, CONNECTOR, task["user_id"]),
        )
        c.execute("UPDATE tasks SET status='submitted',updated_at=now() WHERE id=%s",(key,))
        return {"id":str(key),"submission_id":str(pid),"status":"submitted","notice":"Awaiting owner review. No memory was modified."}
