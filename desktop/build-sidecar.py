#!/usr/bin/env python3
"""Build the nexus-server sidecar and copy it next to the Tauri shell."""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent
SIDECAR = ROOT / "sidecar"
DIST = SIDECAR / "dist"
BINARIES = ROOT / "src-tauri" / "binaries"


def target_triple():
    printed = subprocess.check_output(["rustc", "-Vv"], text=True)
    for line in printed.splitlines():
        if line.startswith("host:"):
            return line.split(":", 1)[1].strip()
    raise SystemExit("Could not read the Rust host target triple.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--skip-install", action="store_true")
    args = parser.parse_args()
    if not args.skip_install:
        subprocess.check_call(
            [sys.executable, "-m", "pip", "install", "-r", str(REPO / "core" / "requirements.txt"), "pyinstaller"],
        )
    DIST.mkdir(parents=True, exist_ok=True)
    subprocess.check_call(
        [sys.executable, "-m", "PyInstaller", "--noconfirm", "--clean", str(SIDECAR / "nexus-server.spec")],
        cwd=str(SIDECAR),
    )
    built = DIST / ("nexus-server.exe" if os.name == "nt" else "nexus-server")
    if not built.is_file():
        raise SystemExit(f"PyInstaller did not write {built}")
    triple = target_triple()
    BINARIES.mkdir(parents=True, exist_ok=True)
    suffix = ".exe" if os.name == "nt" else ""
    dest = BINARIES / f"nexus-server-{triple}{suffix}"
    shutil.copy2(built, dest)
    dest.chmod(dest.stat().st_mode | 0o111)
    print(dest)


if __name__ == "__main__":
    main()
