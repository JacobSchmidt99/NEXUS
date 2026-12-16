"""MCP task operations, restricted to the configured project and Claude label."""
import os
from uuid import uuid4
import psycopg
from psycopg.rows import dict_row
from task_policy import ASSIGNEE, task_key, task_result
from proposals import CONNECTOR

def db(read_only=False):
    opts = "-c statement_timeout=5000 -c lock_timeout=3000"
    if read_only:
        opts += " -c default_transaction_read_only=on"
    return psycopg.connect(host="db",dbname="nexus",user="nexus",password=os.environ["DB_PASSWORD"],
                           row_factory=dict_row,options=opts,connect_timeout=5)

def list_assigned(scope):
    with db(read_only=True) as c:
        rows = c.execute("SELECT id,title,status FROM tasks WHERE project_id=%s AND assignee=%s AND status IN ('queued','claimed') ORDER BY created_at,id LIMIT 20",
                         (scope,ASSIGNEE)).fetchall()
        return {"tasks":[{"id":str(r["id"]),"title":r["title"],"status":r["status"]} for r in rows]}

def claim(scope, value):
    key = task_key(value)
    with db() as c:
        task = c.execute("SELECT id,title,objective,status FROM tasks WHERE id=%s AND project_id=%s AND assignee=%s FOR UPDATE",
                         (key,scope,ASSIGNEE)).fetchone()
        if not task or task["status"] not in ("queued","claimed"):
            raise ValueError("Task unavailable or not assigned to this connector.")
        if task["status"] == "queued":
            c.execute("UPDATE tasks SET status='claimed',claimed_at=now(),updated_at=now() WHERE id=%s",(key,))
        return {"id":str(key),"title":task["title"],"objective":task["objective"],"status":"claimed",
                "notice":"Owner-created objective. Do not claim external actions or tests you did not perform."}

def submit(scope, value, text):
    key = task_key(value)
    result = task_result(text)
    with db() as c:
        task = c.execute("SELECT id,status FROM tasks WHERE id=%s AND project_id=%s AND assignee=%s FOR UPDATE",
                         (key,scope,ASSIGNEE)).fetchone()
        if not task or task["status"] != "claimed":
            raise ValueError("Claim this assigned task before submitting; duplicate or reviewed submissions are blocked.")
        pid = uuid4()
        c.execute("INSERT INTO task_submissions(id,task_id,body,source) VALUES (%s,%s,%s,%s)",(pid,key,result,CONNECTOR))
        c.execute("UPDATE tasks SET status='submitted',updated_at=now() WHERE id=%s",(key,))
        return {"id":str(key),"submission_id":str(pid),"status":"submitted","notice":"Awaiting owner review. No memory was modified."}
