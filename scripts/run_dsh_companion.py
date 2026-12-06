"""Launch both the Python Stardew domain/MCP service and DeepSeek Harness (`dsh web`)."""

from __future__ import annotations

import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
PATCH_PATH = ROOT / "dsh" / "stardew.cordis.patch.yml"
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from stardew_partner.config import load_config


def wait_for_health(url: str, timeout_s: float = 20.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as resp:
                if resp.status == 200:
                    return True
        except (urllib.error.URLError, TimeoutError, OSError):
            time.sleep(0.25)
    return False


def main() -> int:
    cfg = load_config()
    port = os.getenv("STARDEW_COMPANION_PORT", str(cfg.server.port))
    base_url = f"http://127.0.0.1:{port}"
    env = os.environ.copy()
    env.setdefault("STARDEW_COMPANION_PORT", port)
    env.setdefault("STARDEW_MCP_URL", f"{base_url}/mcp")
    env.setdefault("STARDEW_BRIDGE_URL", base_url)
    if cfg.main.api_key and not env.get("DEEPSEEK_API_KEY"):
        env["DEEPSEEK_API_KEY"] = cfg.main.api_key

    py_proc = subprocess.Popen(
        [sys.executable, "-m", "stardew_partner.companion_service"],
        cwd=str(ROOT),
        env=env,
    )
    if not wait_for_health(f"{base_url}/health"):
        print("StardewPartner Python 服务启动超时，请检查日志。", file=sys.stderr)
        py_proc.terminate()
        return 1

    dsh_bin = shutil.which("dsh")
    if dsh_bin:
        dsh_cmd = [dsh_bin, "web", "--patch", str(PATCH_PATH), *sys.argv[1:]]
    else:
        npx_bin = shutil.which("npx")
        if not npx_bin:
            print("未找到 `dsh` 或 `npx`，请先安装 Node.js 22+。", file=sys.stderr)
            py_proc.terminate()
            return 1
        dsh_cmd = [npx_bin, "-y", "@deepseek-ai/dsh", "web", "--patch", str(PATCH_PATH), *sys.argv[1:]]

    dsh_proc = subprocess.Popen(dsh_cmd, cwd=str(ROOT), env=env)

    def stop(*_args):
        for proc in (dsh_proc, py_proc):
            if proc.poll() is None:
                proc.terminate()

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)

    try:
        while dsh_proc.poll() is None and py_proc.poll() is None:
            time.sleep(0.5)
    finally:
        stop()
        for proc in (dsh_proc, py_proc):
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
    return dsh_proc.returncode or py_proc.returncode or 0


if __name__ == "__main__":
    raise SystemExit(main())
