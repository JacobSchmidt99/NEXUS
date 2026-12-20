"""Sign in with ChatGPT for a local open-source installation.

Tokens stay in a mode-0600 state file. The browser receives an authorization
URL and, later, a short status code. It does not receive access tokens,
refresh tokens, or the ID token.
"""
import base64
import hashlib
import json
import os
import re
import secrets
import urllib.parse
from contextlib import contextmanager
from uuid import UUID, uuid4

import httpx
import jwt

DYNAMIC_CLIENT = "dynamic_agent_client"
PLAN_SCOPE = "chatgpt.tokens.use.direct"
REQUESTED_SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
DEFAULT_RESOURCE = "https://api.openai.com/v1"
OFFICIAL_ISSUER = "https://auth.openai.com"
OFFICIAL = {
    "issuer": OFFICIAL_ISSUER,
    "authorization_endpoint": "https://auth.openai.com/api/accounts/authorize",
    "token_endpoint": "https://auth.openai.com/api/accounts/oauth/token",
    "revocation_endpoint": "https://auth.openai.com/api/accounts/oauth/revoke",
    "jwks_uri": "https://auth.openai.com/.well-known/jwks.json",
}
ENV_KEYS = {
    "issuer": "NEXUS_OPENAI_ISSUER",
    "authorization_endpoint": "NEXUS_OPENAI_AUTHORIZE_URL",
    "token_endpoint": "NEXUS_OPENAI_TOKEN_URL",
    "revocation_endpoint": "NEXUS_OPENAI_REVOCATION_URL",
    "jwks_uri": "NEXUS_OPENAI_JWKS_URL",
}
CALLBACK_PATH = "/api/auth/chatgpt/callback"
CANONICAL_REDIRECT = "http://127.0.0.1:3000" + CALLBACK_PATH
PENDING_TTL = 15 * 60
# Docker Desktop and WSL2 clocks can lead the container by a few seconds.
# Signature, issuer, audience, and nonce checks stay exact.
ID_TOKEN_LEEWAY = 60
REFRESH_DEAD = {
    "invalid_grant", "invalid_refresh_token", "token_expired",
    "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused",
}
ISSUED_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{7,200}$")

try:
    import fcntl
except ImportError:  # pragma: no cover - core runs on Linux in Compose
    fcntl = None


class OAuthError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def new_secret():
    return secrets.token_urlsafe(32)


def pkce_pair():
    verifier = secrets.token_urlsafe(64)
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return verifier, challenge


def new_host_id():
    return "urn:uuid:" + str(uuid4())


def valid_host_id(value):
    if not isinstance(value, str) or not value.startswith("urn:uuid:"):
        return False
    try:
        UUID(value.removeprefix("urn:uuid:"))
    except ValueError:
        return False
    return True


def valid_issued_client(value):
    return isinstance(value, str) and value != DYNAMIC_CLIENT and ISSUED_ID.fullmatch(value) is not None


def validate_redirect(uri):
    parsed = urllib.parse.urlsplit(uri or "")
    port = parsed.port
    if (
        parsed.scheme != "http"
        or parsed.hostname != "127.0.0.1"
        or port is None
        or not (1 <= port <= 65535)
        or parsed.path != CALLBACK_PATH
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("ChatGPT redirect must be http://127.0.0.1:<port>/api/auth/chatgpt/callback.")
    return f"http://127.0.0.1:{port}{CALLBACK_PATH}"


def same(left, right):
    if not isinstance(left, str) or not isinstance(right, str) or len(left) != len(right):
        return False
    return secrets.compare_digest(left.encode(), right.encode())


def scope_set(value):
    if isinstance(value, (list, tuple)):
        return {str(item) for item in value if str(item).strip()}
    return {part for part in str(value or "").split() if part}


def plan_flags(scope_value, explicit=None):
    """Plan usage follows the granted scope. An explicit false flag disables it."""
    enabled = PLAN_SCOPE in scope_set(scope_value)
    for key in ("plan_usage_enabled", "sharing"):
        if explicit and key in explicit and explicit[key] is False:
            enabled = False
    return {"plan_usage_enabled": enabled, "sharing": enabled}


def unverified_scope(token):
    """Read a scope claim without trusting the token. Used only to disable plan usage."""
    try:
        payload = token.split(".")[1]
        padding = "=" * (-len(payload) % 4)
        claims = json.loads(base64.urlsafe_b64decode(payload + padding))
    except Exception:
        return None
    if not isinstance(claims, dict) or "scope" not in claims:
        return None
    return scope_set(claims.get("scope"))


def plan_from_token_response(body, previous=None):
    previous = previous or {}
    if "scope" not in body and previous:
        flags = {
            "plan_usage_enabled": bool(previous.get("plan_usage_enabled")),
            "sharing": bool(previous.get("sharing")),
        }
    else:
        explicit = {key: body[key] for key in ("plan_usage_enabled", "sharing") if key in body}
        flags = plan_flags(body.get("scope"), explicit)
    claim = unverified_scope(body.get("access_token") or "")
    if claim is not None and PLAN_SCOPE not in claim:
        return {"plan_usage_enabled": False, "sharing": False}
    return flags


def authorize_query(*, client_id, host_id, redirect_uri, resource, state, nonce, challenge, agent_name, login_hint, consent):
    query = {
        "client_id": client_id,
        "response_type": "code",
        "redirect_uri": redirect_uri,
        "scope": REQUESTED_SCOPES,
        "resource": resource,
        "state": state,
        "nonce": nonce,
        "code_challenge_method": "S256",
        "code_challenge": challenge,
        "ext_agent_host_id": host_id,
    }
    if client_id == DYNAMIC_CLIENT:
        query["agent_name_hint"] = agent_name
    elif login_hint:
        query["login_hint"] = login_hint
    if consent:
        query["prompt"] = "consent"
    return query


def authorize_url(endpoint, query):
    return endpoint + "?" + urllib.parse.urlencode(query, quote_via=urllib.parse.quote)


def resolve_endpoints(env, discovery=None):
    endpoints = dict(OFFICIAL)
    explicit = set()
    for key, name in ENV_KEYS.items():
        value = str(env.get(name) or "").strip()
        if not value:
            continue
        endpoints[key] = value.rstrip("/") if key == "issuer" else value
        explicit.add(key)
    if discovery and "authorization_endpoint" not in explicit:
        issuer = str(discovery.get("issuer") or "").rstrip("/")
        if issuer != endpoints["issuer"]:
            raise ValueError("OpenID discovery issuer does not match the configured issuer.")
        host = urllib.parse.urlparse(endpoints["issuer"]).hostname
        for key in ("authorization_endpoint", "token_endpoint", "revocation_endpoint", "jwks_uri"):
            if key in explicit or not discovery.get(key):
                continue
            parsed = urllib.parse.urlparse(discovery[key])
            if parsed.scheme != "https" or parsed.hostname != host:
                raise ValueError("OpenID discovery returned an unexpected endpoint.")
            endpoints[key] = discovery[key]
    for key in ("authorization_endpoint", "token_endpoint", "revocation_endpoint", "jwks_uri"):
        parsed = urllib.parse.urlparse(endpoints[key])
        if parsed.scheme != "https" or not parsed.hostname:
            raise ValueError("OAuth endpoints must be https URLs.")
    return endpoints


def official_endpoints(endpoints):
    host = urllib.parse.urlparse(endpoints["authorization_endpoint"]).hostname
    return endpoints.get("issuer") == OFFICIAL_ISSUER and host == "auth.openai.com"


def fetch_discovery(issuer):
    url = issuer.rstrip("/") + "/.well-known/openid-configuration"
    with httpx.Client(timeout=8, trust_env=False) as client:
        response = client.get(url, headers={"Accept": "application/json"})
        response.raise_for_status()
        document = response.json()
    if not isinstance(document, dict):
        raise ValueError("OpenID discovery was not a document.")
    return document


def fetch_jwks(url):
    with httpx.Client(timeout=8, trust_env=False) as client:
        response = client.get(url, headers={"Accept": "application/json"})
        response.raise_for_status()
        document = response.json()
    if not isinstance(document, dict) or not isinstance(document.get("keys"), list):
        raise OAuthError("identity", "The signing keys could not be read.")
    return document


def agent_name_from(env):
    value = str(env.get("NEXUS_AGENT_NAME") or "NEXUS").strip()
    if not value or len(value) > 40 or any(ch in value for ch in "\r\n&#?"):
        return "NEXUS"
    return value


def resource_from(env):
    value = str(env.get("NEXUS_OPENAI_RESOURCE") or DEFAULT_RESOURCE).strip()
    parsed = urllib.parse.urlparse(value)
    if parsed.scheme != "https" or not parsed.hostname:
        return DEFAULT_RESOURCE
    return value.rstrip("/")


def redirect_from(env):
    return validate_redirect(str(env.get("NEXUS_CHATGPT_REDIRECT_URI") or CANONICAL_REDIRECT))


def fresh_state():
    return {
        "version": 1,
        "ext_agent_host_id": new_host_id(),
        "client_id": None,
        "account": None,
        "pending": None,
        "byok": {},
        "active_provider": "mcp",
        "active_model": None,
        "provider_models": {},
    }


def load_state(raw):
    if not raw or not raw.strip():
        state = fresh_state()
        state["_new"] = True
        return state
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise OAuthError("state", "The local sign-in file is unreadable. It was not replaced.") from exc
    if not isinstance(data, dict) or not valid_host_id(data.get("ext_agent_host_id")):
        raise OAuthError("state", "The local sign-in file is unreadable. It was not replaced.")
    data.setdefault("client_id", None)
    data.setdefault("account", None)
    data.setdefault("pending", None)
    data.setdefault("byok", {})
    data.setdefault("active_provider", "mcp")
    data.setdefault("active_model", None)
    data.setdefault("provider_models", {})
    if not isinstance(data["byok"], dict):
        data["byok"] = {}
    if not isinstance(data["provider_models"], dict):
        data["provider_models"] = {}
    return data


class StateStore:
    def __init__(self, directory):
        self.directory = directory
        self.path = os.path.join(directory, "connection.json")

    def _prepare(self):
        os.makedirs(self.directory, mode=0o700, exist_ok=True)
        os.chmod(self.directory, 0o700)

    @contextmanager
    def exclusive(self):
        self._prepare()
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX)
            os.chmod(self.path, 0o600)
            chunks = []
            while True:
                block = os.read(fd, 65536)
                if not block:
                    break
                chunks.append(block)
                if sum(len(part) for part in chunks) > 1_000_000:
                    raise OAuthError("state", "The local sign-in file is too large.")
            data = load_state(b"".join(chunks))

            def save():
                data.pop("_new", None)
                payload = json.dumps(data, separators=(",", ":")).encode()
                if len(payload) > 1_000_000:
                    raise OAuthError("state", "The local sign-in file is too large.")
                os.lseek(fd, 0, os.SEEK_SET)
                os.ftruncate(fd, 0)
                os.write(fd, payload)
                os.fsync(fd)

            yield data, save
        finally:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)
            try:
                os.chmod(self.path, 0o600)
                os.chmod(self.directory, 0o700)
            except OSError:
                pass

    def read(self):
        with self.exclusive() as (data, save):
            if data.get("_new"):
                save()
            data.pop("_new", None)
            return json.loads(json.dumps(data))


def _unix(value):
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str) and value.isdigit():
        return float(value)
    return None


def verify_id_token(token, *, issuer, audience, jwks, nonce=None):
    try:
        header = jwt.get_unverified_header(token)
    except jwt.InvalidTokenError as exc:
        raise OAuthError("identity", "The ID token could not be read.") from exc
    if header.get("alg") != "RS256":
        raise OAuthError("identity", "The ID token algorithm was rejected.")
    kid = header.get("kid")
    key = None
    for item in jwks.get("keys") or []:
        if kid and item.get("kid") != kid:
            continue
        if item.get("kty") != "RSA":
            continue
        try:
            key = jwt.algorithms.RSAAlgorithm.from_jwk(json.dumps(item))
        except Exception as exc:
            raise OAuthError("identity", "The ID token signing key was rejected.") from exc
        break
    if key is None:
        raise OAuthError("identity", "The ID token signing key was not found.")
    try:
        claims = jwt.decode(
            token, key, algorithms=["RS256"], audience=audience, issuer=issuer,
            leeway=ID_TOKEN_LEEWAY,
            options={"require": ["exp", "iat", "sub", "iss", "aud"]},
        )
    except jwt.InvalidTokenError as exc:
        raise OAuthError("identity", "The ID token was rejected.") from exc
    if nonce is not None and not same(str(claims.get("nonce") or ""), nonce):
        raise OAuthError("identity", "The ID token nonce did not match this sign-in attempt.")
    return claims


def _store_tokens(data, body, *, jwks, issuer, client_id, now, nonce, previous_subject):
    if not isinstance(body, dict) or not body.get("access_token") or not body.get("refresh_token"):
        raise OAuthError("exchange", "The token response was incomplete. The client registration was kept.")
    account = data.get("account") or {}
    flags = plan_from_token_response(body, account if previous_subject else None)
    id_token = body.get("id_token")
    email = ""
    subject = previous_subject or ""
    if id_token:
        claims = verify_id_token(id_token, issuer=issuer, audience=client_id, jwks=jwks, nonce=nonce)
        subject = str(claims.get("sub") or "")
        if previous_subject and subject != previous_subject:
            raise OAuthError("identity", "The sign-in does not match the saved ChatGPT account.")
        email = str(claims.get("email") or "")
    elif not previous_subject:
        raise OAuthError("identity", "The token response did not include an ID token.")
    expires_in = _unix(body.get("expires_in")) or 3600
    scopes = sorted(scope_set(body["scope"])) if "scope" in body else list(account.get("scopes") or [])
    stored = {
        "email": email or account.get("email") or "",
        "subject": subject,
        "issuer": issuer,
        "scopes": scopes,
        "plan_usage_enabled": flags["plan_usage_enabled"],
        "sharing": flags["sharing"],
        "access_token": body["access_token"],
        "refresh_token": body["refresh_token"],
        "id_token": id_token or account.get("id_token") or "",
        "expires_at": now + expires_in,
        "token_type": "Bearer",
    }
    earliest = _unix(body.get("earliest_refresh_at"))
    if earliest:
        stored["earliest_refresh_at"] = earliest
    elif account.get("earliest_refresh_at"):
        stored["earliest_refresh_at"] = account["earliest_refresh_at"]
    data["client_id"] = client_id
    data["account"] = stored
    data["pending"] = None


def post_form(url, fields, timeout=20):
    try:
        with httpx.Client(timeout=timeout, trust_env=False) as client:
            response = client.post(url, data=fields, headers={"Accept": "application/json"})
    except httpx.HTTPError as exc:
        raise OAuthError("exchange", "The authorization server could not be reached.") from exc
    try:
        body = response.json()
    except Exception:
        body = {"error": "invalid_response"}
    if not isinstance(body, dict):
        body = {"error": "invalid_response"}
    return response.status_code, body


def begin_login(store, *, endpoints, redirect_uri, resource, agent_name, purpose, now):
    redirect_uri = validate_redirect(redirect_uri)
    if purpose not in ("signin", "enable_plan"):
        raise OAuthError("state", "Unknown sign-in purpose.")
    with store.exclusive() as (data, save):
        if not valid_host_id(data.get("ext_agent_host_id")):
            data["ext_agent_host_id"] = new_host_id()
        client_id = data.get("client_id") or DYNAMIC_CLIENT
        if client_id != DYNAMIC_CLIENT and not valid_issued_client(client_id):
            client_id = DYNAMIC_CLIENT
        if purpose == "enable_plan" and client_id == DYNAMIC_CLIENT:
            raise OAuthError("incomplete", "Sign in once before enabling plan usage.")
        verifier, challenge = pkce_pair()
        state = new_secret()
        nonce = new_secret()
        account = data.get("account") or {}
        query = authorize_query(
            client_id=client_id, host_id=data["ext_agent_host_id"], redirect_uri=redirect_uri,
            resource=resource, state=state, nonce=nonce, challenge=challenge, agent_name=agent_name,
            login_hint=account.get("email") if client_id != DYNAMIC_CLIENT else "",
            consent=purpose == "enable_plan",
        )
        data["pending"] = {
            "state": state, "nonce": nonce, "verifier": verifier, "redirect_uri": redirect_uri,
            "client_id": client_id, "created_at": now,
        }
        save()
        return authorize_url(endpoints["authorization_endpoint"], query)


def _issued_client(pending, query):
    returned = query.get("client_id") or ""
    if pending["client_id"] == DYNAMIC_CLIENT:
        if not valid_issued_client(returned):
            raise OAuthError("incomplete", "ChatGPT did not return a client registration.")
        return returned
    if returned and not same(returned, pending["client_id"]):
        raise OAuthError("state", "The returned client registration does not match this sign-in.")
    if not valid_issued_client(pending["client_id"]):
        raise OAuthError("incomplete", "The saved client registration cannot be reused.")
    return pending["client_id"]


def complete_login(store, query, *, endpoints, redirect_uri, resource, jwks, now, post=post_form):
    redirect_uri = validate_redirect(redirect_uri)
    with store.exclusive() as (data, save):
        pending = data.get("pending") or {}
        if not pending or now - float(pending.get("created_at") or 0) > PENDING_TTL:
            data["pending"] = None
            save()
            raise OAuthError("state", "That sign-in attempt expired. Start again.")
        if not same(query.get("state") or "", pending.get("state") or ""):
            raise OAuthError("state", "That sign-in attempt did not match. Start again.")
        issuer = query.get("iss")
        if issuer and issuer.rstrip("/") != endpoints["issuer"]:
            raise OAuthError("identity", "The authorization response issuer was rejected.")
        if query.get("error"):
            data["pending"] = None
            save()
            code = "denied" if query.get("error") == "access_denied" else "exchange"
            raise OAuthError(code, "Sign-in did not finish.")
        if not query.get("code") or any(ch.isspace() for ch in str(query.get("code"))) or len(str(query.get("code"))) > 2048:
            raise OAuthError("exchange", "The authorization response did not include a usable code.")
        issued = _issued_client(pending, query)
        data["client_id"] = issued
        save()
        status, body = post(endpoints["token_endpoint"], {
            "grant_type": "authorization_code",
            "client_id": issued,
            "code": query["code"],
            "code_verifier": pending["verifier"],
            "redirect_uri": redirect_uri,
            "resource": resource,
        })
        if status != 200:
            data["pending"] = None
            save()
            raise OAuthError("exchange", "Token exchange failed. The client registration was kept.")
        previous = (data.get("account") or {}).get("subject") or ""
        try:
            _store_tokens(
                data, body, jwks=jwks, issuer=endpoints["issuer"], client_id=issued, now=now,
                nonce=pending.get("nonce"), previous_subject=previous,
            )
        except OAuthError:
            data["pending"] = None
            save()
            raise
        _select_chatgpt_after_grant(data)
        save()
        account = data["account"]
        return {"plan_usage_enabled": account["plan_usage_enabled"], "email": account["email"]}


def refresh_login(store, *, endpoints, resource, jwks, now, post=post_form, force=False):
    with store.exclusive() as (data, save):
        account = data.get("account") or {}
        refresh = account.get("refresh_token")
        client_id = data.get("client_id")
        if not refresh or not valid_issued_client(client_id):
            raise OAuthError("identity", "ChatGPT sign-in expired. Continue with ChatGPT again.")
        earliest = _unix(account.get("earliest_refresh_at"))
        if not force and earliest and now < earliest and token_is_fresh(account, now, skew=0):
            return account["access_token"]
        status, body = post(endpoints["token_endpoint"], {
            "grant_type": "refresh_token",
            "client_id": client_id,
            "refresh_token": refresh,
            "resource": resource,
        })
        if status != 200:
            error = body.get("error") if isinstance(body, dict) else "exchange"
            if error in REFRESH_DEAD:
                _clear_secrets(data)
                save()
                raise OAuthError("identity", "ChatGPT sign-in expired. Continue with ChatGPT again. The saved registration will be reused.")
            raise OAuthError("exchange", "The ChatGPT session could not be refreshed.")
        _store_tokens(
            data, body, jwks=jwks, issuer=endpoints["issuer"], client_id=client_id, now=now,
            nonce=None, previous_subject=account.get("subject") or "",
        )
        save()
        return data["account"]["access_token"]


def token_is_fresh(account, now, skew=90):
    try:
        return float(account.get("expires_at") or 0) - skew > now
    except (TypeError, ValueError):
        return False


def usable_access_token(store, *, endpoints, resource, jwks, now, post=post_form):
    snapshot = store.read()
    account = snapshot.get("account") or {}
    if account.get("access_token") and token_is_fresh(account, now):
        return account["access_token"]
    return refresh_login(store, endpoints=endpoints, resource=resource, jwks=jwks, now=now, post=post)


def _select_chatgpt_after_grant(data):
    """After ChatGPT plan usage is granted, select it so the next send can run."""
    account = data.get("account") or {}
    if not account.get("plan_usage_enabled"):
        return
    remembered = data.get("provider_models") if isinstance(data.get("provider_models"), dict) else {}
    current = data.get("active_model") if data.get("active_provider") == "chatgpt" else None
    chosen = current if isinstance(current, str) and current else remembered.get("chatgpt")
    data["active_provider"] = "chatgpt"
    data["active_model"] = chosen if isinstance(chosen, str) and chosen else None


def _clear_secrets(data):
    account = data.get("account") or {}
    data["account"] = {
        "email": account.get("email") or "",
        "subject": account.get("subject") or "",
        "issuer": account.get("issuer") or "",
        "scopes": [],
        "plan_usage_enabled": False,
        "sharing": False,
        "access_token": "",
        "refresh_token": "",
        "id_token": "",
        "expires_at": 0,
        "token_type": "Bearer",
    } if account.get("email") or account.get("subject") else None
    data["pending"] = None
    if data.get("active_provider") == "chatgpt":
        data["active_provider"] = "mcp"
        data["active_model"] = None


def disconnect_login(store, *, endpoints, post=post_form):
    with store.exclusive() as (data, save):
        account = data.get("account") or {}
        refresh = account.get("refresh_token") or ""
        client_id = data.get("client_id")
        revoked = False
        if refresh and valid_issued_client(client_id):
            try:
                status, _body = post(endpoints["revocation_endpoint"], {
                    "token": refresh,
                    "token_type_hint": "refresh_token",
                    "client_id": client_id,
                })
                revoked = status == 200
            except OAuthError:
                revoked = False
        kept = data.get("client_id")
        host = data.get("ext_agent_host_id")
        _clear_secrets(data)
        data["client_id"] = kept
        data["ext_agent_host_id"] = host
        save()
        return {"revoked": revoked, "registered": valid_issued_client(kept)}


def clean_api_key(value):
    if value is None:
        return ""
    key = str(value).strip()
    if not key:
        return ""
    if len(key) < 12 or len(key) > 300 or any(ch.isspace() for ch in key):
        raise ValueError("The API key was rejected. Paste the key with no spaces.")
    return key


def set_api_key(data, provider, value):
    if provider not in ("xai", "openai"):
        raise ValueError("Choose xAI or OpenAI.")
    key = clean_api_key(value)
    byok = data.setdefault("byok", {})
    if not key:
        byok.pop(provider, None)
        if data.get("active_provider") == provider:
            data["active_provider"] = "mcp"
            data["active_model"] = None
        return False
    byok[provider] = key
    return True


def configured_key(data, provider):
    value = (data.get("byok") or {}).get(provider) or ""
    return value if isinstance(value, str) and value else ""
