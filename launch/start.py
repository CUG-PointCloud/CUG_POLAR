#!/usr/bin/env python3
"""Serve the bundled Lichtblick web build on this computer only."""
import argparse
import mimetypes
import os
import re
import stat
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

HOST = "127.0.0.1"
PORT = 8765
URL = "http://{}:{}/".format(HOST, PORT)
WEB = Path(__file__).resolve().parent / "web"
MIMES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".svg": "image/svg+xml",
    ".webmanifest": "application/manifest+json",
    ".mcap": "application/octet-stream",
}


def plain_file(path):
    """No directory listing, parent paths, links, Windows junctions or drives."""
    parsed = urlsplit(path)
    if parsed.scheme or parsed.netloc or not parsed.path.startswith("/"):
        raise ValueError("Local paths only")
    name = unquote(parsed.path[1:], errors="strict") or "index.html"
    target = WEB.parent
    for part in ["web"] + name.split("/"):
        if (not part or part in (".", "..") or part.endswith((" ", "."))
                or any(c in part for c in ("\\", ":", "\0", "/"))):
            raise ValueError("Bad file name")
        target = target / part
        info = target.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("Linked paths disabled")
    target = target.resolve(strict=True)
    target.relative_to(WEB)
    if not target.is_file():
        raise ValueError("No directory index")
    return target


def byte_range(value, size):
    """Support the single byte ranges used by indexed local MCAP readers."""
    match = re.fullmatch(r"bytes=(\d*)-(\d*)", value)
    if not match or not any(match.groups()):
        raise ValueError("Invalid range")
    start, end = match.groups()
    first = int(start) if start else max(0, size - int(end))
    last = min(int(end), size - 1) if end and start else size - 1
    if first > last:
        raise ValueError("Empty range")
    return first, last


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 20

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        # No request log. URLs can include the user's local topic names.
        pass

    def do_GET(self):
        self.serve_asset(send_body=True)

    def do_HEAD(self):
        self.serve_asset(send_body=False)

    def serve_asset(self, send_body):
        allowed = {HOST + ":" + str(PORT), "localhost:" + str(PORT)}
        if self.headers.get("Host", "").lower() not in allowed:
            self.send_error(403)
            return
        try:
            path = plain_file(self.path)
            file = path.open("rb")
        except (OSError, RuntimeError, ValueError):
            self.send_error(404)
            return
        with file:
            size = os.fstat(file.fileno()).st_size
            first, last = 0, size - 1
            requested = self.headers.get("Range")
            if requested:
                try:
                    first, last = byte_range(requested, size)
                except ValueError:
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */{}".format(size))
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
            self.send_response(206 if requested else 200)
            if requested:
                self.send_header("Content-Range", "bytes {}-{}/{}".format(first, last, size))
            mime = MIMES.get(path.suffix.lower()) or mimetypes.guess_type(str(path))[0]
            self.send_header("Content-Type", mime or "application/octet-stream")
            self.send_header("Accept-Ranges", "bytes")
            remaining = last - first + 1
            self.send_header("Content-Length", str(remaining))
            self.end_headers()
            if send_body:
                file.seek(first)
                try:
                    while remaining > 0:
                        chunk = file.read(min(remaining, 256 * 1024))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
                except ConnectionError:
                    pass  # Browser cancelled a pending load.


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--no-browser", action="store_true", help="Print the URL without opening a tab.")
    args = parser.parse_args()
    try:
        plain_file("/")
    except (OSError, RuntimeError, ValueError):
        print("未找到 web/index.html。请解压完整的 Lichtblick 离线包后再启动。", file=sys.stderr)
        return 1
    try:
        server = ThreadingHTTPServer((HOST, PORT), Handler)
    except OSError as error:
        print("无法启动本地服务。请检查 8765 端口是否已被占用。", error, file=sys.stderr)
        return 1
    with server:
        print("Go2-W | Lichtblick    " + URL, flush=True)
        print("保持这个窗口开启。若浏览器未自动打开，请访问上方地址。按 Ctrl+C 结束服务。", flush=True)
        if not args.no_browser:
            threading.Thread(target=webbrowser.open_new_tab, args=(URL,), daemon=True).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
