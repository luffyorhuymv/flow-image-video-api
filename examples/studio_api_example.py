"""Vi du goi gFlow Studio API bang thu vien chuan cua Python (khong can requests).

Chay thu:
    python examples/studio_api_example.py health
    python examples/studio_api_example.py workspaces
    python examples/studio_api_example.py t2i <workspaceId> "prompt cua ban"
    python examples/studio_api_example.py wait-run <runId>
    python examples/studio_api_example.py wait-job <jobId>

Mac dinh doc token tu %LOCALAPPDATA%/gflow-studio-ui/ui-token.txt.
Co the override bang env: GFLOW_STUDIO_URL, FLOW_UI_TOKEN.
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE = os.environ.get("GFLOW_STUDIO_URL", "http://127.0.0.1:8789").rstrip("/")


def load_token():
    token = os.environ.get("FLOW_UI_TOKEN")
    if token:
        return token.strip()
    localapp = os.environ.get("LOCALAPPDATA")
    if not localapp:
        return ""
    token_file = Path(localapp) / "gflow-studio-ui" / "ui-token.txt"
    if token_file.exists():
        return token_file.read_text(encoding="utf-8").strip()
    return ""


TOKEN = load_token()
RUN_TERMINAL = {"success", "partial", "failed", "stopped"}
JOB_TERMINAL = {"success", "partial", "failed", "stopped", "timeout", "interrupted", "skipped"}


def api(method, path, body=None):
    """Goi API, tra ve dict JSON. Raise RuntimeError voi message cua server neu loi."""
    req = urllib.request.Request(
        f"{BASE}{path}",
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req) as res:
            return json.loads(res.read())
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", "replace")
        try:
            message = json.loads(detail)["error"]["message"]
        except Exception:
            message = detail or str(err)
        raise RuntimeError(f"HTTP {err.code}: {message}") from err


def wait_run(run_id, timeout=1800, interval=5):
    """Poll run toi trang thai terminal. Tra ve object run cuoi cung."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        run = api("GET", f"/api/runs/{run_id}")["run"]
        status = run["status"]
        print(f"run {run_id[:8]}: {status}", flush=True)
        if status in RUN_TERMINAL:
            return run
        time.sleep(interval)
    raise TimeoutError(f"run {run_id} chua xong sau {timeout}s")


def wait_job(job_id, timeout=1800, interval=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        job = api("GET", f"/api/jobs/{job_id}")["job"]
        status = job["status"]
        print(f"job {job_id[:8]}: {status}", flush=True)
        if status in JOB_TERMINAL:
            return job
        time.sleep(interval)
    raise TimeoutError(f"job {job_id} chua xong sau {timeout}s")


def cmd_health():
    print(json.dumps(api("GET", "/api/health"), indent=2, ensure_ascii=False))


def cmd_workspaces():
    data = api("GET", "/api/workspaces")
    for ws in data["workspaces"]:
        print(f'{ws["id"]}  {ws["name"]}')


def cmd_t2i(workspace_id, prompt):
    """Tao 1 image text-to-image (image quota, khong ton Veo credits) roi cho ket qua."""
    run = api("POST", "/api/runs", {
        "workspaceId": workspace_id,
        "kind": "generation",
        "settings": {"profile": os.environ.get("GFLOW_PROFILE", "luffyorhuy-02")},
        "input": {"mode": "image-t2i", "prompts": [prompt], "model": "nano2"},
    })["run"]
    print(f"run da tao: {run['id']}")
    final = wait_run(run["id"])
    print(f"trang thai cuoi: {final['status']}")
    return final


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        return 1
    cmd = sys.argv[1]
    if cmd == "health":
        cmd_health()
    elif cmd == "workspaces":
        cmd_workspaces()
    elif cmd == "t2i" and len(sys.argv) >= 4:
        cmd_t2i(sys.argv[2], sys.argv[3])
    elif cmd == "wait-run" and len(sys.argv) >= 3:
        print(json.dumps(wait_run(sys.argv[2])["status"]))
    elif cmd == "wait-job" and len(sys.argv) >= 3:
        print(json.dumps(wait_job(sys.argv[2])["status"]))
    else:
        print(__doc__)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
