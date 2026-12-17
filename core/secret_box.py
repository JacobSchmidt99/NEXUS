"""Authenticated encryption for per-user provider tokens and API keys.

Ciphertext is produced with Fernet (AES-128-CBC + HMAC-SHA256) under NEXUS_MASTER_KEY.
Callers must not log, return, or persist the plaintext.
"""
import os
from cryptography.fernet import Fernet, InvalidToken

SECRET_KINDS = ('chatgpt_oauth', 'openai_api_key', 'xai_api_key')
MAX_SECRET = 8192


def fernet():
    key = os.environ.get('NEXUS_MASTER_KEY', '').strip()
    if not key:
        raise RuntimeError('NEXUS_MASTER_KEY is not set')
    return Fernet(key.encode())


def encrypt_secret(plaintext):
    if not isinstance(plaintext, str):
        raise ValueError('Secret must be text.')
    value = plaintext.strip()
    if not value or len(value) > MAX_SECRET or '\x00' in value:
        raise ValueError('Secret must be 1–8192 characters.')
    return fernet().encrypt(value.encode()).decode()


def decrypt_secret(ciphertext):
    try:
        return fernet().decrypt(ciphertext.encode()).decode()
    except InvalidToken:
        raise ValueError('Stored secret could not be decrypted.')
