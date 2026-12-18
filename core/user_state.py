"""Per-user ChatGPT connection stored as encrypted ciphertext."""
import json
from contextlib import contextmanager
from uuid import UUID, uuid4
from db import db
from secret_box import decrypt_secret, encrypt_blob
from siwc import OAuthError, load_state

CONNECTION_KIND = 'chatgpt_oauth'


def _release_session_lock(conn, key):
    """Unlock without undoing a commit save() already made.

    rollback() only discards an uncommitted tail, or clears an aborted
    transaction so the unlock can run. A session advisory lock is not
    transactional. Closing the connection also releases it, so a failed
    unlock must not hide the caller's OAuthError.
    """
    if getattr(conn, 'closed', False):
        return
    try:
        conn.rollback()
        conn.execute('SELECT pg_advisory_unlock(%s)', (key,))
    except Exception:
        return


class EncryptedUserStore:
    def __init__(self, user_id):
        self.user_id = user_id

    def _lock_key(self):
        key = UUID(str(self.user_id)).int % (2**62)
        return key or 1

    @contextmanager
    def exclusive(self):
        """Serialize updates for one user. save() commits before it returns.

        The issued ChatGPT client id is written before token exchange. That
        commit stays in Postgres when a later OAuthError leaves this block,
        matching StateStore's immediate file write. The advisory lock is
        session-scoped so it stays held across the commit until this block
        exits. A transaction-scoped advisory lock ends at that commit.
        """
        key = self._lock_key()
        conn = db()
        try:
            conn.execute('SELECT pg_advisory_lock(%s)', (key,))
            row = conn.execute(
                'SELECT ciphertext FROM user_secrets WHERE user_id=%s AND kind=%s',
                (self.user_id, CONNECTION_KIND),
            ).fetchone()
            if row:
                try:
                    data = json.loads(decrypt_secret(row['ciphertext']))
                except (ValueError, json.JSONDecodeError):
                    raise OAuthError('state', 'The saved sign-in could not be decrypted.')
            else:
                data = load_state(b'')

            def save():
                data.pop('_new', None)
                ciphertext = encrypt_blob(json.dumps(data, separators=(',', ':')))
                conn.execute(
                    'INSERT INTO user_secrets (id, user_id, kind, ciphertext) VALUES (%s,%s,%s,%s) '
                    'ON CONFLICT (user_id, kind) DO UPDATE SET ciphertext=EXCLUDED.ciphertext, updated_at=now()',
                    (uuid4(), self.user_id, CONNECTION_KIND, ciphertext),
                )
                conn.commit()

            yield data, save
        finally:
            try:
                _release_session_lock(conn, key)
            finally:
                conn.close()

    def read(self):
        with self.exclusive() as (data, save):
            if data.get('_new'):
                save()
            data.pop('_new', None)
            return json.loads(json.dumps(data))
