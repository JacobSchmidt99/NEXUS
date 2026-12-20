"""Desktop sidecar port selection, redirect URI, and parent watchdog."""
import os
import socket
import subprocess
import sys
import time
import unittest
from pathlib import Path

SIDECAR = Path(__file__).resolve().parents[1] / "desktop" / "sidecar"
if str(SIDECAR) not in sys.path:
    sys.path.insert(0, str(SIDECAR))

from nexus_server import choose_loopback_port, loopback_redirect, parent_alive, port_free


def hold_port(port=0):
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", port))
    sock.listen(1)
    return sock


class DesktopSidecarTests(unittest.TestCase):
    def test_prefers_free_port(self):
        held = hold_port(0)
        preferred = held.getsockname()[1]
        held.close()
        self.assertTrue(port_free(preferred))
        self.assertEqual(choose_loopback_port(preferred), preferred)

    def test_falls_back_when_preferred_port_is_busy(self):
        held = hold_port(0)
        preferred = held.getsockname()[1]
        try:
            self.assertFalse(port_free(preferred))
            chosen = choose_loopback_port(preferred)
            self.assertNotEqual(chosen, preferred)
            self.assertTrue(port_free(chosen))
            self.assertEqual(loopback_redirect(chosen), f"http://127.0.0.1:{chosen}/api/auth/chatgpt/callback")
        finally:
            held.close()

    def test_parent_alive_tracks_real_processes(self):
        self.assertTrue(parent_alive(os.getpid()))
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])
        try:
            self.assertTrue(parent_alive(child.pid))
        finally:
            child.kill()
            child.wait(timeout=5)
        deadline = time.time() + 2
        while time.time() < deadline and parent_alive(child.pid):
            time.sleep(0.05)
        self.assertFalse(parent_alive(child.pid))


if __name__ == "__main__":
    unittest.main()
