"""Desktop sidecar: serve the existing UI and core on loopback."""
from __future__ import annotations

import argparse
import os
import signal
import socket
import sys
import threading
import time
from pathlib import Path

HOST = "127.0.0.1"
DEFAULT_PORT = 3000


def frozen():
    return bool(getattr(sys, "frozen", False))


def bundle_root():
    if frozen():
        return Path(getattr(sys, "_MEIPASS"))
    return Path(__file__).resolve().parents[2]


def sidecar_root():
    if frozen():
        return Path(getattr(sys, "_MEIPASS"))
    return Path(__file__).resolve().parent


def app_data_dir():
    override = os.environ.get("NEXUS_DATA_DIR", "").strip()
    if override:
        return Path(override)
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
        return base / "NEXUS"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "NEXUS"
    xdg = os.environ.get("XDG_DATA_HOME", "").strip()
    return Path(xdg) / "NEXUS" if xdg else Path.home() / ".local" / "share" / "NEXUS"


def ui_dir():
    override = os.environ.get("NEXUS_UI_DIR", "").strip()
    if override:
        return Path(override)
    bundled = bundle_root() / "ui"
    if (bundled / "index.html").is_file():
        return bundled
    return bundle_root() / "ui"


def loopback_redirect(port):
    return f"http://{HOST}:{int(port)}/api/auth/chatgpt/callback"


def port_free(port, host=HOST):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind((host, int(port)))
        except OSError:
            return False
    return True


def choose_loopback_port(preferred=DEFAULT_PORT, host=HOST):
    preferred = int(preferred)
    if preferred > 0 and port_free(preferred, host):
        return preferred
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return sock.getsockname()[1]


def prepare_environment(port=DEFAULT_PORT):
    data = app_data_dir()
    data.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        os.chmod(data, 0o700)
    except OSError:
        pass
    os.environ["NEXUS_DATA_DIR"] = str(data)
    os.environ["NEXUS_SQLITE_PATH"] = str(data / "nexus.sqlite")
    os.environ["NEXUS_UI_DIR"] = str(ui_dir())
    os.environ["NEXUS_PORT"] = str(int(port))
    os.environ["NEXUS_CHATGPT_REDIRECT_URI"] = loopback_redirect(port)
    os.environ.setdefault("NEXUS_SECURE_COOKIES", "0")
    key_path = data / "master.key"
    if not os.environ.get("NEXUS_MASTER_KEY", "").strip():
        if key_path.is_file():
            os.environ["NEXUS_MASTER_KEY"] = key_path.read_text(encoding="utf-8").strip()
        else:
            from cryptography.fernet import Fernet
            key = Fernet.generate_key().decode()
            key_path.write_text(key + "\n", encoding="utf-8")
            try:
                os.chmod(key_path, 0o600)
            except OSError:
                pass
            os.environ["NEXUS_MASTER_KEY"] = key
    config_path = data / "config.json"
    if not config_path.is_file():
        config_path.write_text('{"port": %d}\n' % int(port), encoding="utf-8")
    return data


def install_sqlite():
    root = str(sidecar_root())
    if root not in sys.path:
        sys.path.insert(0, root)
    core = bundle_root() / "core"
    if core.is_dir() and str(core) not in sys.path:
        sys.path.insert(0, str(core))
    elif not frozen():
        repo_core = Path(__file__).resolve().parents[2] / "core"
        if str(repo_core) not in sys.path:
            sys.path.insert(0, str(repo_core))
    import db
    import sqlite_db
    db.db = sqlite_db.connect
    return sqlite_db


def parent_alive(pid):
    if pid <= 0:
        return True
    if sys.platform == "win32":
        return _windows_parent_alive(pid)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def _windows_parent_alive(pid):
    import ctypes
    from ctypes import wintypes

    process_query_limited_information = 0x1000
    still_active = 259
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
    kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    kernel32.CloseHandle.restype = wintypes.BOOL

    handle = kernel32.OpenProcess(process_query_limited_information, False, int(pid))
    if not handle:
        return False
    try:
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return True
        return code.value == still_active
    finally:
        kernel32.CloseHandle(handle)


def watch_parent(pid, stop):
    while not stop.wait(0.5):
        if not parent_alive(pid):
            os.kill(os.getpid(), signal.SIGTERM)
            return


def build_app(sqlite_db):
    sqlite_db.apply_schema()
    import app as core_app
    core_app.apply_migrations = sqlite_db.apply_schema
    from fastapi.staticfiles import StaticFiles
    from starlette.responses import FileResponse

    ui = Path(os.environ["NEXUS_UI_DIR"])

    @core_app.app.middleware("http")
    async def desktop_headers(request, call_next):
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault(
            "Content-Security-Policy",
            "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        )
        return response

    @core_app.app.get("/")
    def desktop_index():
        return FileResponse(ui / "index.html")

    core_app.app.mount("/", StaticFiles(directory=str(ui), html=True), name="ui")
    return core_app.app


def main(argv=None):
    parser = argparse.ArgumentParser(description="NEXUS desktop server")
    parser.add_argument("--host", default=HOST)
    parser.add_argument("--port", type=int, default=int(os.environ.get("NEXUS_PORT") or DEFAULT_PORT))
    parser.add_argument("--parent-pid", type=int, default=int(os.environ.get("NEXUS_PARENT_PID") or 0))
    args = parser.parse_args(argv)
    if args.host not in ("127.0.0.1", "localhost"):
        raise SystemExit("NEXUS desktop binds 127.0.0.1 only.")
    prepare_environment(args.port)
    sqlite_db = install_sqlite()
    application = build_app(sqlite_db)

    import uvicorn
    config = uvicorn.Config(
        application, host="127.0.0.1", port=args.port, log_level="warning", access_log=False,
    )
    server = uvicorn.Server(config)

    def stop(*_args):
        server.should_exit = True

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    stopper = threading.Event()
    if args.parent_pid:
        threading.Thread(target=watch_parent, args=(args.parent_pid, stopper), daemon=True).start()
    try:
        server.run()
    finally:
        stopper.set()
        time.sleep(0)


if __name__ == "__main__":
    from multiprocessing import freeze_support
    freeze_support()
    main()
