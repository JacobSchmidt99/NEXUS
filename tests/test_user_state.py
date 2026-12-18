"""EncryptedUserStore commits inside its lock, matching the file-backed StateStore.

The fake follows Postgres and psycopg. commit publishes the current write.
rollback discards only the uncommitted buffer. A session advisory lock survives
both, and a transaction advisory lock does not. Closing the connection releases
whatever the session still holds. Used as a context manager, the connection
commits on a clean exit and rolls back when the block raises.
"""
import json
import os
import time
import unittest
import urllib.parse
from uuid import uuid4

import jwt
from cryptography.fernet import Fernet
from cryptography.hazmat.primitives.asymmetric import rsa

import user_state
from secret_box import decrypt_secret
from siwc import (
    CANONICAL_REDIRECT, DEFAULT_RESOURCE, OAuthError, begin_login, complete_login, refresh_login,
)
from user_state import CONNECTION_KIND, EncryptedUserStore

ENDS = {
    "issuer": "https://auth.openai.com",
    "authorization_endpoint": "https://auth.openai.com/api/accounts/authorize",
    "token_endpoint": "https://auth.openai.com/api/accounts/oauth/token",
    "revocation_endpoint": "https://auth.openai.com/api/accounts/oauth/revoke",
    "jwks_uri": "https://auth.openai.com/.well-known/jwks.json",
}
ISSUED = "oaiapp_issued01"


def jwk_set(private_key, kid="test-key"):
    raw = jwt.algorithms.RSAAlgorithm.to_jwk(private_key.public_key())
    jwk = json.loads(raw) if isinstance(raw, str) else raw
    jwk.update(kid=kid, alg="RS256", use="sig")
    return {"keys": [jwk]}


def identity(private_key, nonce, client_id=ISSUED, subject="user-1"):
    now = int(time.time())
    return jwt.encode({
        "iss": "https://auth.openai.com", "aud": client_id, "sub": subject, "nonce": nonce,
        "email": "owner@example.com", "iat": now, "exp": now + 3600,
    }, private_key, algorithm="RS256", headers={"kid": "test-key"})


class LockBusy(Exception):
    pass


class _Cursor:
    def __init__(self, row):
        self._row = row

    def fetchone(self):
        return self._row


class TransactionWorld:
    def __init__(self):
        self.committed = {}
        self.locks = {}

    def connect(self, read_only=False, statement_timeout=0, lock_timeout=0):
        return FakeConn(self)


class FakeConn:
    def __init__(self, world):
        self.world = world
        self.buffer = {}
        self.session_locks = set()
        self.xact_locks = set()
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if self.closed:
            return False
        if exc_type:
            self.rollback()
        else:
            self.commit()
        self.close()
        return False

    def execute(self, sql, params=None):
        if self.closed:
            raise RuntimeError("connection is closed")
        text = " ".join(sql.split())
        params = params or ()
        if "pg_advisory_unlock" in text:
            self._unlock(params[0])
            return _Cursor(None)
        if "pg_advisory_xact_lock" in text:
            self._acquire(params[0], session=False)
            return _Cursor(None)
        if "pg_advisory_lock" in text:
            self._acquire(params[0], session=True)
            return _Cursor(None)
        if text.startswith("SELECT ciphertext"):
            user_id, kind = params
            key = (str(user_id), kind)
            cipher = self.buffer.get(key, self.world.committed.get(key))
            if cipher is None:
                return _Cursor(None)
            return _Cursor({"ciphertext": cipher})
        if text.startswith("INSERT INTO user_secrets"):
            _row_id, user_id, kind, ciphertext = params
            self.buffer[(str(user_id), kind)] = ciphertext
            return _Cursor(None)
        raise AssertionError("unexpected SQL: " + text)

    def _acquire(self, key, session):
        holder = self.world.locks.get(key)
        if holder is not None and holder is not self:
            raise LockBusy(key)
        self.world.locks[key] = self
        if session:
            self.session_locks.add(key)
        else:
            self.xact_locks.add(key)

    def _unlock(self, key):
        self.session_locks.discard(key)
        if self.world.locks.get(key) is self and key not in self.xact_locks:
            del self.world.locks[key]

    def commit(self):
        if self.closed:
            raise RuntimeError("connection is closed")
        self.world.committed.update(self.buffer)
        self.buffer.clear()
        self._drop_xact_locks()

    def rollback(self):
        if self.closed:
            raise RuntimeError("connection is closed")
        self.buffer.clear()
        self._drop_xact_locks()

    def _drop_xact_locks(self):
        for key in list(self.xact_locks):
            if self.world.locks.get(key) is self and key not in self.session_locks:
                del self.world.locks[key]
        self.xact_locks.clear()

    def close(self):
        if self.closed:
            return
        for key in list(self.session_locks):
            if self.world.locks.get(key) is self:
                del self.world.locks[key]
        self.session_locks.clear()
        self._drop_xact_locks()
        self.closed = True


class EncryptedUserStoreTests(unittest.TestCase):
    def setUp(self):
        self.previous_key = os.environ.get("NEXUS_MASTER_KEY")
        os.environ["NEXUS_MASTER_KEY"] = Fernet.generate_key().decode()
        self.world = TransactionWorld()
        self.original_db = user_state.db
        user_state.db = self.world.connect
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.jwks = jwk_set(self.key)

    def tearDown(self):
        user_state.db = self.original_db
        if self.previous_key is None:
            os.environ.pop("NEXUS_MASTER_KEY", None)
        else:
            os.environ["NEXUS_MASTER_KEY"] = self.previous_key

    def _body(self, nonce, access="SECRET-ACCESS", refresh="SECRET-REFRESH"):
        return {
            "access_token": access,
            "refresh_token": refresh,
            "token_type": "Bearer",
            "expires_in": 3600,
            "id_token": identity(self.key, nonce),
            "scope": "openid profile email",
        }

    def _assert_lock_held(self, store):
        peek = user_state.db()
        try:
            with self.assertRaises(LockBusy):
                peek.execute("SELECT pg_advisory_lock(%s)", (store._lock_key(),))
        finally:
            peek.close()

    def _visible(self, store):
        peek = user_state.db()
        try:
            row = peek.execute(
                "SELECT ciphertext FROM user_secrets WHERE user_id=%s AND kind=%s",
                (store.user_id, CONNECTION_KIND),
            ).fetchone()
        finally:
            peek.close()
        self.assertIsNotNone(row)
        return json.loads(decrypt_secret(row["ciphertext"]))

    def test_save_then_oauth_error_keeps_client_and_releases_lock(self):
        store = EncryptedUserStore(uuid4())
        with self.assertRaises(OAuthError) as error:
            with store.exclusive() as (data, save):
                data["client_id"] = ISSUED
                data["pending"] = None
                save()
                self._assert_lock_held(store)
                visible = self._visible(store)
                self.assertEqual(visible["client_id"], ISSUED)
                self.assertIsNone(visible["pending"])
                raise OAuthError("identity", "The ID token was rejected.")
        self.assertEqual(error.exception.code, "identity")
        saved = store.read()
        self.assertEqual(saved["client_id"], ISSUED)
        self.assertIsNone(saved["pending"])
        self.assertEqual(self.world.locks, {})

    def test_unsaved_mutation_rolls_back_with_the_oauth_error(self):
        store = EncryptedUserStore(uuid4())
        begin_login(
            store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            agent_name="NEXUS", purpose="signin", now=1_000,
        )
        pending = store.read()["pending"]
        with self.assertRaises(OAuthError):
            with store.exclusive() as (data, save):
                data["client_id"] = ISSUED
                raise OAuthError("state", "That sign-in attempt did not match. Start again.")
        saved = store.read()
        self.assertIsNone(saved["client_id"])
        self.assertEqual(saved["pending"]["state"], pending["state"])
        self.assertEqual(self.world.locks, {})

    def test_exchange_failure_keeps_issued_client_for_retry(self):
        store = EncryptedUserStore(uuid4())
        begin_login(
            store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            agent_name="NEXUS", purpose="signin", now=1_000,
        )
        pending = store.read()["pending"]

        def post(url, fields):
            self.assertEqual(fields["client_id"], ISSUED)
            self._assert_lock_held(store)
            visible = self._visible(store)
            self.assertEqual(visible["client_id"], ISSUED)
            self.assertEqual(visible["pending"]["state"], pending["state"])
            return 400, {"error": "invalid_grant"}

        with self.assertRaises(OAuthError) as failure:
            complete_login(
                store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED},
                endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
                jwks=self.jwks, now=1_100, post=post,
            )
        self.assertEqual(failure.exception.code, "exchange")
        saved = store.read()
        self.assertEqual(saved["client_id"], ISSUED)
        self.assertIsNone(saved["pending"])
        self.assertFalse((saved.get("account") or {}).get("access_token"))
        url = begin_login(
            store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            agent_name="NEXUS", purpose="signin", now=2_000,
        )
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        self.assertEqual(query["client_id"], [ISSUED])
        self.assertNotIn("agent_name_hint", query)
        self.assertEqual(self.world.locks, {})

    def test_identity_failure_keeps_issued_client_and_clears_pending(self):
        store = EncryptedUserStore(uuid4())
        begin_login(
            store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            agent_name="NEXUS", purpose="signin", now=1_000,
        )
        pending = store.read()["pending"]

        def post(url, fields):
            self.assertEqual(fields["client_id"], ISSUED)
            body = self._body(pending["nonce"])
            body["id_token"] = identity(self.key, "wrong-nonce")
            return 200, body

        with self.assertRaises(OAuthError) as failure:
            complete_login(
                store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED},
                endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
                jwks=self.jwks, now=1_100, post=post,
            )
        self.assertEqual(failure.exception.code, "identity")
        saved = store.read()
        self.assertEqual(saved["client_id"], ISSUED)
        self.assertIsNone(saved["pending"])
        self.assertFalse((saved.get("account") or {}).get("access_token"))
        self.assertEqual(self.world.locks, {})

    def test_successful_login_persists_tokens(self):
        store = EncryptedUserStore(uuid4())
        begin_login(
            store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            agent_name="NEXUS", purpose="signin", now=1_000,
        )
        pending = store.read()["pending"]

        def post(url, fields):
            self._assert_lock_held(store)
            return 200, self._body(pending["nonce"])

        result = complete_login(
            store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED},
            endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            jwks=self.jwks, now=1_100, post=post,
        )
        self.assertEqual(result["email"], "owner@example.com")
        saved = store.read()
        self.assertEqual(saved["client_id"], ISSUED)
        self.assertIsNone(saved["pending"])
        self.assertEqual(saved["account"]["access_token"], "SECRET-ACCESS")
        self.assertEqual(saved["account"]["refresh_token"], "SECRET-REFRESH")
        self.assertFalse(saved["account"]["plan_usage_enabled"])
        self.assertEqual(saved["active_provider"], "mcp")
        self.assertEqual(self.world.locks, {})

    def test_dead_refresh_clear_survives_oauth_error(self):
        store = self._signed_in()

        def post(url, fields):
            self.assertEqual(fields["grant_type"], "refresh_token")
            return 400, {"error": "invalid_grant"}

        with self.assertRaises(OAuthError) as failure:
            refresh_login(
                store, endpoints=ENDS, resource=DEFAULT_RESOURCE, jwks=self.jwks,
                now=2_000, post=post,
            )
        self.assertEqual(failure.exception.code, "identity")
        saved = store.read()
        self.assertEqual(saved["client_id"], ISSUED)
        self.assertFalse(saved["account"]["access_token"])
        self.assertFalse(saved["account"]["refresh_token"])
        self.assertEqual(saved["account"]["email"], "owner@example.com")
        self.assertEqual(self.world.locks, {})

    def test_transient_refresh_error_keeps_tokens(self):
        store = self._signed_in()

        def post(url, fields):
            return 503, {"error": "temporarily_unavailable"}

        with self.assertRaises(OAuthError) as failure:
            refresh_login(
                store, endpoints=ENDS, resource=DEFAULT_RESOURCE, jwks=self.jwks,
                now=2_000, post=post,
            )
        self.assertEqual(failure.exception.code, "exchange")
        saved = store.read()
        self.assertEqual(saved["client_id"], ISSUED)
        self.assertEqual(saved["account"]["access_token"], "SECRET-ACCESS")
        self.assertEqual(saved["account"]["refresh_token"], "SECRET-REFRESH")
        self.assertEqual(self.world.locks, {})

    def _signed_in(self):
        store = EncryptedUserStore(uuid4())
        begin_login(
            store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            agent_name="NEXUS", purpose="signin", now=1_000,
        )
        pending = store.read()["pending"]

        def post(url, fields):
            return 200, self._body(pending["nonce"])

        complete_login(
            store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED},
            endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            jwks=self.jwks, now=1_100, post=post,
        )
        return store


if __name__ == "__main__":
    unittest.main()
