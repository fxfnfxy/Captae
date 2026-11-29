#!/usr/bin/env python3
# Captae NAS HTTP API — 只用 Python 标准库，零第三方依赖。
#
# 为什么要这一层：Captae 的 CLI 是一次性命令、MCP 是 stdio，NAS 上不方便直接用。
# 这里把它包成 REST：投任务、看进度、查库、探链接。
#
# 环境变量：
#   API_TOKEN           设了就要求 X-API-Token 头（或用 ?token=），不设就完全不鉴权
#   API_PORT            监听端口，默认 8787
#   CAPTAE_OUT          视频落地目录，默认 /downloads
#   CAPTAE_MAX_CONCURRENT  同时下载数，默认 2
#   CAPTAE_TIMEOUT      单次下载超时秒数，默认 7200
#
# 端点：
#   GET  /health                     容器/引擎健康
#   GET  /api/status                 captae status 的原文
#   POST /api/probe      {"url":...} captae probe --json
#   POST /api/download   {"url":..., "audio":true, "format":"mp4", "resolution":"1080p",
#                         "preset":"名字", "items":"1,3|all", "record_live":false,
#                         "max_minutes":N}
#   GET  /api/jobs       任务列表（最多 200 条）
#   GET  /api/jobs/<id>  单任务（含输出尾巴）
#   POST /api/jobs/<id>/cancel  尽力停止（SIGTERM → SIGKILL）
#   GET  /api/library?q=关键词        captae query
#
# 示例：
#   curl -H 'X-API-Token: xxx' -X POST http://nas:8787/api/download \
#        -d '{"url":"https://www.bilibili.com/video/BVxxxx","resolution":"1080p"}'

from __future__ import annotations

import json
import os
import queue
import re
import signal
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

API_PORT = int(os.environ.get("API_PORT", "8787"))
API_TOKEN = os.environ.get("API_TOKEN", "").strip()
CAPTAE_OUT = os.environ.get("CAPTAE_OUT", "/downloads")
MAX_CONCURRENT = max(1, int(os.environ.get("CAPTAE_MAX_CONCURRENT", "2")))
DOWNLOAD_TIMEOUT = int(os.environ.get("CAPTAE_TIMEOUT", "7200"))
CAPTAE_BIN = os.environ.get("CAPTAE_BIN", "captae")

JOBS: dict[str, dict] = {}
JOBS_ORDER: list[str] = []
JOBS_LOCK = threading.Lock()
SLOTS = threading.Semaphore(MAX_CONCURRENT)
MAX_JOBS_KEPT = 200


# ---------------------------------------------------------------- captae 调用

def run_captae(args: list[str], timeout: int = 120) -> tuple[int, str]:
    """跑一条 captae 命令，返回 (退出码, 合并输出)。"""
    try:
        p = subprocess.run(
            [CAPTAE_BIN, *args],
            capture_output=True, text=True, timeout=timeout,
            env={**os.environ, "CAPTAE_HOME": os.environ.get("CAPTAE_HOME", "/data")},
        )
        out = (p.stdout or "") + (p.stderr or "")
        return p.returncode, out.strip()
    except subprocess.TimeoutExpired:
        return 124, f"timeout after {timeout}s"
    except FileNotFoundError:
        return 127, f"captae 不在 PATH 里：{CAPTAE_BIN}"
    except Exception as exc:  # noqa: BLE001 - 给调用方一个可读原因
        return 1, f"{type(exc).__name__}: {exc}"


def parse_json_output(text: str):
    """captae --json 有时候前面带日志行，从第一个 '{' 或 '[' 开始截。"""
    for i, ch in enumerate(text):
        if ch in "{[":
            try:
                return json.loads(text[i:])
            except json.JSONDecodeError:
                continue
    return None


# ---------------------------------------------------------------- 任务执行

def _trim_job_output(job: dict) -> None:
    tail = job.get("output", "")
    if len(tail) > 20000:
        job["output"] = tail[-20000:]


def _register(job: dict) -> None:
    with JOBS_LOCK:
        JOBS[job["id"]] = job
        JOBS_ORDER.append(job["id"])
        while len(JOBS_ORDER) > MAX_JOBS_KEPT:
            old = JOBS_ORDER.pop(0)
            JOBS.pop(old, None)


def _worker(job_id: str, payload: dict) -> None:
    job = JOBS[job_id]
    with SLOTS:
        job["status"] = "running"
        job["started_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        args = ["download", payload["url"], "--json", "--out", CAPTAE_OUT]
        if payload.get("audio"):
            args.append("--audio")
        for key, flag in (("format", "--format"), ("resolution", "--resolution"), ("preset", "--preset")):
            val = payload.get(key)
            if val:
                args += [flag, str(val)]
        if payload.get("items"):
            args += ["--items", str(payload["items"])]
        if payload.get("record_live"):
            args += ["--record-live"]
            if payload.get("max_minutes"):
                args += ["--max-minutes", str(int(payload["max_minutes"]))]
        if payload.get("sample_mb"):
            args += ["--sample", str(int(payload["sample_mb"]))]

        job["command"] = " ".join(args)
        try:
            proc = subprocess.Popen(
                [CAPTAE_BIN, *args],
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                env={**os.environ, "CAPTAE_HOME": os.environ.get("CAPTAE_HOME", "/data")},
                start_new_session=True,
            )
            job["pid"] = proc.pid
            started = time.time()
            assert proc.stdout is not None
            for line in proc.stdout:
                job["output"] = (job.get("output", "") + line)[-20000:]
                if time.time() - started > DOWNLOAD_TIMEOUT:
                    proc.kill()
                    job["error"] = f"超过 {DOWNLOAD_TIMEOUT}s 未完成，已终止（可用 CAPTAE_TIMEOUT 调大）"
                    break
            code = proc.wait()
            job["exit_code"] = code
            job["status"] = "done" if code == 0 else "failed"
            parsed = parse_json_output(job.get("output", ""))
            if parsed is not None:
                job["result"] = parsed
            if code != 0:
                job.setdefault("error", f"captae 退出码 {code}")
        except Exception as exc:  # noqa: BLE001
            job["status"] = "failed"
            job["error"] = f"{type(exc).__name__}: {exc}"
        finally:
            job["finished_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
            _trim_job_output(job)


def _cancel(job: dict) -> bool:
    pid = job.get("pid")
    if not pid or job.get("status") not in ("queued", "running"):
        return False
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(os.getpgid(pid), sig)
        except Exception:  # noqa: BLE001
            try:
                os.kill(pid, sig)
            except Exception:  # noqa: BLE001
                return False
        for _ in range(20):
            if job.get("status") in ("done", "failed", "cancelled"):
                return True
            time.sleep(0.1)
    return True


# ---------------------------------------------------------------- HTTP

class Handler(BaseHTTPRequestHandler):
    server_version = "captae-nas/0.2.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args) -> None:  # 安静一点，写 stdout 让 docker logs 能看到
        sys.stdout.write("%s - %s\n" % (self.address_string(), fmt % args))
        sys.stdout.flush()

    # --- 工具
    def _auth_ok(self, query: dict) -> bool:
        if not API_TOKEN:
            return True
        token = self.headers.get("X-API-Token") or (query.get("token", [""])[0])
        return token == API_TOKEN

    def _send(self, code: int, payload) -> None:
        body = json.dumps(payload, ensure_ascii=False, indent=2).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except json.JSONDecodeError:
            return {}

    # --- 路由
    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        if not self._auth_ok(query):
            return self._send(401, {"error": "unauthorized"})
        path = parsed.path.rstrip("/") or "/"

        if path == "/health":
            code, out = run_captae(["status"], timeout=30)
            return self._send(200, {
                "ok": True,
                "container": True,
                "captae_cli": code == 0,
                "captae_status": out.splitlines()[:6],
                "out_dir": CAPTAE_OUT,
                "max_concurrent": MAX_CONCURRENT,
                "auth": bool(API_TOKEN),
            })
        if path == "/api/status":
            code, out = run_captae(["status", "--json"], timeout=60)
            if code == 0:
                return self._send(200, parse_json_output(out) or {"raw": out})
            return self._send(500, {"error": out})
        if path == "/api/jobs":
            with JOBS_LOCK:
                jobs = [JOBS[i] for i in reversed(JOBS_ORDER) if i in JOBS]
            return self._send(200, {"jobs": jobs[:50], "total": len(jobs)})
        m = re.fullmatch(r"/api/jobs/([0-9a-f]{8,})", path)
        if m:
            job = JOBS.get(m.group(1))
            if not job:
                return self._send(404, {"error": "no such job"})
            return self._send(200, job)
        if path == "/api/library":
            q = query.get("q", [""])[0]
            code, out = run_captae(["query", q] if q else ["query"], timeout=120)
            return self._send(200 if code == 0 else 500, {"ok": code == 0, "output": out})
        return self._send(404, {"error": "not found", "hint": "见 deploy/nas/README.zh-CN.md"})

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        if not self._auth_ok(query):
            return self._send(401, {"error": "unauthorized"})
        path = parsed.path.rstrip("/") or "/"
        body = self._body()

        if path == "/api/probe":
            url = (body.get("url") or "").strip()
            if not url:
                return self._send(400, {"error": "缺 url"})
            code, out = run_captae(["probe", url, "--json"], timeout=180)
            return self._send(200 if code == 0 else 502, {
                "ok": code == 0,
                "probe": parse_json_output(out),
                "output": None if code == 0 else out,
            })

        if path == "/api/download":
            url = (body.get("url") or "").strip()
            if not url:
                return self._send(400, {"error": "缺 url"})
            job = {
                "id": uuid.uuid4().hex[:12],
                "url": url,
                "status": "queued",
                "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                "options": {k: v for k, v in body.items() if k != "url"},
                "output": "",
            }
            _register(job)
            threading.Thread(target=_worker, args=(job["id"], body), daemon=True).start()
            return self._send(202, {"job": job["id"], "status": "queued", "poll": f"/api/jobs/{job['id']}"})

        m = re.fullmatch(r"/api/jobs/([0-9a-f]{8,})/cancel", path)
        if m:
            job = JOBS.get(m.group(1))
            if not job:
                return self._send(404, {"error": "no such job"})
            ok = _cancel(job)
            if ok:
                job["status"] = "cancelled"
            return self._send(200, {"cancelled": ok, "job": job["id"]})

        return self._send(404, {"error": "not found"})


def main() -> None:
    print(f"[captae-api] listening on 0.0.0.0:{API_PORT} "
          f"(auth={'on' if API_TOKEN else 'off'}, max_concurrent={MAX_CONCURRENT}, out={CAPTAE_OUT})",
          flush=True)
    if not API_TOKEN:
        print("[captae-api] 警告：没有设置 API_TOKEN，局域网内任何人都能投下载任务。"
              "建议在 .env 里设一个随机串。", flush=True)
    ThreadingHTTPServer(("0.0.0.0", API_PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
