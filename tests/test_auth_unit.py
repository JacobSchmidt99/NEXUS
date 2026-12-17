"""Always-on checks for hashing, cookies, CSRF, rate limits, encryption, and the migration script."""
import os
import unittest
from cryptography.fernet import Fernet
from argon2.low_level import Type
from auth import csrf_ok, hasher, secure_cookie, verify_password, auth_attempts, RateLimiter
from mcp_auth import parse_bearer, digest
from migrate import migration_file, sql_statements
from secret_box import decrypt_secret, encrypt_secret


class RequestStub:
    def __init__(self, scheme='http', forwarded=None):
        self.url = type('URL', (), {'scheme': scheme})()
        self.headers = {} if forwarded is None else {'x-forwarded-proto': forwarded}


class TestPasswords(unittest.TestCase):
    def test_argon2id_round_trip(self):
        stored = hasher.hash('a correct password')
        self.assertIn('$argon2id$', stored)
        self.assertEqual(hasher._parameters.type, Type.ID)
        self.assertTrue(verify_password(stored, 'a correct password'))
        self.assertFalse(verify_password(stored, 'a wrong password'))
        self.assertNotEqual(stored, hasher.hash('a correct password'))
        self.assertFalse(verify_password(None, 'a correct password'))


class TestCookiesAndCsrf(unittest.TestCase):
    def tearDown(self):
        os.environ.pop('NEXUS_SECURE_COOKIES', None)

    def test_secure_flag_matrix(self):
        os.environ.pop('NEXUS_SECURE_COOKIES', None)
        self.assertFalse(secure_cookie(RequestStub('http')))
        self.assertTrue(secure_cookie(RequestStub('http', 'https')))
        self.assertTrue(secure_cookie(RequestStub('http', 'https,http')))
        self.assertFalse(secure_cookie(RequestStub('https', 'http')))
        os.environ['NEXUS_SECURE_COOKIES'] = '1'
        self.assertTrue(secure_cookie(RequestStub('http')))
        os.environ['NEXUS_SECURE_COOKIES'] = '0'
        self.assertFalse(secure_cookie(RequestStub('https', 'https')))

    def test_csrf_compare(self):
        self.assertTrue(csrf_ok('token-value', 'token-value'))
        self.assertFalse(csrf_ok('token-value', 'token-valuE'))
        self.assertFalse(csrf_ok('token-value', ''))
        self.assertFalse(csrf_ok('', 'token-value'))
        self.assertFalse(csrf_ok('token-value', 'x' * 201))


class TestRateLimit(unittest.TestCase):
    def test_window_blocks_then_resets(self):
        limiter = RateLimiter(limit=2, window_seconds=600)
        self.assertTrue(limiter.allow('login', '10.0.0.1'))
        self.assertTrue(limiter.allow('login', '10.0.0.1'))
        self.assertFalse(limiter.allow('login', '10.0.0.1'))
        self.assertTrue(limiter.allow('login', '10.0.0.2'))
        self.assertTrue(limiter.allow('signup', '10.0.0.1'))
        limiter.reset()
        self.assertTrue(limiter.allow('login', '10.0.0.1'))
        self.assertIs(auth_attempts.allow.__func__, RateLimiter.allow)


class TestSecretBox(unittest.TestCase):
    def setUp(self):
        self.previous = os.environ.get('NEXUS_MASTER_KEY')
        os.environ['NEXUS_MASTER_KEY'] = Fernet.generate_key().decode()

    def tearDown(self):
        if self.previous is None:
            os.environ.pop('NEXUS_MASTER_KEY', None)
        else:
            os.environ['NEXUS_MASTER_KEY'] = self.previous

    def test_round_trip_hides_plaintext(self):
        secret = 'sk-test-plaintext-do-not-store'
        stored = encrypt_secret(secret)
        self.assertNotIn(secret, stored)
        self.assertEqual(decrypt_secret(stored), secret)
        os.environ['NEXUS_MASTER_KEY'] = Fernet.generate_key().decode()
        with self.assertRaises(ValueError):
            decrypt_secret(stored)

    def test_powershell_style_key_is_a_fernet_key(self):
        raw = os.urandom(32)
        import base64
        key = base64.urlsafe_b64encode(raw).decode()
        os.environ['NEXUS_MASTER_KEY'] = key
        self.assertEqual(decrypt_secret(encrypt_secret('oauth-token')), 'oauth-token')


class TestBearerParse(unittest.TestCase):
    def test_parse_and_hash(self):
        self.assertEqual(parse_bearer('Bearer nxm_abc'), 'nxm_abc')
        self.assertEqual(parse_bearer('bearer nxm_abc'), 'nxm_abc')
        self.assertIsNone(parse_bearer('Basic nxm_abc'))
        self.assertIsNone(parse_bearer('Bearer one two'))
        self.assertIsNone(parse_bearer(None))
        self.assertEqual(len(digest('nxm_abc')), 64)
        self.assertNotIn('nxm_abc', digest('nxm_abc'))


class TestMigrationScript(unittest.TestCase):
    def test_statements_cover_auth_tables(self):
        script = migration_file().read_text(encoding='utf-8')
        parts = sql_statements(script)
        blob = '\n'.join(parts)
        for name in ('users', 'sessions', 'user_secrets', 'mcp_tokens', 'chats', 'messages', 'user_id'):
            self.assertIn(name, blob)
        renamed = [part for part in parts if 'RENAME TO brainstorm_sessions' in part]
        self.assertEqual(len(renamed), 1)
        self.assertIn('END $$', renamed[0])
        self.assertIn(';', renamed[0])
