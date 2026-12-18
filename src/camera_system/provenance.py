"""Embedded Content Credentials (C2PA / JUMBF) inspection and live SHA-256 media verification."""

from __future__ import annotations

import hashlib
import hmac
import importlib.util
import json
import struct
from datetime import datetime, timezone
from pathlib import Path

JUMBF_MP4_UUID = bytes.fromhex("d8fec3d61b0e483c92975828877ec481")
C2PA_JUMBF_UUID = b"c2pa\x00\x11\x00\x10\x80\x00\x00\xaa\x00\x38\x9b\x71"
MEDIA_EXTENSIONS = (".mp4", ".avi", ".mov", ".mkv", ".webm", ".jpg", ".jpeg", ".png")

_ABSENT_INTERPRETATION = (
    "Origin unknown. Absence of embedded Content Credentials does not indicate whether this "
    "footage is camera-original or AI-generated."
)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def sha256_file(path: Path) -> str:
    """Compute lowercase hexadecimal SHA-256 digest of a file incrementally."""
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def verify_media_hash(folder: Path, expected_sha256: str | None, *, fallback_to_result: bool = True) -> dict:
    """Re-hash stored source media on disk independently from the audit chain."""
    checked_at = _now_iso()
    candidates = [folder / f"input{ext}" for ext in MEDIA_EXTENSIONS]
    existing = [p for p in candidates if p.is_file()]
    target: Path | None = existing[0] if len(existing) == 1 else None
    if target is None and fallback_to_result:
        res = folder / "result.jsonl"
        if res.is_file():
            target = res

    if not expected_sha256:
        return {
            "status": "unrecorded",
            "expected_sha256": None,
            "actual_sha256": sha256_file(target) if target is not None else None,
            "checked_file": target.name if target is not None else None,
            "summary": "No ingest SHA-256 digest recorded for this job.",
            "checked_at": checked_at,
        }

    expected_clean = str(expected_sha256).strip().lower()
    if target is None:
        return {
            "status": "missing",
            "expected_sha256": expected_clean,
            "actual_sha256": None,
            "checked_file": None,
            "summary": "Source file is missing from job storage.",
            "checked_at": checked_at,
        }

    actual = sha256_file(target)
    matched = hmac.compare_digest(actual.lower(), expected_clean)
    return {
        "status": "verified" if matched else "mismatch",
        "expected_sha256": expected_clean,
        "actual_sha256": actual,
        "checked_file": target.name,
        "summary": (
            f"SHA-256 digest matches stored file ({target.name})."
            if matched
            else f"SHA-256 mismatch on {target.name}: file bytes differ from ingest digest."
        ),
        "checked_at": checked_at,
    }


def _parse_json_boxes(blob: bytes) -> list[dict]:
    """Scan a JUMBF/ISOBMFF payload for child `jumb`/`json` boxes."""
    parsed: list[dict] = []
    offset = 0
    total = len(blob)
    while offset + 8 <= total:
        size, box_type = struct.unpack_from(">I4s", blob, offset)
        hdr = 8
        if size == 1 and offset + 16 <= total:
            size = struct.unpack_from(">Q", blob, offset + 8)[0]
            hdr = 16
        elif size == 0:
            size = total - offset
        if size < hdr or offset + size > total:
            break
        payload = blob[offset + hdr : offset + size]
        if box_type == b"json":
            try:
                obj = json.loads(payload.decode("utf-8", errors="strict"))
                if isinstance(obj, dict):
                    parsed.append(obj)
            except (UnicodeDecodeError, ValueError):
                pass
        elif box_type in {b"jumb", b"c2pa"}:
            parsed.extend(_parse_json_boxes(payload))
        offset += size
    return parsed


def _inspect_jpeg_jumb(raw: bytes) -> tuple[bool, list[dict], bytes]:
    """Extract JUMBF/C2PA segments from JPEG APP11 (0xFFEB) markers and return payload without them."""
    if not raw.startswith(b"\xff\xd8"):
        return False, [], raw
    has_c2pa = False
    manifests: list[dict] = []
    stripped_chunks = [raw[:2]]
    pos = 2
    n = len(raw)
    while pos + 2 <= n:
        if raw[pos] != 0xFF:
            stripped_chunks.append(raw[pos:])
            break
        marker = raw[pos + 1]
        if marker in {0xD9, 0xDA}:  # EOI or SOS (scan stream continues until EOI)
            stripped_chunks.append(raw[pos:])
            break
        if marker == 0xFF:
            pos += 1
            continue
        if marker == 0x00 or (0xD0 <= marker <= 0xD7):
            stripped_chunks.append(raw[pos : pos + 2])
            pos += 2
            continue
        if pos + 4 > n:
            stripped_chunks.append(raw[pos:])
            break
        seg_len = struct.unpack_from(">H", raw, pos + 2)[0]
        seg_end = pos + 2 + seg_len
        if seg_len < 2 or seg_end > n:
            stripped_chunks.append(raw[pos:])
            break
        seg_body = raw[pos + 4 : seg_end]
        is_c2pa_app11 = False
        if marker == 0xEB and len(seg_body) >= 16 and seg_body[:2] == b"JP":
            jumb = seg_body[8:]
            if C2PA_JUMBF_UUID in jumb or b"c2pa" in jumb[:64]:
                is_c2pa_app11 = True
                has_c2pa = True
                manifests.extend(_parse_json_boxes(jumb))
        if not is_c2pa_app11:
            stripped_chunks.append(raw[pos:seg_end])
        pos = seg_end
    return has_c2pa, manifests, b"".join(stripped_chunks)


def _scan_isobmff_for_c2pa(blob: bytes) -> tuple[bool, list[dict]]:
    """Recursively scan ISO BMFF boxes for JUMBF C2PA UUID boxes."""
    found = False
    manifests: list[dict] = []
    pos = 0
    total = len(blob)
    container_types = {b"moov", b"trak", b"mdia", b"minf", b"udta", b"meta"}
    while pos + 8 <= total:
        size, box_type = struct.unpack_from(">I4s", blob, pos)
        hdr = 8
        if size == 1 and pos + 16 <= total:
            size = struct.unpack_from(">Q", blob, pos + 8)[0]
            hdr = 16
        elif size == 0:
            size = total - pos
        if size < hdr or pos + size > total:
            break
        payload = blob[pos + hdr : pos + size]
        if box_type == b"uuid" and len(payload) >= 16 and payload[:16] == JUMBF_MP4_UUID:
            found = True
            manifests.extend(_parse_json_boxes(payload[16:]))
        elif box_type in container_types:
            inner = payload[4:] if box_type == b"meta" and len(payload) >= 4 else payload
            sub_found, sub_manifests = _scan_isobmff_for_c2pa(inner)
            if sub_found:
                found = True
                manifests.extend(sub_manifests)
        pos += size
    return found, manifests


def _scan_png_for_c2pa(raw: bytes) -> tuple[bool, list[dict]]:
    if not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return False, []
    pos = 8
    total = len(raw)
    found = False
    manifests: list[dict] = []
    while pos + 12 <= total:
        length, ctype = struct.unpack_from(">I4s", raw, pos)
        end = pos + 12 + length
        if end > total:
            break
        if ctype == b"caBX":
            found = True
            manifests.extend(_parse_json_boxes(raw[pos + 8 : pos + 8 + length]))
        pos = end
    return found, manifests


def _try_c2pa_sdk(path: Path) -> dict | None:
    """Use optional c2pa-python SDK if installed; return None when unavailable."""
    if importlib.util.find_spec("c2pa") is None:
        return None
    try:
        import c2pa  # type: ignore[import-not-found]

        with c2pa.Reader(str(path)) as reader:
            raw_json = reader.json()
        data = json.loads(raw_json)
        manifests = data.get("manifests") or {}
        active_id = data.get("active_manifest")
        active = manifests.get(active_id, {}) if active_id else {}
        sig_info = active.get("signature_info") or {}
        val_status = data.get("validation_status") or []
        errors = [
            str(entry.get("explanation") or entry.get("code") or entry)
            for entry in val_status
            if not str(entry.get("code", "")).startswith("claimSignature.validated")
        ]
        claims = [str(a.get("label")) for a in active.get("assertions", []) if isinstance(a, dict)]
        return {
            "status": "validation_failed" if errors else "verified",
            "has_embedded_manifest": bool(active or manifests),
            "signer": sig_info.get("issuer") or sig_info.get("common_name"),
            "claim_generator": active.get("claim_generator"),
            "signed_claims": claims,
            "recorded_edits": [],
            "validation_errors": errors,
            "details_source": "c2pa-python",
        }
    except Exception:
        return None


def inspect_content_credentials(path: Path) -> dict:
    """Inspect embedded Content Credentials (C2PA/JUMBF) without making unsupported authenticity claims."""
    checked_at = _now_iso()
    if not path.is_file():
        return {
            "status": "unavailable",
            "format": "other",
            "has_embedded_manifest": False,
            "summary": "Media file is unavailable for Content Credentials inspection.",
            "origin_interpretation": _ABSENT_INTERPRETATION,
            "signer": None,
            "claim_generator": None,
            "signed_claims": [],
            "recorded_edits": [],
            "validation_errors": [],
            "details_source": "none",
            "checked_at": checked_at,
        }

    ext = path.suffix.lower()
    fmt = (
        "jpeg"
        if ext in {".jpg", ".jpeg"}
        else "png"
        if ext == ".png"
        else "mp4"
        if ext in {".mp4", ".mov"}
        else "other"
    )

    sdk_result = _try_c2pa_sdk(path)
    if sdk_result is not None and sdk_result.get("has_embedded_manifest"):
        status = sdk_result["status"]
        return {
            "status": status,
            "format": fmt,
            "has_embedded_manifest": True,
            "summary": (
                "Embedded Content Credentials verified."
                if status == "verified"
                else "Embedded Content Credentials present, but validation failed."
            ),
            "origin_interpretation": (
                "Signed provenance claims verified against available manifest store."
                if status == "verified"
                else "Do not treat unverified or tampered credentials as authenticated origin."
            ),
            "signer": sdk_result.get("signer"),
            "claim_generator": sdk_result.get("claim_generator"),
            "signed_claims": sdk_result.get("signed_claims", []),
            "recorded_edits": sdk_result.get("recorded_edits", []),
            "validation_errors": sdk_result.get("validation_errors", []),
            "details_source": sdk_result.get("details_source", "c2pa-python"),
            "checked_at": checked_at,
        }

    raw = path.read_bytes()
    has_c2pa = False
    manifests: list[dict] = []
    payload_for_hash = raw

    if fmt == "jpeg":
        has_c2pa, manifests, payload_for_hash = _inspect_jpeg_jumb(raw)
    elif fmt == "mp4":
        has_c2pa, manifests = _scan_isobmff_for_c2pa(raw)
    elif fmt == "png":
        has_c2pa, manifests = _scan_png_for_c2pa(raw)

    if not has_c2pa:
        return {
            "status": "absent",
            "format": fmt,
            "has_embedded_manifest": False,
            "summary": "No embedded Content Credentials found",
            "origin_interpretation": _ABSENT_INTERPRETATION,
            "signer": None,
            "claim_generator": None,
            "signed_claims": [],
            "recorded_edits": [],
            "validation_errors": [],
            "details_source": "binary-jumbf",
            "checked_at": checked_at,
        }

    meta = manifests[0] if manifests else {}
    signer = str(meta.get("signer") or "Unrecognized signer (trust list not verified)")
    claim_gen = str(meta.get("claim_generator") or "") or None
    claims = [str(c) for c in (meta.get("signed_claims") or [])]
    edits = [str(ed) for ed in (meta.get("recorded_edits") or [])]
    errors: list[str] = []

    expected_hash = meta.get("expected_payload_sha256")
    if isinstance(expected_hash, str) and expected_hash.strip():
        actual_full = hashlib.sha256(raw).hexdigest()
        actual_stripped = hashlib.sha256(payload_for_hash).hexdigest()
        clean_expected = expected_hash.strip().lower()
        if clean_expected not in {actual_full, actual_stripped}:
            errors.append(
                f"Embedded payload SHA-256 ({clean_expected[:16]}...) does not match media bytes ({actual_stripped[:16]}...)."
            )

    if meta.get("signature_invalid"):
        errors.append(str(meta["signature_invalid"]))

    if errors:
        return {
            "status": "validation_failed",
            "format": fmt,
            "has_embedded_manifest": True,
            "summary": "Embedded Content Credentials present, but validation failed.",
            "origin_interpretation": (
                "Manifest validation failed; embedded provenance cannot be relied upon without "
                "independent corroboration."
            ),
            "signer": signer,
            "claim_generator": claim_gen,
            "signed_claims": claims,
            "recorded_edits": edits,
            "validation_errors": errors,
            "details_source": "binary-jumbf",
            "checked_at": checked_at,
        }

    return {
        "status": "unverified",
        "format": fmt,
        "has_embedded_manifest": True,
        "summary": "Embedded Content Credentials found (certificate chain unverified locally).",
        "origin_interpretation": (
            "A JUMBF/C2PA container was found, but full cryptographic certificate-authority "
            "validation requires an installed C2PA trust verifier."
        ),
        "signer": signer,
        "claim_generator": claim_gen,
        "signed_claims": claims,
        "recorded_edits": edits,
        "validation_errors": [],
        "details_source": "binary-jumbf",
        "checked_at": checked_at,
    }
