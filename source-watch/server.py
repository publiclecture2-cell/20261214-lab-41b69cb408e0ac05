import argparse
import fcntl
import json
import logging
import os
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from time import sleep
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from sources import GROUPS, collect
from article_worker import read_drafts, run as run_article_worker
import planning
import cardnews_store
import card_admin

ROOT = Path(__file__).resolve().parent
KST = ZoneInfo("Asia/Seoul")
LOG = logging.getLogger("source-watch")


def now():
    return datetime.now(KST)


def next_check(current):
    candidate = current.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)
    if candidate.hour < 9:
        return candidate.replace(hour=9)
    if candidate.hour > 21:
        return (candidate + timedelta(days=1)).replace(hour=9)
    return candidate


def load_state(root):
    path = root / "state.json"
    if not path.exists():
        return {"sources": {}}
    return json.loads(path.read_text(encoding="utf-8"))


def journal(root):
    path = root / "new-items.jsonl"
    if not path.exists():
        return []
    with path.open(encoding="utf-8") as stream:
        return [json.loads(line) for line in stream if line.strip()]


def update(root, results, checked_at):
    """Keep successful snapshots and use the append-only journal to deduplicate retries."""
    state = load_state(root)
    recorded = {(item["source"], item["url"]) for item in journal(root)}
    additions = []
    for group, name, url, (rows, checked, error) in results:
        entry = state["sources"].setdefault(name, {})
        entry.update(group=group, url=url, checkedAt=checked_at, centralCheckedAt=checked,
                     error=error, newCount=0)
        if error:
            continue
        previous = set(entry.get("seen", []))
        if "lastSuccessAt" in entry:
            for row in reversed(rows):
                key = name, row["url"]
                if row["url"] not in previous and key not in recorded:
                    additions.append(dict(row, source=name, group=group, detectedAt=checked_at))
                    recorded.add(key)
                    entry["newCount"] += 1
        entry.update(lastSuccessAt=checked_at, items=rows, seen=sorted(previous | {r["url"] for r in rows}))

    with (root / "new-items.jsonl").open("a", encoding="utf-8") as stream:
        for item in additions:
            stream.write(json.dumps(item, ensure_ascii=False) + "\n")
        stream.flush()
        os.fsync(stream.fileno())
    state["checkedAt"] = checked_at
    pending = root / "state.tmp"
    pending.write_text(json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    pending.replace(root / "state.json")
    return state


def run_check():
    with (ROOT / ".watch.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        jobs = [(group, name, url, reader) for group, sources in GROUPS.items()
                for name, url, reader in sources]
        with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
            checks = pool.map(collect, (job[3] for job in jobs))
            results = [(group, name, url, result)
                       for (group, name, url, _), result in zip(jobs, checks)]
        state = update(ROOT, results, now().isoformat(timespec="seconds"))
    for name, entry in state["sources"].items():
        LOG.info("%s | %s", name, entry["error"] or
                 f'목록 {len(entry["items"])}건 · 새 글 {entry["newCount"]}건')


def scheduler(due):
    while True:
        remaining = (due - now()).total_seconds()
        if remaining > 0:
            sleep(min(remaining, 60))
            continue
        if now() - due < timedelta(hours=1):
            try:
                run_check()
            except Exception:
                LOG.exception("정기 확인 실패")
        due = next_check(now())


class Handler(BaseHTTPRequestHandler):
    def respond(self, body, content_type, status=200):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def json(self, value, status=200):
        self.respond(json.dumps(value, ensure_ascii=False).encode(), "application/json; charset=utf-8", status)

    def do_POST(self):
        path = urlsplit(self.path).path
        if path == "/admin" or path.startswith("/admin/"):
            card_admin.handle(self, "POST", path)
            return
        if path not in ("/api/planning", "/cardnews/edits.json"):
            self.send_error(404)
            return
        if (self.headers.get_content_type() != "application/json"
                or self.headers.get("Sec-Fetch-Site") == "cross-site"):
            self.send_error(415)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            limit = 160000 if path == "/cardnews/edits.json" else 1024
            if not 0 < length <= limit:
                raise ValueError("요청 길이가 올바르지 않습니다.")
            value = json.loads(self.rfile.read(length))
            if path == "/cardnews/edits.json":
                cardnews_store.save(value)
                self.json({"saved": True})
            else:
                self.json(planning.enqueue(value["id"]), status=202)
        except (ValueError, TypeError, KeyError) as error:
            self.json({"error": str(error)}, status=400)

    def do_DELETE(self):
        path = urlsplit(self.path).path
        if path == "/admin/api/project":
            card_admin.handle(self, "DELETE", path)
        else:
            self.send_error(404)

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/admin" or path.startswith("/admin/"):
            card_admin.handle(self, "GET", path)
            return
        if path == "/cardnews":
            self.send_response(308)
            self.send_header("Location", "/cardnews/")
            self.end_headers()
            return
        elif path.startswith("/cardnews/"):
            filename = path.removeprefix("/cardnews/") or "index.html"
            content_type = cardnews_store.FORMATS.get(filename)
            if not content_type or not (cardnews_store.ROOT / filename).is_file():
                self.send_error(404)
                return
            body = (cardnews_store.ROOT / filename).read_bytes()
        elif path == "/":
            body = (ROOT / "index.html").read_bytes()
            content_type = "text/html; charset=utf-8"
        elif path == "/api/status":
            with (ROOT / ".watch.lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_SH)
                state = load_state(ROOT)
                recent = [item for item in journal(ROOT) if not item.get("practice")][-50:]
            for entry in state["sources"].values():
                entry.pop("seen", None)
            payload = dict(state, groups=list(GROUPS), nextCheck=next_check(now()).isoformat(),
                           newItems=list(reversed(recent)))
            body = json.dumps(payload, ensure_ascii=False).encode()
            content_type = "application/json; charset=utf-8"
        elif path == "/api/drafts":
            body = json.dumps(read_drafts(), ensure_ascii=False).encode()
            content_type = "application/json; charset=utf-8"
        elif path == "/api/planning":
            self.json(planning.list_packages())
            return
        elif path.startswith("/planning-media/"):
            parts = path.split("/")
            if (len(parts) != 4 or not planning.IDENTIFIER.fullmatch(parts[2])
                    or parts[3] != "comparison.svg"):
                self.send_error(404)
                return
            try:
                body = (planning.PACKAGES / parts[2] / parts[3]).read_bytes()
            except FileNotFoundError:
                self.send_error(404)
                return
            content_type = "image/svg+xml; charset=utf-8"
        elif path in {"/fonts/PyeojinGothic-Regular.woff2", "/fonts/PyeojinGothic-Bold.woff2"}:
            body = (ROOT / path.lstrip("/")).read_bytes()
            content_type = "font/woff2"
        elif path == "/newsroom-cover.webp":
            asset = ROOT / "newsroom-cover.webp"
            if not asset.is_file():
                self.send_error(404)
                return
            body = asset.read_bytes()
            content_type = "image/webp"
        elif path == "/planning.js":
            body = (ROOT / "planning.js").read_bytes()
            content_type = "text/javascript; charset=utf-8"
        else:
            self.send_error(404)
            return
        self.respond(body, content_type)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true", help="두 목록을 즉시 한 번 확인")
    parser.add_argument("--article-worker", action="store_true")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s",
                        handlers=[logging.FileHandler("/tmp/source-watch.log"), logging.StreamHandler()])
    if args.once:
        run_check()
    else:
        with ThreadingHTTPServer(("0.0.0.0", 8080), Handler) as server:
            Thread(target=scheduler, args=(next_check(now()),), daemon=True).start()
            if args.article_worker:
                Thread(target=run_article_worker, daemon=True).start()
                Thread(target=planning.run, daemon=True).start()
            LOG.info("뉴스룸을 0.0.0.0:8080에서 시작했습니다.")
            server.serve_forever()
