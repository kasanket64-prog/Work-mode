"""Build the standalone public static Field Note Analyzer bundle (`dist/`) for Netlify/static hosting."""

from __future__ import annotations

import argparse
import json
import mimetypes
import re
import shutil
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[1]
TEMPLATES = ROOT / "src" / "camera_system" / "templates"

PUBLIC_ASSETS = (
    "workspace.css",
    "workspace.js",
    "analyzer.js",
    "provenance.js",
    "hairline-figure.js",
    "demo-horse.jpg",
    "demo-result.json",
)

FORBIDDEN_LEAK_PATTERNS = (
    re.compile(r"C:\\Users\\", re.IGNORECASE),
    re.compile(r"/Users/[a-zA-Z0-9._-]+/"),
    re.compile(r"outputs[/\\]workspace", re.IGNORECASE),
    re.compile(r"fieldnote\.db", re.IGNORECASE),
    re.compile(r"API_KEY_21ST"),
    re.compile(r"FIELDNOTE_AUTH_TOKEN"),
)

_STRIP_BACKEND_SCRIPTS = (
    '  <script src="/assets/three.min.js" defer></script>\n',
    '  <script src="/assets/gsap.min.js" defer></script>\n',
    '  <script src="/assets/ScrollTrigger.min.js" defer></script>\n',
)


def build_public_site(output_dir: Path) -> dict:
    """Build static site into `output_dir` and validate assets + privacy invariants."""
    output_dir = output_dir.resolve()
    if output_dir.exists():
        shutil.rmtree(output_dir)
    assets_out = output_dir / "assets"
    sample_out = assets_out / "sample"
    sample_out.mkdir(parents=True, exist_ok=True)

    html_src = (TEMPLATES / "workspace.html").read_text(encoding="utf-8")
    html_out = html_src.replace('<html lang="en" ', '<html lang="en" data-runtime="public-static" ', 1)
    for snippet in _STRIP_BACKEND_SCRIPTS:
        html_out = html_out.replace(snippet, "")
    (output_dir / "index.html").write_text(html_out, encoding="utf-8")

    copied: list[str] = ["index.html"]
    for name in PUBLIC_ASSETS:
        src = TEMPLATES / name
        if not src.is_file():
            raise FileNotFoundError(f"Required static asset missing: {src}")
        shutil.copy2(src, assets_out / name)
        copied.append(f"assets/{name}")

    sample_src_dir = TEMPLATES / "sample"
    if not sample_src_dir.is_dir():
        raise FileNotFoundError(f"Sample fixtures directory missing: {sample_src_dir}")
    for child in sorted(sample_src_dir.iterdir()):
        if child.is_file():
            shutil.copy2(child, sample_out / child.name)
            copied.append(f"assets/sample/{child.name}")

    manifest_path = sample_out / "sample-manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    referenced_urls = [
        manifest.get("video_url"),
        manifest.get("evidence_url"),
        manifest.get("invalid_c2pa_fixture_url"),
        *[p.get("reference_image_url") for p in manifest.get("place_candidates", [])],
    ]
    for url in referenced_urls:
        if not url or not str(url).startswith("/assets/"):
            raise ValueError(f"Invalid public asset URL in sample manifest: {url!r}")
        rel = str(url).lstrip("/")
        if not (output_dir / rel).is_file():
            raise FileNotFoundError(f"Referenced sample asset missing from static build: {rel}")

    for asset_match in re.findall(r'(?:src|href)="(/assets/[^"]+)"', html_out):
        rel = asset_match.lstrip("/")
        if not (output_dir / rel).is_file():
            raise FileNotFoundError(f"HTML references missing static asset: {asset_match}")

    # Verify zero leaked secrets, local filesystem paths, or private workspaces in published text files
    for path in output_dir.rglob("*"):
        if not path.is_file():
            continue
        if path.suffix.lower() not in {".html", ".css", ".js", ".json", ".jsonl", ".toml"}:
            continue
        content = path.read_text(encoding="utf-8", errors="replace")
        for pat in FORBIDDEN_LEAK_PATTERNS:
            if pat.search(content):
                raise ValueError(
                    f"Forbidden private/secret pattern {pat.pattern!r} matched in static file {path}"
                )

    return {
        "output_dir": str(output_dir),
        "file_count": len(copied),
        "files": copied,
    }


_STATIC_MIME_OVERRIDES = {
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".jsonl": "text/plain; charset=utf-8",
    ".mp4": "video/mp4",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
}

_NETLIFY_CSP = (
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; "
    "style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; "
    "object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
)


def serve_public_site(output_dir: Path, host: str = "127.0.0.1", port: int = 8791) -> None:
    """Serve the built static site locally with Netlify-equivalent SPA fallback, CSP, and byte ranges."""
    root = output_dir.resolve()
    if not (root / "index.html").is_file():
        raise FileNotFoundError(f"Static bundle not built in {root}; missing index.html")

    class StaticHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format, *args):  # noqa: A002
            return

        def _send_security_headers(self, url_path: str) -> None:
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", _NETLIFY_CSP)
            if url_path.startswith("/assets/"):
                self.send_header("Cache-Control", "no-store")

        def _resolve_target(self, url_path: str) -> Path | None:
            clean = unquote(url_path).lstrip("/")
            if clean:
                candidate = (root / clean).resolve()
                if root in candidate.parents and candidate.is_file():
                    return candidate
                if clean.startswith("assets/"):
                    return None
            return root / "index.html"

        def _serve(self, head_only: bool = False) -> None:
            url_path = urlparse(self.path).path
            target = self._resolve_target(url_path)
            if target is None:
                body = b"Not Found"
                self.send_response(404)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self._send_security_headers(url_path)
                self.end_headers()
                if not head_only:
                    self.wfile.write(body)
                return

            ctype = _STATIC_MIME_OVERRIDES.get(target.suffix.lower())
            if not ctype:
                guessed, _ = mimetypes.guess_type(target.name)
                ctype = guessed or "application/octet-stream"
            size = target.stat().st_size
            range_hdr = self.headers.get("Range")
            if range_hdr and range_hdr.startswith("bytes="):
                spec = range_hdr[6:].split(",", 1)[0].strip()
                m = re.fullmatch(r"(\d*)-(\d*)", spec)
                if m and (m[1] or m[2]):
                    start = int(m[1]) if m[1] else max(0, size - int(m[2]))
                    end = int(m[2]) if m[2] and m[1] else size - 1
                    end = min(end, size - 1)
                    if start >= size or end < start:
                        self.send_response(416)
                        self.send_header("Content-Range", f"bytes */{size}")
                        self.send_header("Content-Length", "0")
                        self._send_security_headers(url_path)
                        self.end_headers()
                        return
                    chunk_len = end - start + 1
                    self.send_response(206)
                    self.send_header("Content-Type", ctype)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
                    self.send_header("Content-Length", str(chunk_len))
                    self._send_security_headers(url_path)
                    self.end_headers()
                    if not head_only:
                        with target.open("rb") as fh:
                            fh.seek(start)
                            self.wfile.write(fh.read(chunk_len))
                    return

            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(size))
            self._send_security_headers(url_path)
            self.end_headers()
            if not head_only:
                with target.open("rb") as fh:
                    shutil.copyfileobj(fh, self.wfile)

        def do_HEAD(self) -> None:  # noqa: N802
            self._serve(head_only=True)

        def do_GET(self) -> None:  # noqa: N802
            self._serve(head_only=False)

    ThreadingHTTPServer.allow_reuse_address = True
    with ThreadingHTTPServer((host, port), StaticHandler) as httpd:
        print(f"Serving public static site from {root} at http://{host}:{httpd.server_port}", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("dist"))
    parser.add_argument("--serve", action="store_true", help="Serve the built static site locally")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8791)
    args = parser.parse_args(argv)
    try:
        report = build_public_site(args.output)
        print(f"Built static site in {report['output_dir']} ({report['file_count']} files, 0 leaks)")
        if args.serve:
            serve_public_site(args.output, host=args.host, port=args.port)
        return 0
    except Exception as exc:
        print(f"build_public_site failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
