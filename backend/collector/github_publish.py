#!/usr/bin/env python3
"""Aggregate cached NPU snapshots from cluster nodes and publish signed telemetry to GitHub."""
from concurrent.futures import ThreadPoolExecutor
import email.utils
import hashlib
import hmac
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

DEFAULT_NODES = [
    {"id": 1, "ssh": "node29"},
    {"id": 2, "ssh": "node32"},
    {"id": 3, "local": True},
    {"id": 4, "ssh": "node19"},
    {"id": 5, "ssh": "node30"},
]

MINUTE_MS = 60_000
MAX_AGE_MS = 75_000
HISTORY_RETENTION_MS = 12 * 60 * MINUTE_MS
SAMPLE_PATH = "/var/lib/npu-board-cache/latest.json"
READ_SAMPLE_SCRIPT = "/opt/npu-board/mac-cache/read_sample.py"
TOKEN_HEX_LEN = 64


def now_ms():
    return time.time_ns() // 1_000_000


def fetch_utc_now_ms(opener, token):
    """Align timestamps to GitHub UTC time so drifted cluster clocks stay within Worker freshness bounds."""
    try:
        req = urllib.request.Request(
            "https://api.github.com/rate_limit",
            method="GET",
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "User-Agent": "shared-npu-board-publisher",
            },
        )
        t0 = time.time()
        with opener.open(req, timeout=5) as resp:
            t1 = time.time()
            date_hdr = resp.headers.get("Date")
            if date_hdr:
                remote_s = email.utils.parsedate_to_datetime(date_hdr).timestamp()
                # Date header has 1-second resolution; add half a second + half RTT for midpoint.
                return int((remote_s + 0.5 + (t1 - t0) / 2) * 1000)
    except Exception:
        pass
    return now_ms()


def load_nodes():
    raw = os.environ.get("NPU_CLUSTER_NODES")
    if not raw:
        return DEFAULT_NODES
    parsed = json.loads(raw)
    if not isinstance(parsed, list) or not parsed:
        raise ValueError("NPU_CLUSTER_NODES must be a non-empty JSON list")
    return parsed


def read_local_sample(path=SAMPLE_PATH):
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    age_ms = now_ms() - int(raw["sampledAt"])
    return {"ageMs": age_ms, "sample": raw["sample"]}


def read_remote_sample(host, ssh_config, script_path=READ_SAMPLE_SCRIPT):
    cmd = [
        "/usr/bin/ssh",
        "-T",
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=5",
        "-o", "ClearAllForwardings=yes",
    ]
    if ssh_config:
        cmd.extend(["-F", ssh_config])
    cmd.extend([host, "/usr/bin/python3", script_path])
    result = subprocess.run(
        cmd,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
        timeout=8,
    )
    return json.loads(result.stdout)


def fetch_node(node, ssh_config, current_ms):
    machine_id = int(node["id"])
    try:
        if node.get("local"):
            raw = read_local_sample(node.get("path", SAMPLE_PATH))
        else:
            raw = read_remote_sample(node["ssh"], ssh_config, node.get("script", READ_SAMPLE_SCRIPT))
        age_ms = int(raw["ageMs"])
        sample = raw["sample"]
        if not isinstance(sample, dict) or not isinstance(sample.get("cards"), list):
            raise ValueError("invalid sample payload")
        if age_ms < 0 or age_ms > MAX_AGE_MS:
            raise ValueError(f"stale sample (age={age_ms}ms)")
        sampled_at = current_ms - age_ms
        return machine_id, sampled_at, sample, None
    except Exception as exc:
        return machine_id, None, None, f"{type(exc).__name__}: {exc}"


def summarize_sample(sample):
    cards = sample.get("cards") or []
    utils = [c["utilization"] for c in cards if isinstance(c.get("utilization"), (int, float))]
    mem_cards = [c for c in cards if c.get("hbmUsed") is not None and c.get("hbmTotal")]
    capacity = sum(c["hbmTotal"] for c in mem_cards)
    util = round(sum(utils) / len(utils)) if utils else None
    hbm = round(100 * sum(c["hbmUsed"] for c in mem_cards) / capacity) if capacity else None
    busy = sum(1 for c in cards if (c.get("processes") or 0) > 0) if cards else None
    return util, hbm, busy


def load_history(state_file, cutoff_ms):
    if not state_file or not state_file.exists():
        return {}
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
        cleaned = {}
        for k, rows in data.items():
            if not isinstance(rows, dict):
                continue
            kept = {ts: vals for ts, vals in rows.items() if int(ts) >= cutoff_ms}
            if kept:
                cleaned[str(k)] = kept
        return cleaned
    except Exception:
        return {}


def save_history(state_file, history):
    if not state_file:
        return
    state_file.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=state_file.parent, delete=False) as tmp:
        json.dump(history, tmp, separators=(",", ":"))
        os.fchmod(tmp.fileno(), 0o600)
    os.replace(tmp.name, state_file)


def sign_hex(secret_hex, payload_bytes):
    return hmac.new(bytes.fromhex(secret_hex), payload_bytes, hashlib.sha256).hexdigest()


def build_payload(nodes, ssh_config, state_file, current_ms):
    cutoff_ms = current_ms - HISTORY_RETENTION_MS
    history_store = load_history(state_file, cutoff_ms)
    records = []
    errors = []

    with ThreadPoolExecutor(max_workers=len(nodes)) as pool:
        futures = [pool.submit(fetch_node, node, ssh_config, current_ms) for node in nodes]
        results = [f.result() for f in futures]

    for machine_id, sampled_at, sample, err in sorted(results, key=lambda x: x[0]):
        if err:
            errors.append(f"machine {machine_id}: {err}")
            continue
        token = os.environ.get(f"RELAY_TOKEN_{machine_id}", "").strip()
        if len(token) != TOKEN_HEX_LEN:
            errors.append(f"machine {machine_id}: missing or invalid RELAY_TOKEN_{machine_id}")
            continue
        sample_str = json.dumps(sample, separators=(",", ":"))
        signature = sign_hex(token, f"{sampled_at}\n{sample_str}".encode("utf-8"))
        records.append({
            "machine": machine_id,
            "timestamp": sampled_at,
            "sample": sample_str,
            "signature": signature,
        })
        minute_at = str((sampled_at // MINUTE_MS) * MINUTE_MS)
        util, hbm, busy = summarize_sample(sample)
        history_store.setdefault(str(machine_id), {})[minute_at] = [util, hbm, busy]

    save_history(state_file, history_store)

    signed_history = []
    for node in sorted(nodes, key=lambda x: int(x["id"])):
        machine_id = int(node["id"])
        token = os.environ.get(f"RELAY_TOKEN_{machine_id}", "").strip()
        rows = history_store.get(str(machine_id))
        if len(token) != TOKEN_HEX_LEN or not rows:
            continue
        entries = [[int(ts), vals[0], vals[1], vals[2]] for ts, vals in sorted(rows.items(), key=lambda kv: int(kv[0]))]
        samples_str = json.dumps(entries, separators=(",", ":"))
        sig = sign_hex(token, f"history\n{samples_str}".encode("utf-8"))
        signed_history.append({
            "machine": machine_id,
            "samples": samples_str,
            "signature": sig,
        })

    return {
        "updatedAt": current_ms,
        "records": records,
        "history": signed_history,
    }, errors


def github_request(opener, method, url, token, body=None):
    data = json.dumps(body, separators=(",", ":")).encode("utf-8") if body is not None else None
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "User-Agent": "shared-npu-board-publisher",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    with opener.open(req, timeout=15) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def publish_orphan_branch(opener, repo, branch, file_path, content_str, token):
    base = f"https://api.github.com/repos/{repo}"

    _, tree = github_request(
        opener,
        "POST",
        f"{base}/git/trees",
        token,
        {
            "tree": [{
                "path": file_path,
                "mode": "100644",
                "type": "blob",
                "content": content_str,
            }]
        },
    )
    _, commit = github_request(
        opener,
        "POST",
        f"{base}/git/commits",
        token,
        {
            "message": "telemetry snapshot",
            "tree": tree["sha"],
            "parents": [],
        },
    )
    ref_url = f"{base}/git/refs/heads/{branch}"
    try:
        github_request(opener, "PATCH", ref_url, token, {"sha": commit["sha"], "force": True})
    except urllib.error.HTTPError as exc:
        if exc.code in (404, 422):
            github_request(
                opener,
                "POST",
                f"{base}/git/refs",
                token,
                {"ref": f"refs/heads/{branch}", "sha": commit["sha"]},
            )
        else:
            raise
    return commit["sha"]


def main():
    nodes = load_nodes()
    ssh_config = os.environ.get("NPU_CLUSTER_SSH_CONFIG", "/mnt/share/h00944024/.ssh_cluster/config")
    state_dir = Path(os.environ.get("STATE_DIRECTORY", "/var/lib/npu-board-github"))
    state_file = state_dir / "history.json"
    use_proxy = os.environ.get("GITHUB_USE_PROXY", "0") == "1"
    handlers = [] if use_proxy else [urllib.request.ProxyHandler({})]
    opener = urllib.request.build_opener(*handlers)
    token = os.environ.get("GITHUB_TELEMETRY_TOKEN", "").strip()
    current_ms = fetch_utc_now_ms(opener, token) if token else now_ms()
    payload, errors = build_payload(nodes, ssh_config, state_file, current_ms)
    for err in errors:
        print(err, file=sys.stderr)
    if "--dry-run" in sys.argv[1:]:
        print(json.dumps({
            "updatedAt": payload["updatedAt"],
            "recordMachines": [r["machine"] for r in payload["records"]],
            "historyCounts": {h["machine"]: len(json.loads(h["samples"])) for h in payload["history"]},
            "payloadBytes": len(json.dumps(payload, separators=(",", ":"))),
        }))
        return 0 if payload["records"] else 1
    if not payload["records"]:
        print("No valid node snapshots collected; skipping publish", file=sys.stderr)
        return 1

    repo = os.environ["GITHUB_TELEMETRY_REPO"]
    branch = os.environ.get("GITHUB_TELEMETRY_BRANCH", "telemetry")
    file_path = os.environ.get("GITHUB_TELEMETRY_PATH", "metrics.json")
    if not token:
        print("GITHUB_TELEMETRY_TOKEN is required", file=sys.stderr)
        return 1
    content_str = json.dumps(payload, separators=(",", ":"))
    try:
        sha = publish_orphan_branch(opener, repo, branch, file_path, content_str, token)
        if "--verbose" in sys.argv[1:]:
            print(f"Published {len(payload['records'])} machines to {repo}@{branch} ({sha[:8]})")
        return 0
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:300]
        print(f"GitHub publish rejected (HTTP {exc.code}): {body}", file=sys.stderr)
        return 1
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        print(f"GitHub publish failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
