"""Auth lifecycle, isolation, encrypted secrets, and MCP bearer tokens against PostgreSQL."""
import hashlib
import os
import unittest
from unittest.mock import patch
from uuid import uuid4
import psycopg
from psycopg.rows import dict_row
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient
from auth import auth_attempts
from db import db
from mcp_auth import authenticate_bearer, current_mcp_user
from mcp_ops import read_memory
from migrate import apply_migrations
from secret_box import decrypt_secret

PASSWORD = 'nexus-test-password'
MASTER = Fernet.generate_key().decode()
client = None


def admin_conn():
    conn = psycopg.connect(
        host='127.0.0.1', dbname='postgres', user='nexus', password=PASSWORD,
        row_factory=dict_row, connect_timeout=3, autocommit=True,
    )
    return conn


def setUpModule():
    global client
    os.environ['DB_PASSWORD'] = PASSWORD
    os.environ['NEXUS_DB_HOST'] = '127.0.0.1'
    os.environ['NEXUS_DB_NAME'] = 'nexus_auth'
    os.environ['NEXUS_DB_USER'] = 'nexus'
    os.environ['NEXUS_MASTER_KEY'] = MASTER
    os.environ['NEXUS_PUBLIC_ORIGIN'] = 'http://testserver'
    os.environ['NEXUS_SECURE_COOKIES'] = '0'
    try:
        conn = admin_conn()
    except Exception as exc:
        raise unittest.SkipTest(f'PostgreSQL is not available ({exc})')
    if not conn.execute("SELECT 1 FROM pg_database WHERE datname='nexus_auth'").fetchone():
        conn.execute('CREATE DATABASE nexus_auth OWNER nexus')
    conn.close()
    from app import app
    client = TestClient(app, headers={'Origin': 'http://testserver', 'X-Nexus-Client': 'nexus-local'})
    client.__enter__()


def tearDownModule():
    if client is not None:
        client.__exit__(None, None, None)


def truncate():
    with db() as conn:
        conn.execute(
            'TRUNCATE users, projects, notes, handoffs, memory_proposals, tasks, task_submissions, '
            'brainstorm_sessions, chats, messages RESTART IDENTITY CASCADE'
        )


class TestAuthDatabase(unittest.TestCase):
    def setUp(self):
        auth_attempts.limit = 100
        auth_attempts.window = 600
        auth_attempts.reset()
        client.cookies.clear()
        current_mcp_user.set(None)
        os.environ.pop('NEXUS_MCP_PROJECT_ID', None)
        truncate()

    def signup(self, email, password='correct horse battery'):
        response = client.post('/auth/signup', json={'email': email, 'password': password})
        self.assertEqual(response.status_code, 201, response.text)
        self.assertNotIn(password, response.text)
        return response.json(), client.cookies.get('nexus_session')

    def use(self, token, csrf):
        client.cookies.set('nexus_session', token)
        return csrf

    def post(self, path, payload, csrf):
        return client.post(path, json=payload, headers={'X-CSRF-Token': csrf})

    def test_signup_login_logout_and_cookie_flags(self):
        created, _token = self.signup('Owner@Example.com')
        self.assertEqual(created['email'], 'owner@example.com')
        self.assertTrue(created['csrf_token'])
        client.cookies.clear()
        denied = client.get('/auth/me')
        self.assertEqual(denied.status_code, 401)
        logged = client.post('/auth/login', json={'email': 'owner@example.com', 'password': 'wrong-password-1'})
        self.assertEqual(logged.status_code, 401)
        self.assertEqual(logged.json()['detail'], 'Invalid email or password.')
        missing = client.post('/auth/login', json={'email': 'missing@example.com', 'password': 'wrong-password-1'})
        self.assertEqual(missing.status_code, 401)
        self.assertEqual(missing.json()['detail'], logged.json()['detail'])
        logged = client.post('/auth/login', json={'email': 'owner@example.com', 'password': 'correct horse battery'})
        self.assertEqual(logged.status_code, 200, logged.text)
        set_cookie = logged.headers.get('set-cookie', '')
        self.assertIn('nexus_session=', set_cookie)
        self.assertIn('HttpOnly', set_cookie)
        self.assertIn('SameSite=lax', set_cookie)
        self.assertNotIn('Secure', set_cookie)
        self.assertIn('Path=/', set_cookie)
        me = client.get('/auth/me')
        self.assertEqual(me.status_code, 200)
        self.assertEqual(me.json()['email'], 'owner@example.com')
        raw = client.cookies.get('nexus_session')
        hashed = hashlib.sha256(raw.encode()).hexdigest()
        with db() as conn:
            rows = conn.execute('SELECT token_hash, csrf_token FROM sessions').fetchall()
        self.assertIn(hashed, [row['token_hash'] for row in rows])
        self.assertTrue(all(raw not in row['token_hash'] and raw != row['csrf_token'] for row in rows))
        blocked = client.post('/auth/logout')
        self.assertEqual(blocked.status_code, 403)
        self.assertEqual(client.get('/auth/me').status_code, 200)
        out = client.post('/auth/logout', headers={'X-CSRF-Token': me.json()['csrf_token']})
        self.assertEqual(out.status_code, 200)
        self.assertEqual(client.get('/auth/me').status_code, 401)
        again = client.post('/auth/signup', json={'email': 'owner@example.com', 'password': 'correct horse battery'})
        self.assertEqual(again.status_code, 409)
        self.assertNotIn('correct horse battery', again.text)
        short = client.post('/auth/signup', json={'email': 'new@example.com', 'password': 'short-one'})
        self.assertEqual(short.status_code, 400)
        self.assertNotIn('short-one', short.text)

    def test_rate_limit_on_login(self):
        self.signup('rate@example.com')
        client.cookies.clear()
        auth_attempts.limit = 2
        auth_attempts.reset()
        first = client.post('/auth/login', json={'email': 'rate@example.com', 'password': 'not-the-password'})
        second = client.post('/auth/login', json={'email': 'rate@example.com', 'password': 'not-the-password'})
        third = client.post('/auth/login', json={'email': 'rate@example.com', 'password': 'not-the-password'})
        self.assertEqual(first.status_code, 401)
        self.assertEqual(second.status_code, 401)
        self.assertEqual(third.status_code, 429)

    def test_csrf_required_for_cookie_writes(self):
        me, _token = self.signup('csrf@example.com')
        denied = client.post('/api/projects', json={'name': 'Blocked'})
        self.assertEqual(denied.status_code, 403)
        created = self.post('/api/projects', {'name': 'Allowed'}, me['csrf_token'])
        self.assertEqual(created.status_code, 201, created.text)
        self.assertEqual(created.json()['name'], 'Allowed')

    def test_cross_user_isolation(self):
        owner, _token = self.signup('a@example.com')
        project = self.post('/api/projects', {'name': 'Alpha'}, owner['csrf_token'])
        self.assertEqual(project.status_code, 201, project.text)
        project_id = str(project.json()['id'])
        note = self.post(f'/api/projects/{project_id}/notes', {'body': 'alpha note'}, owner['csrf_token'])
        self.assertEqual(note.status_code, 201, note.text)
        task = self.post(
            f'/api/projects/{project_id}/tasks',
            {'title': 'Do the thing', 'objective': 'Do the thing carefully', 'assignee': 'Claude'},
            owner['csrf_token'],
        )
        self.assertEqual(task.status_code, 201, task.text)
        with db() as conn:
            proposal_id = uuid4()
            conn.execute(
                'INSERT INTO memory_proposals (id, project_id, source, body, user_id) VALUES (%s, %s, %s, %s, %s)',
                (proposal_id, project_id, 'test', 'remember this', owner['id']),
            )
            chat_id = uuid4()
            conn.execute(
                'INSERT INTO chats (id, user_id, project_id, title) VALUES (%s, %s, %s, %s)',
                (chat_id, owner['id'], project_id, 'Alpha chat'),
            )
        owner_cookie = client.cookies.get('nexus_session')
        other, _other_token = self.signup('b@example.com')
        self.assertEqual(client.get('/api/projects').json(), [])
        self.assertEqual(client.get(f'/api/projects/{project_id}/history').status_code, 404)
        self.assertEqual(self.post(f'/api/projects/{project_id}/notes', {'body': 'nope'}, other['csrf_token']).status_code, 404)
        self.assertEqual(
            self.post(f'/api/projects/{project_id}/proposals/{proposal_id}/review', {'decision': 'approve'}, other['csrf_token']).status_code,
            404,
        )
        self.assertEqual(
            self.post(
                f'/api/projects/{project_id}/tasks/{task.json()["id"]}/review',
                {'decision': 'accept', 'submission_id': str(uuid4())},
                other['csrf_token'],
            ).status_code,
            404,
        )
        other_project = self.post('/api/projects', {'name': 'Beta'}, other['csrf_token'])
        self.assertEqual([row['name'] for row in client.get('/api/projects').json()], ['Beta'])
        with db() as conn:
            visible = conn.execute('SELECT title FROM chats WHERE user_id=%s', (other['id'],)).fetchall()
            self.assertEqual(visible, [])
            own = conn.execute('SELECT title FROM chats WHERE user_id=%s', (owner['id'],)).fetchall()
            self.assertEqual([row['title'] for row in own], ['Alpha chat'])
        self.use(owner_cookie, owner['csrf_token'])
        history = client.get(f'/api/projects/{project_id}/history')
        self.assertEqual(history.status_code, 200)
        self.assertEqual(history.json()['notes'][0]['body'], 'alpha note')
        marker = current_mcp_user.set(other['id'])
        try:
            with self.assertRaises(ValueError):
                read_memory(project_id=project_id)
        finally:
            current_mcp_user.reset(marker)
        marker = current_mcp_user.set(owner['id'])
        try:
            body = read_memory(project_id=project_id)
            self.assertIn('alpha note', body)
        finally:
            current_mcp_user.reset(marker)

    def test_first_account_claims_existing_rows(self):
        project_id = uuid4()
        with db() as conn:
            conn.execute('INSERT INTO projects (id, name) VALUES (%s, %s)', (project_id, 'Local volume'))
        first, _token = self.signup('first@example.com')
        names = [row['name'] for row in client.get('/api/projects').json()]
        self.assertEqual(names, ['Local volume'])
        with db() as conn:
            conn.execute('INSERT INTO projects (id, name) VALUES (%s, %s)', (uuid4(), 'Unclaimed later'))
        self.signup('second@example.com')
        self.assertEqual(client.get('/api/projects').json(), [])
        with db() as conn:
            owner = conn.execute('SELECT user_id FROM projects WHERE id=%s', (project_id,)).fetchone()
        self.assertEqual(str(owner['user_id']), first['id'])

    def test_secrets_are_encrypted_and_scoped(self):
        owner, _token = self.signup('keys@example.com')
        secret = 'sk-test-plaintext-do-not-store'
        saved = self.post('/api/secrets/openai_api_key', {'value': secret}, owner['csrf_token'])
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertNotIn(secret, saved.text)
        listing = client.get('/api/secrets')
        self.assertNotIn(secret, listing.text)
        configured = {row['kind']: row['configured'] for row in listing.json()}
        self.assertTrue(configured['openai_api_key'])
        self.assertFalse(configured['xai_api_key'])
        with db() as conn:
            row = conn.execute('SELECT ciphertext FROM user_secrets WHERE user_id=%s', (owner['id'],)).fetchone()
        self.assertNotIn(secret, row['ciphertext'])
        self.assertEqual(decrypt_secret(row['ciphertext']), secret)
        owner_cookie = client.cookies.get('nexus_session')
        other, _other_token = self.signup('other-keys@example.com')
        other_list = client.get('/api/secrets').json()
        self.assertFalse(any(row['configured'] for row in other_list))
        replaced = self.post('/api/secrets/openai_api_key', {'value': 'other-user-secret-value'}, other['csrf_token'])
        self.assertEqual(replaced.status_code, 200, replaced.text)
        self.use(owner_cookie, owner['csrf_token'])
        with db() as conn:
            row = conn.execute(
                "SELECT ciphertext FROM user_secrets WHERE user_id=%s AND kind='openai_api_key'",
                (owner['id'],),
            ).fetchone()
        self.assertEqual(decrypt_secret(row['ciphertext']), secret)
        removed = self.post('/api/secrets/openai_api_key/delete', {}, owner['csrf_token'])
        self.assertEqual(removed.status_code, 200)
        self.assertFalse(next(row['configured'] for row in client.get('/api/secrets').json() if row['kind'] == 'openai_api_key'))

    def test_mcp_bearer_create_auth_and_revoke(self):
        owner, _token = self.signup('mcp@example.com')
        created = self.post('/api/mcp-tokens', {'name': 'Laptop'}, owner['csrf_token'])
        self.assertEqual(created.status_code, 201, created.text)
        secret = created.json()['token']
        self.assertTrue(secret.startswith('nxm_'))
        listed = client.get('/api/mcp-tokens')
        self.assertNotIn(secret, listed.text)
        self.assertEqual(listed.json()[0]['name'], 'Laptop')
        self.assertIsNone(listed.json()[0]['revoked_at'])
        with db() as conn:
            row = conn.execute('SELECT token_hash FROM mcp_tokens WHERE user_id=%s', (owner['id'],)).fetchone()
        self.assertEqual(row['token_hash'], hashlib.sha256(secret.encode()).hexdigest())
        self.assertEqual(str(authenticate_bearer('Bearer ' + secret)), owner['id'])
        denied = client.post('/mcp', headers={'Authorization': 'Bearer not-a-token'}, follow_redirects=False)
        self.assertEqual(denied.status_code, 401)
        self.assertNotIn(secret, denied.text)
        allowed = client.post(
            '/mcp', content=b'{}', follow_redirects=False,
            headers={
                'Authorization': 'Bearer ' + secret,
                'Content-Type': 'application/json',
                'Accept': 'application/json, text/event-stream',
            },
        )
        self.assertNotIn(allowed.status_code, (301, 302, 307, 308, 401))
        owner_cookie = client.cookies.get('nexus_session')
        other, _other_token = self.signup('mcp-b@example.com')
        stolen = self.post(f'/api/mcp-tokens/{created.json()["id"]}/revoke', {}, other['csrf_token'])
        self.assertEqual(stolen.status_code, 404)
        self.assertEqual(str(authenticate_bearer('Bearer ' + secret)), owner['id'])
        self.use(owner_cookie, owner['csrf_token'])
        revoked = self.post(f'/api/mcp-tokens/{created.json()["id"]}/revoke', {}, owner['csrf_token'])
        self.assertEqual(revoked.status_code, 200, revoked.text)
        self.assertIsNone(authenticate_bearer('Bearer ' + secret))
        self.assertEqual(client.post('/mcp', headers={'Authorization': 'Bearer ' + secret}, follow_redirects=False).status_code, 401)
        self.assertNotIn(secret, client.get('/api/mcp-tokens').text)

    def test_migration_is_idempotent_and_renames_legacy_sessions(self):
        with db() as conn:
            apply_migrations(conn)
            self.assertIn('token_hash', {row['column_name'] for row in conn.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_name='sessions'"
            ).fetchall()})
        admin = admin_conn()
        admin.execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='nexus_legacy' AND pid<>pg_backend_pid()")
        admin.execute('DROP DATABASE IF EXISTS nexus_legacy')
        admin.execute('CREATE DATABASE nexus_legacy OWNER nexus')
        admin.close()
        legacy = psycopg.connect(
            host='127.0.0.1', dbname='nexus_legacy', user='nexus', password=PASSWORD,
            row_factory=dict_row, autocommit=False,
        )
        project_id = uuid4()
        session_id = uuid4()
        legacy.execute('CREATE TABLE projects (id uuid PRIMARY KEY, name text NOT NULL, created_at timestamptz DEFAULT now())')
        legacy.execute(
            'CREATE TABLE sessions (id uuid PRIMARY KEY, project_id uuid REFERENCES projects(id), '
            'objective text NOT NULL, result jsonb NOT NULL, created_at timestamptz DEFAULT now())'
        )
        legacy.execute('INSERT INTO projects (id, name) VALUES (%s, %s)', (project_id, 'Old'))
        legacy.execute(
            'INSERT INTO sessions (id, project_id, objective, result) VALUES (%s, %s, %s, %s)',
            (session_id, project_id, 'old objective', '{"responses":[]}'),
        )
        apply_migrations(legacy)
        apply_migrations(legacy)
        legacy.commit()
        renamed = legacy.execute('SELECT objective FROM brainstorm_sessions WHERE id=%s', (session_id,)).fetchone()
        columns = {row['column_name'] for row in legacy.execute(
            "SELECT column_name FROM information_schema.columns WHERE table_name='sessions'"
        ).fetchall()}
        legacy.close()
        admin = admin_conn()
        admin.execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='nexus_legacy' AND pid<>pg_backend_pid()")
        admin.execute('DROP DATABASE IF EXISTS nexus_legacy')
        admin.close()
        self.assertEqual(renamed['objective'], 'old objective')
        self.assertIn('token_hash', columns)
        self.assertNotIn('objective', columns)

    def test_provider_keys_are_encrypted_per_user(self):
        owner, _token = self.signup('provider-a@example.com')
        secret = 'xai-secret-value'
        unknown = self.post('/api/providers/byok', {'api_key': 'not-a-recognized-key'}, owner['csrf_token'])
        self.assertEqual(unknown.status_code, 400, unknown.text)
        anthropic = self.post('/api/providers/byok', {'api_key': 'sk-ant-secret-value'}, owner['csrf_token'])
        self.assertEqual(anthropic.status_code, 400, anthropic.text)
        self.assertIn('Anthropic', anthropic.text)
        with patch('app.verify_api_key', return_value=None), patch('app.fetch_model_list', return_value=[]):
            saved = self.post('/api/providers/byok', {'api_key': secret}, owner['csrf_token'])
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertNotIn(secret, saved.text)
        self.assertTrue(saved.json()['byok']['xai']['configured'])
        with db() as conn:
            row = conn.execute(
                "SELECT ciphertext FROM user_secrets WHERE user_id=%s AND kind='chatgpt_oauth'",
                (owner['id'],),
            ).fetchone()
        self.assertIsNotNone(row)
        self.assertNotIn(secret, row['ciphertext'])
        owner_cookie = client.cookies.get('nexus_session')
        other, _other = self.signup('provider-b@example.com')
        other_view = client.get('/api/providers')
        self.assertEqual(other_view.status_code, 200, other_view.text)
        self.assertFalse(other_view.json()['byok']['xai']['configured'])
        self.use(owner_cookie, owner['csrf_token'])
        with patch('app.fetch_model_list', return_value=[]):
            again = client.get('/api/providers')
        self.assertTrue(again.json()['byok']['xai']['configured'])
        self.assertNotIn(secret, again.text)
