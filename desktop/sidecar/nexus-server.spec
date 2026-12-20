# -*- mode: python ; coding: utf-8 -*-
from pathlib import Path

ROOT = Path(SPECPATH).resolve().parents[1]
SIDECAR = Path(SPECPATH).resolve()

a = Analysis(
    [str(SIDECAR / "nexus_server.py")],
    pathex=[str(ROOT / "core"), str(SIDECAR)],
    binaries=[],
    datas=[
        (str(ROOT / "core"), "core"),
        (str(ROOT / "ui" / "index.html"), "ui"),
        (str(ROOT / "ui" / "app.js"), "ui"),
        (str(ROOT / "ui" / "style.css"), "ui"),
        (str(ROOT / "migrations"), "migrations"),
        (str(SIDECAR / "schema.sql"), "."),
        (str(SIDECAR / "sqlite_db.py"), "."),
    ],
    hiddenimports=[
        "uvicorn.logging",
        "uvicorn.loops",
        "uvicorn.loops.auto",
        "uvicorn.protocols",
        "uvicorn.protocols.http",
        "uvicorn.protocols.http.auto",
        "uvicorn.protocols.websockets.auto",
        "uvicorn.lifespan",
        "uvicorn.lifespan.on",
        "sqlite_db",
        "app",
        "db",
        "auth",
        "siwc",
        "psycopg",
        "psycopg.errors",
        "psycopg.types.json",
        "argon2",
        "cryptography",
        "httpx",
        "jwt",
        "mcp",
        "multipart",
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="nexus-server",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
)
