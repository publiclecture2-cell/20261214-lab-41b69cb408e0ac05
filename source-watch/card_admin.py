"""Local persistence for the shared card-news administrator."""
import base64
import binascii
import hashlib
import hmac
import json
import re
import sqlite3
import struct
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urlsplit

WORKSPACE = Path(__file__).resolve().parents[1]
ASSETS = WORKSPACE / "newsroom-public" / "admin"
STORAGE = WORKSPACE / ".card-admin"
TYPES = {"index.html": "text/html", "editor.css": "text/css",
         "editor.js": "text/javascript", "original.json": "application/json"}
MEDIA = re.compile(r"(?:seed-[1-4]\.png|(?:photo|export)-[a-f0-9]{64}\.(?:png|jpg|webp))")
MIME = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}


def login(handler):
    try:
        password = (WORKSPACE / "newsroom-editor-access.txt").read_text().splitlines()[1].split(": ", 1)[1]
        scheme, token = handler.headers.get("Authorization", "").split()
        actual = base64.b64decode(token, validate=True)
        if scheme.lower() == "basic" and hmac.compare_digest(actual, ("editor:" + password).encode()):
            return True
    except (OSError, ValueError, IndexError, binascii.Error):
        pass
    handler.send_response(401)
    handler.send_header("WWW-Authenticate", 'Basic realm="Dongne Ilbo Editor"')
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Content-Length", "0")
    handler.end_headers()
    return False


def bounded_body(handler, limit):
    size = int(handler.headers.get("Content-Length", "0"))
    if not 0 < size <= limit:
        raise ValueError("입력 크기가 올바르지 않습니다.")
    return handler.rfile.read(size)


def media_format(data):
    if len(data) >= 24 and data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if len(data) >= 12 and data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "webp"
    raise ValueError("지원하는 이미지 형식이 아닙니다.")


def handle(handler, method, path):
    if not login(handler):
        return
    try:
        if method != "GET":
            origin = urlsplit(handler.headers.get("Origin", ""))
            fetch_site = handler.headers.get("Sec-Fetch-Site")
            if (fetch_site not in (None, "same-origin") or not origin.netloc
                    or (fetch_site is None and origin.netloc != handler.headers.get("Host"))):
                handler.send_error(403)
                return
        if path == "/admin/api/project":
            STORAGE.mkdir(exist_ok=True, mode=0o700)
            with sqlite3.connect(STORAGE / "cards.sqlite3") as db:
                db.execute("CREATE TABLE IF NOT EXISTS cards (id INTEGER PRIMARY KEY, document TEXT NOT NULL)")
                if method == "GET":
                    row = db.execute("SELECT document FROM cards WHERE id=1").fetchone()
                    handler.json({"project": json.loads(row[0]) if row else None})
                elif method == "DELETE":
                    db.execute("DELETE FROM cards WHERE id=1")
                    db.commit()
                    handler.json({"deleted": True})
                elif method == "POST":
                    body = bounded_body(handler, 450_000).decode()
                    project = json.loads(body)
                    if not isinstance(project, dict) or not isinstance(project.get("cards"), list) or len(project["cards"]) != 4:
                        raise ValueError("카드 4장이 필요합니다.")
                    db.execute("INSERT OR REPLACE INTO cards VALUES (1, ?)", (body,))
                    db.commit()
                    handler.json({"saved": True})
            return
        if method == "POST" and path in ("/admin/api/media", "/admin/api/exports"):
            data = bounded_body(handler, 8_000_000)
            kind = media_format(data)
            exporting = path.endswith("/exports")
            if handler.headers.get_content_type() != MIME[kind] or (exporting and
                    (kind != "png" or struct.unpack(">II", data[16:24]) != (1080, 1350))):
                raise ValueError("이미지 형식이나 크기를 확인해 주세요.")
            key = ("export-" if exporting else "photo-") + hashlib.sha256(data).hexdigest() + "." + kind
            target = STORAGE / "media"
            target.mkdir(parents=True, exist_ok=True, mode=0o700)
            with NamedTemporaryFile(dir=target, delete=False) as stream:
                stream.write(data)
                pending = Path(stream.name)
            pending.replace(target / key)
            handler.json({"key": key}, status=201)
            return
        if method == "GET" and path.startswith("/admin/api/media/"):
            key = path.removeprefix("/admin/api/media/")
            if MEDIA.fullmatch(key):
                target = (WORKSPACE / "source-watch/cardnews/backgrounds" / key.replace("seed-", "card-")
                          if key.startswith("seed-") else STORAGE / "media" / key)
                if target.is_file():
                    handler.respond(target.read_bytes(), MIME[target.suffix[1:]])
                    return
        if method == "GET":
            asset = "index.html" if path in ("/admin", "/admin/") else path.removeprefix("/admin/")
            if asset in TYPES:
                handler.respond((ASSETS / asset).read_bytes(), TYPES[asset] + "; charset=utf-8")
                return
        handler.send_error(404)
    except (ValueError, TypeError):
        handler.json({"error": "입력값이 올바르지 않습니다."}, status=400)
