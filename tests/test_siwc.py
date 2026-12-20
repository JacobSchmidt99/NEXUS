import base64
import hashlib
import json
import os
import stat
import tempfile
import time
import unittest
import urllib.parse
from pathlib import Path

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from providers import connection_view
from siwc import (
    CANONICAL_REDIRECT, DEFAULT_RESOURCE, DYNAMIC_CLIENT, ID_TOKEN_LEEWAY, OAuthError, PLAN_SCOPE, StateStore,
    authorize_query, authorize_url, begin_login, complete_login, disconnect_login, new_secret,
    pkce_pair, plan_flags, plan_from_token_response, redirect_from, refresh_login, resolve_endpoints,
    usable_access_token, validate_redirect, valid_host_id, verify_id_token,
)
from spend import summarize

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


def sign(private_key, claims, kid="test-key"):
    return jwt.encode(claims, private_key, algorithm="RS256", headers={"kid": kid})


def identity(private_key, nonce, client_id=ISSUED, subject="user-1"):
    now = int(time.time())
    return sign(private_key, {
        "iss": "https://auth.openai.com", "aud": client_id, "sub": subject, "nonce": nonce,
        "email": "owner@example.com", "iat": now, "exp": now + 3600,
    })


class SiwcTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = StateStore(self.tmp.name)
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.other = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.jwks = jwk_set(self.key)

    def tearDown(self):
        self.tmp.cleanup()

    def test_pkce_state_and_nonce(self):
        verifier, challenge = pkce_pair()
        digest = hashlib.sha256(verifier.encode("ascii")).digest()
        self.assertEqual(challenge, base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii"))
        self.assertNotIn("=", challenge)
        self.assertGreaterEqual(len(verifier), 43)
        self.assertLessEqual(len(verifier), 128)
        self.assertNotEqual(pkce_pair()[0], verifier)
        state, nonce = new_secret(), new_secret()
        self.assertNotEqual(state, nonce)
        self.assertGreaterEqual(len(state), 32)
        self.assertTrue(valid_host_id(self.store.read()["ext_agent_host_id"]))
        self.assertEqual(self.store.read()["ext_agent_host_id"], self.store.read()["ext_agent_host_id"])
        self.assertEqual(stat.S_IMODE(os.stat(self.store.path).st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(os.stat(self.store.directory).st_mode), 0o700)

    def test_first_authorize_url_and_redirect(self):
        host = self.store.read()["ext_agent_host_id"]
        verifier, challenge = pkce_pair()
        query = authorize_query(
            client_id=DYNAMIC_CLIENT, host_id=host, redirect_uri=CANONICAL_REDIRECT,
            resource=DEFAULT_RESOURCE, state="state-1", nonce="nonce-1", challenge=challenge,
            agent_name="NEXUS", login_hint="", consent=False,
        )
        url = authorize_url(ENDS["authorization_endpoint"], query)
        parsed = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        self.assertEqual(parsed["client_id"], [DYNAMIC_CLIENT])
        self.assertEqual(parsed["agent_name_hint"], ["NEXUS"])
        self.assertEqual(parsed["ext_agent_host_id"], [host])
        self.assertEqual(parsed["resource"], [DEFAULT_RESOURCE])
        self.assertEqual(parsed["code_challenge_method"], ["S256"])
        self.assertEqual(parsed["code_challenge"], [challenge])
        self.assertEqual(parsed["response_type"], ["code"])
        self.assertIn(PLAN_SCOPE, parsed["scope"][0])
        self.assertNotIn(verifier, url)
        self.assertNotIn("id_token", url)
        self.assertNotIn("access_token", url)
        self.assertNotIn("refresh_token", url)
        returning = authorize_query(
            client_id=ISSUED, host_id=host, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            state="s", nonce="n", challenge=challenge, agent_name="NEXUS",
            login_hint="owner@example.com", consent=False,
        )
        self.assertNotIn("agent_name_hint", returning)
        self.assertEqual(returning["login_hint"], "owner@example.com")
        self.assertNotIn("id_token", returning)
        consent = authorize_query(
            client_id=ISSUED, host_id=host, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            state="s", nonce="n", challenge=challenge, agent_name="NEXUS", login_hint="", consent=True,
        )
        self.assertEqual(consent["prompt"], "consent")
        self.assertEqual(validate_redirect(CANONICAL_REDIRECT), CANONICAL_REDIRECT)
        fallback = "http://127.0.0.1:54321/api/auth/chatgpt/callback"
        self.assertEqual(validate_redirect(fallback), fallback)
        for bad in ("http://localhost:3000/api/auth/chatgpt/callback", "https://example.com/api/auth/chatgpt/callback", "http://127.0.0.1:3000/callback"):
            with self.assertRaises(ValueError):
                validate_redirect(bad)
        self.assertEqual(redirect_from({}), CANONICAL_REDIRECT)
        self.assertEqual(redirect_from({"NEXUS_CHATGPT_REDIRECT_URI": fallback}), fallback)

    def test_discovery_rejects_unexpected_hosts(self):
        document = dict(ENDS)
        self.assertEqual(resolve_endpoints({}, document)["token_endpoint"], ENDS["token_endpoint"])
        bad = dict(document)
        bad["authorization_endpoint"] = "https://evil.example/authorize"
        with self.assertRaises(ValueError):
            resolve_endpoints({}, bad)
        with self.assertRaises(ValueError):
            resolve_endpoints({"NEXUS_OPENAI_AUTHORIZE_URL": "http://127.0.0.1/authorize"}, None)
        mismatched = dict(document, issuer="https://evil.example")
        with self.assertRaises(ValueError):
            resolve_endpoints({}, mismatched)

    def _exchange(self, nonce, scope=None, access="SECRET-ACCESS", refresh="SECRET-REFRESH", client_id=ISSUED):
        body = {
            "access_token": access, "refresh_token": refresh, "token_type": "Bearer", "expires_in": 3600,
            "id_token": identity(self.key, nonce, client_id),
        }
        if scope is not None:
            body["scope"] = scope
        return body

    def test_callback_persists_client_before_exchange_and_verifies_plan(self):
        begin_login(self.store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, agent_name="NEXUS", purpose="signin", now=1_000)
        pending = self.store.read()["pending"]
        seen = {}

        def post(url, fields):
            saved = json.loads(Path(self.store.path).read_text())
            seen["saved"] = saved["client_id"]
            seen["posted"] = fields["client_id"]
            self.assertEqual(fields["grant_type"], "authorization_code")
            self.assertEqual(fields["code_verifier"], pending["verifier"])
            self.assertEqual(fields["redirect_uri"], CANONICAL_REDIRECT)
            self.assertEqual(fields["resource"], DEFAULT_RESOURCE)
            self.assertNotIn("client_secret", fields)
            return 200, self._exchange(pending["nonce"], scope="openid profile email offline_access resource.invoke " + PLAN_SCOPE)

        result = complete_login(
            self.store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED},
            endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            jwks=self.jwks, now=1_100, post=post,
        )
        self.assertEqual(seen["saved"], ISSUED)
        self.assertEqual(seen["posted"], ISSUED)
        self.assertTrue(result["plan_usage_enabled"])
        saved = self.store.read()
        self.assertEqual(saved["client_id"], ISSUED)
        self.assertIsNone(saved["pending"])
        self.assertEqual(saved["account"]["email"], "owner@example.com")
        self.assertTrue(saved["account"]["sharing"])
        self.assertEqual(saved["active_provider"], "chatgpt")
        self.assertIsNone(saved["active_model"])
        self.assertNotIn("SECRET-ACCESS", json.dumps(self._view(saved)))

    def test_plan_grant_selects_chatgpt_and_keeps_saved_models(self):
        with self.store.exclusive() as (data, save):
            data["active_provider"] = "xai"
            data["active_model"] = "grok-4.7"
            data["provider_models"] = {"xai": "grok-4.7", "chatgpt": "gpt-saved"}
            save()
        begin_login(self.store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, agent_name="NEXUS", purpose="signin", now=1_000)
        pending = self.store.read()["pending"]

        def post(url, fields):
            return 200, self._exchange(pending["nonce"], scope="openid profile email offline_access resource.invoke " + PLAN_SCOPE)

        complete_login(
            self.store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED},
            endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            jwks=self.jwks, now=1_100, post=post,
        )
        saved = self.store.read()
        self.assertTrue(saved["account"]["plan_usage_enabled"])
        self.assertEqual(saved["active_provider"], "chatgpt")
        self.assertEqual(saved["active_model"], "gpt-saved")
        self.assertEqual(saved["provider_models"]["xai"], "grok-4.7")

    def test_signin_without_plan_usage_leaves_the_selected_provider(self):
        with self.store.exclusive() as (data, save):
            data["active_provider"] = "xai"
            data["active_model"] = "grok-4.7"
            save()
        begin_login(self.store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, agent_name="NEXUS", purpose="signin", now=1_000)
        pending = self.store.read()["pending"]

        def post(url, fields):
            return 200, self._exchange(pending["nonce"], scope="openid profile email")

        complete_login(
            self.store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED},
            endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE,
            jwks=self.jwks, now=1_100, post=post,
        )
        saved = self.store.read()
        self.assertFalse(saved["account"]["plan_usage_enabled"])
        self.assertEqual(saved["active_provider"], "xai")
        self.assertEqual(saved["active_model"], "grok-4.7")

    def test_rejected_callback_does_not_exchange_or_store_dynamic_client(self):
        calls = []

        def post(url, fields):
            calls.append(fields)
            return 500, {"error": "should-not-run"}

        begin_login(self.store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, agent_name="NEXUS", purpose="signin", now=1_000)
        pending = self.store.read()["pending"]
        with self.assertRaises(OAuthError) as denied:
            complete_login(self.store, {"error": "access_denied", "state": pending["state"]}, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, jwks=self.jwks, now=1_100, post=post)
        self.assertEqual(denied.exception.code, "denied")
        begin_login(self.store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, agent_name="NEXUS", purpose="signin", now=1_200)
        pending = self.store.read()["pending"]
        with self.assertRaises(OAuthError) as incomplete:
            complete_login(self.store, {"code": "auth-code", "state": pending["state"], "client_id": DYNAMIC_CLIENT}, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, jwks=self.jwks, now=1_300, post=post)
        self.assertEqual(incomplete.exception.code, "incomplete")
        self.assertEqual(calls, [])
        self.assertIsNone(self.store.read()["client_id"])

    def test_exchange_failure_keeps_registration_for_retry(self):
        begin_login(self.store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, agent_name="NEXUS", purpose="signin", now=1_000)
        pending = self.store.read()["pending"]

        def post(url, fields):
            return 400, {"error": "invalid_grant"}

        with self.assertRaises(OAuthError) as failure:
            complete_login(self.store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED}, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, jwks=self.jwks, now=1_100, post=post)
        self.assertEqual(failure.exception.code, "exchange")
        saved = self.store.read()
        self.assertEqual(saved["client_id"], ISSUED)
        self.assertIsNone(saved["pending"])
        self.assertFalse((saved.get("account") or {}).get("access_token"))
        url = begin_login(self.store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, agent_name="NEXUS", purpose="signin", now=2_000)
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)
        self.assertEqual(query["client_id"], [ISSUED])
        self.assertNotIn("agent_name_hint", query)

    def test_bad_signature_nonce_and_audience_are_rejected(self):
        def attempt(build):
            begin_login(self.store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, agent_name="NEXUS", purpose="signin", now=1_000)
            pending = self.store.read()["pending"]

            def post(url, fields):
                return 200, build(pending["nonce"])

            with self.assertRaises(OAuthError) as error:
                complete_login(self.store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED}, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, jwks=self.jwks, now=1_100, post=post)
            self.assertEqual(error.exception.code, "identity")
            self.assertEqual(self.store.read()["client_id"], ISSUED)
            self.assertFalse((self.store.read().get("account") or {}).get("access_token"))

        attempt(lambda nonce: self._exchange("wrong-nonce"))
        attempt(lambda nonce: {**self._exchange(nonce), "id_token": identity(self.other, nonce)})
        attempt(lambda nonce: {**self._exchange(nonce), "id_token": identity(self.key, nonce, client_id="oaiapp_other01")})

    def test_id_token_leeway_covers_minor_clock_skew_only(self):
        self.assertEqual(ID_TOKEN_LEEWAY, 60)
        now = int(time.time())
        nonce = "nonce-skew"
        within = ID_TOKEN_LEEWAY - 5
        beyond = ID_TOKEN_LEEWAY + 30

        def token(**claims):
            body = {
                "iss": "https://auth.openai.com", "aud": ISSUED, "sub": "user-1", "nonce": nonce,
                "email": "owner@example.com", "iat": now, "exp": now + 3600,
            }
            body.update(claims)
            return sign(self.key, body)

        early = verify_id_token(
            token(iat=now + within),
            issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce=nonce,
        )
        self.assertEqual(early["email"], "owner@example.com")
        just_expired = verify_id_token(
            token(iat=now - 3600, exp=now - within),
            issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce=nonce,
        )
        self.assertEqual(just_expired["sub"], "user-1")
        early_nbf = verify_id_token(
            token(nbf=now + within),
            issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce=nonce,
        )
        self.assertEqual(early_nbf["aud"], ISSUED)

        with self.assertRaises(OAuthError) as future:
            verify_id_token(
                token(iat=now + beyond),
                issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce=nonce,
            )
        self.assertEqual(future.exception.code, "identity")
        with self.assertRaises(OAuthError) as stale:
            verify_id_token(
                token(iat=now - 7200, exp=now - beyond),
                issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce=nonce,
            )
        self.assertEqual(stale.exception.code, "identity")
        with self.assertRaises(OAuthError) as early_not_before:
            verify_id_token(
                token(nbf=now + beyond),
                issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce=nonce,
            )
        self.assertEqual(early_not_before.exception.code, "identity")
        with self.assertRaises(OAuthError):
            verify_id_token(
                token(aud="oaiapp_other01"),
                issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce=nonce,
            )
        with self.assertRaises(OAuthError):
            verify_id_token(
                token(iss="https://evil.example"),
                issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce=nonce,
            )
        forged = sign(self.other, {
            "iss": "https://auth.openai.com", "aud": ISSUED, "sub": "user-1", "nonce": nonce,
            "iat": now, "exp": now + 3600,
        })
        with self.assertRaises(OAuthError):
            verify_id_token(forged, issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce=nonce)
        with self.assertRaises(OAuthError):
            verify_id_token(token(), issuer=ENDS["issuer"], audience=ISSUED, jwks=self.jwks, nonce="other-nonce")

    def test_refresh_rotates_and_disconnect_keeps_registration(self):
        self._sign_in()
        saved = self.store.read()
        old_refresh = saved["account"]["refresh_token"]
        pending_nonce = "unused"

        def post(url, fields):
            self.assertEqual(fields["grant_type"], "refresh_token")
            self.assertEqual(fields["refresh_token"], old_refresh)
            self.assertEqual(fields["client_id"], ISSUED)
            body = self._exchange(pending_nonce, access="SECRET-ACCESS-2", refresh="SECRET-REFRESH-2")
            body.pop("scope", None)
            body["id_token"] = identity(self.key, "different-nonce")
            return 200, body

        token = refresh_login(self.store, endpoints=ENDS, resource=DEFAULT_RESOURCE, jwks=self.jwks, now=int(time.time()) + 10, post=post)
        self.assertEqual(token, "SECRET-ACCESS-2")
        rotated = self.store.read()
        self.assertEqual(rotated["client_id"], ISSUED)
        self.assertEqual(rotated["account"]["refresh_token"], "SECRET-REFRESH-2")
        self.assertNotEqual(rotated["account"]["refresh_token"], old_refresh)
        self.assertTrue(rotated["account"]["plan_usage_enabled"])
        with self.store.exclusive() as (data, save):
            data["active_provider"] = "chatgpt"
            save()
        revoked = {}

        def revoke(url, fields):
            revoked["token"] = fields["token"]
            revoked["hint"] = fields["token_type_hint"]
            return 200, {}

        result = disconnect_login(self.store, endpoints=ENDS, post=revoke)
        self.assertTrue(result["revoked"])
        self.assertEqual(revoked["token"], "SECRET-REFRESH-2")
        self.assertEqual(revoked["hint"], "refresh_token")
        cleared = self.store.read()
        self.assertEqual(cleared["client_id"], ISSUED)
        self.assertEqual(cleared["ext_agent_host_id"], saved["ext_agent_host_id"])
        self.assertFalse(cleared["account"]["access_token"])
        self.assertFalse(cleared["account"]["refresh_token"])
        self.assertEqual(cleared["active_provider"], "mcp")

    def test_disconnect_clears_tokens_when_revocation_fails(self):
        self._sign_in()

        def post(url, fields):
            raise OAuthError("exchange", "down")

        result = disconnect_login(self.store, endpoints=ENDS, post=post)
        self.assertFalse(result["revoked"])
        saved = self.store.read()
        self.assertEqual(saved["client_id"], ISSUED)
        self.assertFalse(saved["account"]["access_token"])

    def test_plan_flag_requires_scope_and_access_token_claim(self):
        self.assertTrue(plan_flags("openid " + PLAN_SCOPE)["plan_usage_enabled"])
        self.assertTrue(plan_flags("openid " + PLAN_SCOPE)["sharing"])
        self.assertFalse(plan_flags("openid email")["plan_usage_enabled"])
        self.assertFalse(plan_flags("openid " + PLAN_SCOPE, {"sharing": False})["sharing"])
        self.assertFalse(plan_flags("openid", {"plan_usage_enabled": True})["plan_usage_enabled"])
        header = base64.urlsafe_b64encode(b'{"alg":"none"}').rstrip(b"=").decode()
        payload = base64.urlsafe_b64encode(json.dumps({"scope": "openid email"}).encode()).rstrip(b"=").decode()
        flags = plan_from_token_response({"scope": "openid " + PLAN_SCOPE, "access_token": header + "." + payload + ".x"})
        self.assertFalse(flags["plan_usage_enabled"])
        self.assertFalse(flags["sharing"])

    def test_corrupt_state_is_not_replaced(self):
        path = Path(self.store.path)
        path.write_text("{", encoding="utf-8")
        os.chmod(path, 0o600)
        with self.assertRaises(OAuthError):
            self.store.read()
        self.assertEqual(path.read_text(encoding="utf-8"), "{")

    def test_usable_token_refreshes_when_expired(self):
        self._sign_in(expires_in=1)
        with self.store.exclusive() as (data, save):
            data["account"]["expires_at"] = time.time() - 10
            save()

        def post(url, fields):
            self.assertEqual(fields["grant_type"], "refresh_token")
            body = self._exchange("n", access="SECRET-ACCESS-NEW", refresh="SECRET-REFRESH-NEW")
            body["id_token"] = identity(self.key, "n")
            return 200, body

        token = usable_access_token(self.store, endpoints=ENDS, resource=DEFAULT_RESOURCE, jwks=self.jwks, now=time.time(), post=post)
        self.assertEqual(token, "SECRET-ACCESS-NEW")

    def _sign_in(self, expires_in=3600):
        begin_login(self.store, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, agent_name="NEXUS", purpose="signin", now=1_000)
        pending = self.store.read()["pending"]

        def post(url, fields):
            body = self._exchange(pending["nonce"], scope="openid profile email offline_access resource.invoke " + PLAN_SCOPE)
            body["expires_in"] = expires_in
            return 200, body

        complete_login(self.store, {"code": "auth-code", "state": pending["state"], "client_id": ISSUED}, endpoints=ENDS, redirect_uri=CANONICAL_REDIRECT, resource=DEFAULT_RESOURCE, jwks=self.jwks, now=1_100, post=post)

    def _view(self, state):
        totals = summarize([], __import__("datetime").datetime.now(__import__("datetime").timezone.utc))
        return connection_view(
            state, totals=totals, cap=__import__("decimal").Decimal("1.00"),
            models={"chatgpt": [{"slug": "gpt-test", "display_name": "GPT"}], "xai": [], "openai": []},
            max_output=1024, authorize_host="auth.openai.com", official=True,
        )


if __name__ == "__main__":
    unittest.main()
