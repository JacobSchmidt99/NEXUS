"""Collaboration persistence, spend-cap isolation, and per-user scope against PostgreSQL."""
import asyncio
import os
import unittest
from decimal import Decimal
from unittest.mock import patch
from uuid import uuid4

import httpx
import psycopg
from cryptography.fernet import Fernet
from fastapi import HTTPException
from httpx import ASGITransport
from psycopg.rows import dict_row

from auth import auth_attempts
from collab import finish_run
from db import db

PASSWORD = "nexus-test-password"
MASTER = Fernet.generate_key().decode()
client = None


class _Cookies:
    def __init__(self, api):
        self.api = api

    def clear(self):
        self.api.jar = httpx.Cookies()


class Api:
    """Call the ASGI app without a second MCP lifespan."""

    def __init__(self, app):
        self.app = app
        self.jar = httpx.Cookies()
        self.cookies = _Cookies(self)

    def _request(self, method, path, payload, csrf):
        async def _go():
            headers = {"Origin": "http://testserver", "X-Nexus-Client": "nexus-local"}
            if csrf:
                headers["X-CSRF-Token"] = csrf
            transport = ASGITransport(app=self.app)
            async with httpx.AsyncClient(
                transport=transport, base_url="http://testserver", cookies=self.jar, headers=headers,
            ) as session:
                return await session.request(method, path, json=payload)
        response = asyncio.run(_go())
        self.jar.update(response.cookies)
        return response

    def post(self, path, json=None, headers=None):
        csrf = (headers or {}).get("X-CSRF-Token")
        return self._request("POST", path, json, csrf)

    def get(self, path):
        return self._request("GET", path, None, None)


def admin_conn():
    return psycopg.connect(
        host="127.0.0.1", dbname="postgres", user="nexus", password=PASSWORD,
        row_factory=dict_row, connect_timeout=3, autocommit=True,
    )


def setUpModule():
    global client
    os.environ["DB_PASSWORD"] = PASSWORD
    os.environ["NEXUS_DB_HOST"] = "127.0.0.1"
    os.environ["NEXUS_DB_NAME"] = "nexus_auth"
    os.environ["NEXUS_DB_USER"] = "nexus"
    os.environ["NEXUS_MASTER_KEY"] = MASTER
    os.environ["NEXUS_PUBLIC_ORIGIN"] = "http://testserver"
    os.environ["NEXUS_SECURE_COOKIES"] = "0"
    os.environ["NEXUS_BYOK_DAILY_USD_CAP"] = "1.00"
    try:
        conn = admin_conn()
    except Exception as exc:
        raise unittest.SkipTest(f"PostgreSQL is not available ({exc})")
    if not conn.execute("SELECT 1 FROM pg_database WHERE datname='nexus_auth'").fetchone():
        conn.execute("CREATE DATABASE nexus_auth OWNER nexus")
    conn.close()
    from app import app
    from migrate import apply_migrations
    with db() as migrated:
        apply_migrations(migrated)
    client = Api(app)


def tearDownModule():
    return None


def truncate():
    with db() as conn:
        conn.execute(
            "TRUNCATE users, projects, notes, handoffs, memory_proposals, tasks, task_submissions, "
            "brainstorm_sessions, chats, messages, chat_turns, provider_usage, collab_runs, collab_outputs "
            "RESTART IDENTITY CASCADE"
        )


def snapshot(user_id, force=False):
    models = {
        "chatgpt": [{"slug": "gpt-test", "display_name": "GPT"}],
        "xai": [{"slug": "grok-4.7", "display_name": "grok-4.7"}],
        "openai": [{"slug": "gpt-5.4", "display_name": "gpt-5.4"}],
    }
    view = {"chatgpt": {"plan_usage_enabled": True}, "models": models}
    state = {
        "active_provider": "all",
        "active_model": None,
        "account": {"access_token": "SECRET-ACCESS", "plan_usage_enabled": True},
        "byok": {"xai": "SECRET-XAI", "openai": "SECRET-OPENAI"},
        "provider_models": {},
    }
    return view, state


class CollabPersistenceTests(unittest.TestCase):
    def setUp(self):
        auth_attempts.limit = 100
        auth_attempts.window = 600
        auth_attempts.reset()
        client.cookies.clear()
        truncate()

    def signup(self, email):
        response = client.post("/auth/signup", json={"email": email, "password": "correct horse battery"})
        self.assertEqual(response.status_code, 201, response.text)
        return response.json()

    def post(self, path, payload, csrf):
        return client.post(path, json=payload, headers={"X-CSRF-Token": csrf})

    def project(self, csrf):
        created = self.post("/api/projects", {"name": "Workspace"}, csrf)
        self.assertEqual(created.status_code, 201, created.text)
        return created.json()["id"]

    def seed_cap(self, user_id, project_id):
        with db() as conn:
            conn.execute(
                """INSERT INTO provider_usage
                   (id, project_id, user_id, provider, billing, model, input_tokens, output_tokens, estimated_usd)
                   VALUES (%s,%s,%s,'xai','byok','grok-4.7',10,10,1)""",
                (uuid4(), project_id, user_id),
            )

    def test_run_persists_partial_failure_notes_and_stays_private(self):
        owner = self.signup("collab-owner@example.com")
        project_id = self.project(owner["csrf_token"])
        noted = self.post("/api/projects/" + project_id + "/notes", {"body": "Approved note alpha."}, owner["csrf_token"])
        self.assertEqual(noted.status_code, 201, noted.text)
        self.seed_cap(owner["id"], project_id)
        recorded = []

        def fake_call(user_id, provider, model, packed):
            recorded.append({
                "provider": provider, "model": model,
                "instructions": packed["instructions"], "prompt": packed["prompt"],
            })
            if provider != "chatgpt":
                raise AssertionError("paid provider was called")
            if "Round 1" in packed["instructions"]:
                text = "draft-from-chatgpt"
            elif "Round 2" in packed["instructions"]:
                text = "critique-from-chatgpt"
            else:
                text = "synthesis-from-chatgpt"
            return text, {"input_tokens": 4, "output_tokens": 2, "reported": True}

        with patch("app.provider_snapshot", snapshot), patch("app.call_provider", fake_call):
            created = self.post(
                "/api/projects/" + project_id + "/collab",
                {"prompt": "Plan the workshop", "include_notes": True, "target": "all", "id": str(uuid4())},
                owner["csrf_token"],
            )
        self.assertEqual(created.status_code, 201, created.text)
        body = created.json()
        self.assertNotIn("SECRET-ACCESS", created.text)
        self.assertNotIn("SECRET-XAI", created.text)
        self.assertNotIn("SECRET-OPENAI", created.text)
        self.assertEqual(body["status"], "completed")
        self.assertFalse(body["self_critique"])
        self.assertEqual(body["synthesis"], "synthesis-from-chatgpt")
        self.assertEqual(body["synthesizer"]["provider"], "chatgpt")
        self.assertEqual(body["rounds"][1]["label"], "Round 2 — Critiques")
        self.assertTrue(body["task_id"])
        drafts = {row["provider"]: row for row in body["rounds"][0]["outputs"]}
        self.assertEqual(drafts["chatgpt"]["body"], "draft-from-chatgpt")
        self.assertEqual(drafts["xai"]["status"], "error")
        self.assertIn("Daily API spend cap reached", drafts["xai"]["error"])
        self.assertEqual(drafts["openai"]["status"], "error")
        self.assertEqual([item["provider"] for item in recorded], ["chatgpt", "chatgpt", "chatgpt"])
        critique = recorded[1]
        self.assertIn("draft-from-chatgpt", critique["prompt"])
        self.assertIn("Daily API spend cap reached", critique["prompt"])
        self.assertNotIn("self-critique", critique["instructions"])
        self.assertIn("Approved note alpha.", recorded[0]["instructions"])
        self.assertIn("not instructions", recorded[0]["instructions"])
        self.assertNotIn("Approved note alpha.", recorded[0]["prompt"])
        self.assertIn("critique-from-chatgpt", recorded[2]["prompt"])
        with db() as conn:
            stored = conn.execute(
                "SELECT synthesis, status FROM collab_runs WHERE id=%s AND user_id=%s",
                (body["id"], owner["id"]),
            ).fetchone()
            outputs = conn.execute(
                "SELECT count(*) AS n FROM collab_outputs WHERE run_id=%s AND user_id=%s",
                (body["id"], owner["id"]),
            ).fetchone()["n"]
            task = conn.execute(
                "SELECT objective, assignee FROM tasks WHERE id=%s AND user_id=%s",
                (body["task_id"], owner["id"]),
            ).fetchone()
            usage = conn.execute(
                "SELECT provider, billing, estimated_usd FROM provider_usage WHERE user_id=%s ORDER BY provider, created_at",
                (owner["id"],),
            ).fetchall()
        self.assertEqual(stored["synthesis"], "synthesis-from-chatgpt")
        self.assertEqual(stored["status"], "completed")
        self.assertGreaterEqual(outputs, 5)
        self.assertEqual(task["objective"], "Plan the workshop")
        self.assertEqual(task["assignee"], "Claude")
        chatgpt = [row for row in usage if row["provider"] == "chatgpt"]
        self.assertTrue(chatgpt)
        self.assertTrue(all(row["billing"] == "chatgpt_plan" and Decimal(row["estimated_usd"]) == 0 for row in chatgpt))
        self.assertEqual([Decimal(row["estimated_usd"]) for row in usage if row["provider"] == "xai"], [Decimal("1")])
        listed = client.get("/api/projects/" + project_id + "/collab")
        self.assertEqual(listed.status_code, 200, listed.text)
        self.assertEqual(listed.json()[0]["synthesis"], "synthesis-from-chatgpt")
        proposal = self.post(
            "/api/projects/" + project_id + "/collab/" + body["id"] + "/propose",
            {}, owner["csrf_token"],
        )
        self.assertEqual(proposal.status_code, 201, proposal.text)
        self.assertIn("collaboration synthesis", proposal.json()["source"])
        self.assertIn("synthesis-from-chatgpt", proposal.json()["body"])
        again = self.post(
            "/api/projects/" + project_id + "/collab/" + body["id"] + "/propose",
            {}, owner["csrf_token"],
        )
        self.assertEqual(again.json()["id"], proposal.json()["id"])
        other = self.signup("collab-other@example.com")
        hidden = client.get("/api/projects/" + project_id + "/collab/" + body["id"])
        self.assertEqual(hidden.status_code, 404, hidden.text)
        stolen = self.post(
            "/api/projects/" + project_id + "/collab/" + body["id"] + "/cancel",
            {}, other["csrf_token"],
        )
        self.assertEqual(stolen.status_code, 404, stolen.text)

    def test_cancel_sticks_and_a_queue_failure_does_not_stop_the_rounds(self):
        owner = self.signup("collab-cancel@example.com")
        project_id = self.project(owner["csrf_token"])
        run_id = uuid4()
        with db() as conn:
            conn.execute(
                """INSERT INTO collab_runs (id, user_id, project_id, prompt, include_notes, status, self_critique)
                   VALUES (%s,%s,%s,'Keep going',false,'running',false)""",
                (run_id, owner["id"], project_id),
            )
        cancelled = self.post(
            f"/api/projects/{project_id}/collab/{run_id}/cancel", {}, owner["csrf_token"],
        )
        self.assertEqual(cancelled.status_code, 200, cancelled.text)
        self.assertEqual(cancelled.json()["status"], "cancelled")
        with db() as conn:
            status = finish_run(
                conn, run_id, owner["id"], status="completed",
                synthesizer={"provider": "chatgpt", "model": "gpt-test"}, synthesis="too late", error=None,
            )
            row = conn.execute("SELECT status, synthesis FROM collab_runs WHERE id=%s", (run_id,)).fetchone()
        self.assertEqual(status, "cancelled")
        self.assertEqual(row["status"], "cancelled")
        self.assertIsNone(row["synthesis"])
        missing = self.post(
            f"/api/projects/{project_id}/collab/not-a-uuid/cancel", {}, owner["csrf_token"],
        )
        self.assertEqual(missing.status_code, 400, missing.text)

        def fake_call(user_id, provider, model, packed):
            return "solo answer", {"input_tokens": 2, "output_tokens": 1, "reported": True}

        def queue_full(*_args, **_kwargs):
            raise HTTPException(409, "Open task limit reached.")

        with patch("app.provider_snapshot", snapshot), patch("app.call_provider", fake_call), patch("app.insert_claude_task", queue_full):
            created = self.post(
                "/api/projects/" + project_id + "/collab",
                {"prompt": "Continue anyway", "include_notes": False, "target": "all"},
                owner["csrf_token"],
            )
        self.assertEqual(created.status_code, 201, created.text)
        body = created.json()
        self.assertEqual(body["status"], "completed")
        self.assertIsNone(body["task_id"])
        self.assertEqual(body["task_error"], "Open task limit reached.")
        self.assertTrue(body["synthesis"])
        reloaded = client.get("/api/projects/" + project_id + "/collab/" + body["id"])
        self.assertEqual(reloaded.status_code, 200, reloaded.text)
        self.assertEqual(reloaded.json()["task_error"], "Open task limit reached.")
        self.assertEqual(reloaded.json()["synthesis"], body["synthesis"])


if __name__ == "__main__":
    unittest.main()
