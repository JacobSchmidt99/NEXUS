"""Per-user MCP bearer tokens. Only the SHA-256 hash is stored. The secret is returned once."""
import contextvars
import hashlib
import secrets
from uuid import uuid4
from db import db


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()

current_mcp_user = contextvars.ContextVar('nexus_mcp_user', default=None)
MAX_NAME = 80


def token_name(value):
    name = str(value or '').strip()
    if not name or len(name) > MAX_NAME or any(ord(ch) < 32 for ch in name):
        raise ValueError('Token name must be 1–80 characters.')
    return name


def parse_bearer(header):
    if not header or not isinstance(header, str):
        return None
    scheme, _, rest = header.partition(' ')
    token = rest.strip()
    if scheme.lower() != 'bearer' or not token or any(ch.isspace() for ch in token) or len(token) > 500:
        return None
    return token


def create_mcp_token(user_id, name):
    raw = 'nxm_' + secrets.token_urlsafe(32)
    with db() as conn:
        row = conn.execute(
            'INSERT INTO mcp_tokens (id, user_id, name, token_hash) VALUES (%s, %s, %s, %s) '
            'RETURNING id, name, created_at',
            (uuid4(), user_id, name, digest(raw)),
        ).fetchone()
    return {'id': row['id'], 'name': row['name'], 'created_at': row['created_at'], 'token': raw}


def list_mcp_tokens(user_id):
    with db() as conn:
        return conn.execute(
            'SELECT id, name, created_at, revoked_at, last_used_at FROM mcp_tokens '
            'WHERE user_id = %s ORDER BY created_at DESC, id DESC',
            (user_id,),
        ).fetchall()


def revoke_mcp_token(user_id, token_id):
    with db() as conn:
        row = conn.execute(
            'UPDATE mcp_tokens SET revoked_at = coalesce(revoked_at, now()) '
            'WHERE id = %s AND user_id = %s RETURNING id, name, created_at, revoked_at, last_used_at',
            (token_id, user_id),
        ).fetchone()
    return row


def authenticate_bearer(header):
    token = parse_bearer(header)
    if not token:
        return None
    hashed = digest(token)
    with db() as conn:
        row = conn.execute(
            'UPDATE mcp_tokens SET last_used_at = now() '
            'WHERE token_hash = %s AND revoked_at IS NULL RETURNING user_id',
            (hashed,),
        ).fetchone()
    if not row:
        return None
    return row['user_id']
