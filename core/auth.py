"""Accounts, Argon2id passwords, cookie sessions, CSRF, and auth rate limits."""
import hashlib
import hmac
import os
import re
import secrets
import time
from collections import deque
from uuid import uuid4
from urllib.parse import urlparse
from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError
from argon2.low_level import Type
from psycopg.errors import UniqueViolation
from db import db

# OWASP Argon2id baseline: 19 MiB, 2 iterations, 1 lane.
hasher = PasswordHasher(time_cost=2, memory_cost=19456, parallelism=1, hash_len=32, salt_len=16, type=Type.ID)
SESSION_COOKIE = 'nexus_session'
SESSION_DAYS = 14
_EMAIL = re.compile(r'^[^@\s]+@[^@\s]+\.[^@\s]+$')
_dummy_hash = None

OWNED_TABLES = (
    'projects',
    'brainstorm_sessions',
    'notes',
    'handoffs',
    'memory_proposals',
    'tasks',
    'task_submissions',
    'chat_turns',
    'provider_usage',
)


class RateLimiter:
    def __init__(self, limit=10, window_seconds=600):
        self.limit = limit
        self.window = window_seconds
        self.hits = {}

    def allow(self, bucket, key):
        now = time.monotonic()
        slot = self.hits.setdefault((bucket, key), deque())
        while slot and now - slot[0] > self.window:
            slot.popleft()
        if len(slot) >= self.limit:
            return False
        slot.append(now)
        return True

    def reset(self):
        self.hits.clear()


auth_attempts = RateLimiter()


class DuplicateEmail(Exception):
    pass


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def normalize_email(value):
    email = str(value or '').strip().lower()
    if not email or len(email) > 254 or not _EMAIL.fullmatch(email):
        raise ValueError('Enter a valid email address.')
    return email


def check_password(value):
    if not isinstance(value, str) or len(value) < 10 or len(value) > 200:
        raise ValueError('Password must be 10–200 characters.')
    return value


def dummy_hash():
    global _dummy_hash
    if _dummy_hash is None:
        _dummy_hash = hasher.hash('nexus-dummy-password')
    return _dummy_hash


def verify_password(password_hash, password):
    try:
        hasher.verify(password_hash or dummy_hash(), password)
        return bool(password_hash)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False


def secure_cookie(request):
    """Secure cookies follow NEXUS_SECURE_COOKIES, then X-Forwarded-Proto, then the request scheme.

    Local Windows HTTP leaves the flag off. An HTTPS proxy turns it on without code changes.
    """
    flag = os.environ.get('NEXUS_SECURE_COOKIES', '').strip().lower()
    if flag in ('1', 'true', 'yes', 'on'):
        return True
    if flag in ('0', 'false', 'no', 'off'):
        return False
    forwarded = ''
    headers = getattr(request, 'headers', {}) or {}
    if hasattr(headers, 'get'):
        forwarded = headers.get('x-forwarded-proto') or ''
    if forwarded.strip():
        return forwarded.split(',')[0].strip().lower() == 'https'
    scheme = getattr(getattr(request, 'url', None), 'scheme', '') or ''
    return scheme == 'https'


def apply_session_cookie(response, request, token):
    response.set_cookie(
        key=SESSION_COOKIE,
        value=token,
        max_age=SESSION_DAYS * 24 * 3600,
        httponly=True,
        samesite='lax',
        secure=secure_cookie(request),
        path='/',
    )


def clear_session_cookie(response, request):
    response.delete_cookie(
        SESSION_COOKIE,
        path='/',
        samesite='lax',
        secure=secure_cookie(request),
        httponly=True,
    )


def csrf_ok(expected, sent):
    if not expected or not sent or not isinstance(sent, str) or len(sent) > 200:
        return False
    return hmac.compare_digest(expected, sent)


def client_ip(request):
    # Core is only reached through the UI proxy, which sets X-Real-IP.
    headers = request.headers
    real = (headers.get('x-real-ip') or '').strip()
    if real:
        return real[:80]
    client = getattr(request, 'client', None)
    return client.host if client and client.host else 'unknown'


def _issue_session(conn, user_id):
    token = secrets.token_urlsafe(32)
    csrf = secrets.token_urlsafe(32)
    conn.execute('DELETE FROM sessions WHERE expires_at <= now()')
    conn.execute(
        "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at) "
        "VALUES (%s, %s, %s, %s, now() + interval '14 days')",
        (uuid4(), user_id, digest(token), csrf),
    )
    return token, csrf


def claim_orphans(conn, user_id):
    for table in OWNED_TABLES:
        conn.execute(f'UPDATE {table} SET user_id = %s WHERE user_id IS NULL', (user_id,))


def create_account(email, password):
    password_hash = hasher.hash(password)
    with db() as conn:
        conn.execute('LOCK TABLE users IN EXCLUSIVE MODE')
        first = conn.execute('SELECT count(*) AS n FROM users').fetchone()['n'] == 0
        try:
            user = conn.execute(
                'INSERT INTO users (id, email, password_hash) VALUES (%s, %s, %s) RETURNING id, email',
                (uuid4(), email, password_hash),
            ).fetchone()
        except UniqueViolation:
            raise DuplicateEmail()
        if first:
            claim_orphans(conn, user['id'])
        token, csrf = _issue_session(conn, user['id'])
    return {'id': user['id'], 'email': user['email'], 'csrf_token': csrf}, token


def authenticate(email, password):
    with db() as conn:
        user = conn.execute('SELECT id, email, password_hash FROM users WHERE email = %s', (email,)).fetchone()
    password_hash = user['password_hash'] if user else None
    if not verify_password(password_hash, password) or not user:
        return None
    with db() as conn:
        token, csrf = _issue_session(conn, user['id'])
    return {'id': user['id'], 'email': user['email'], 'csrf_token': csrf}, token


def session_user(request):
    raw = request.cookies.get(SESSION_COOKIE)
    if not raw or len(raw) > 200:
        return None
    with db() as conn:
        row = conn.execute(
            'SELECT u.id, u.email, s.csrf_token, s.id AS session_id '
            'FROM sessions s JOIN users u ON u.id = s.user_id '
            'WHERE s.token_hash = %s AND s.expires_at > now()',
            (digest(raw),),
        ).fetchone()
    return row


def delete_session(request):
    raw = request.cookies.get(SESSION_COOKIE)
    if not raw:
        return
    with db() as conn:
        conn.execute('DELETE FROM sessions WHERE token_hash = %s', (digest(raw),))


def loopback_port():
    raw = (os.environ.get('NEXUS_PORT') or '3000').strip()
    if raw.isdigit():
        value = int(raw)
        if 1 <= value <= 65535:
            return str(value)
    return '3000'


def browser_trust():
    port = loopback_port()
    hosts = {f'localhost:{port}', f'127.0.0.1:{port}'}
    origins = {f'http://localhost:{port}', f'http://127.0.0.1:{port}'}
    public = os.environ.get('NEXUS_PUBLIC_ORIGIN', '').strip().rstrip('/')
    if public:
        parsed = urlparse(public)
        if parsed.scheme in ('http', 'https') and parsed.netloc and parsed.username is None:
            origins.add(f'{parsed.scheme}://{parsed.netloc}')
            hosts.add(parsed.netloc)
    return hosts, origins
