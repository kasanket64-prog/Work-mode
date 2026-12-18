"""End-to-end regression tests for Field Note Analyzer workflows, integrity, and static build."""

from __future__ import annotations

import hashlib
import io
import json
import shutil
import sys
import tomllib
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Thread
from urllib.request import Request, urlopen

import camera_system.app as app_module
from camera_system.provenance import inspect_content_credentials, verify_media_hash
from camera_system.report import filter_case_audit_entries, search_evidence

ROOT = Path(__file__).resolve().parents[1]
SAMPLE_DIR = ROOT / "src" / "camera_system" / "templates" / "sample"
sys.path.insert(0, str(ROOT / "scripts"))
from build_public_site import build_public_site  # noqa: E402


def _http_json(
    url: str,
    *,
    method: str = "GET",
    payload: dict | None = None,
    origin: str | None = None,
):
    body = None
    headers: dict[str, str] = {}
    if origin:
        headers["Origin"] = origin
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    elif method in {"POST", "PATCH", "DELETE"}:
        headers["Content-Length"] = "0"
    req = Request(url, data=body, method=method, headers=headers)
    with urlopen(req, timeout=10) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def _http_bytes(url: str):
    with urlopen(Request(url, method="GET"), timeout=10) as resp:
        return resp.status, resp.read()


def _seed_job_dir(
    jobs_root: Path,
    store,
    job_id: str,
    *,
    case_id: str | None = None,
    created: datetime | None = None,
    camera_label: str = "Courtyard Cam",
    attach_sample_mp4: bool = False,
    tamper_mp4_after_hash: bool = False,
    frame_rows: list[dict] | None = None,
) -> dict:
    folder = jobs_root / job_id
    folder.mkdir(parents=True, exist_ok=True)
    source_sha = None
    if attach_sample_mp4:
        mp4_path = folder / "input.mp4"
        shutil.copy2(SAMPLE_DIR / "sample-clip.mp4", mp4_path)
        source_sha = hashlib.sha256(mp4_path.read_bytes()).hexdigest()
        if tamper_mp4_after_hash:
            with mp4_path.open("ab") as fh:
                fh.write(b"\x00TAMPERED")
    rows = frame_rows if frame_rows is not None else [
        {
            "type": "session",
            "schema_version": 2,
            "source_kind": "simulated_detections",
            "relation_endpoint_kind": "track_id",
            "camera_label": camera_label,
        },
        {
            "type": "frame",
            "frame_index": 0,
            "timestamp_seconds": 0.5,
            "regions": [
                {"id": "t-1", "track_id": "t-1", "label": "backpack"},
                {"id": "t-2", "track_id": "t-2", "label": "bicycle"},
            ],
            "relations": [
                {"subject_id": "t-1", "predicate": "near", "object_id": "t-2", "confidence": 0.88}
            ],
            "events": [],
        },
    ]
    res_path = folder / "result.jsonl"
    res_path.write_text(
        "\n".join(json.dumps(r, allow_nan=False) for r in rows) + "\n",
        encoding="utf-8",
    )
    if source_sha is None:
        source_sha = hashlib.sha256(res_path.read_bytes()).hexdigest()

    created_iso = (created or datetime.now(timezone.utc)).isoformat()
    item = {
        "id": job_id,
        "status": "completed",
        "mode": "scene",
        "limit": 24,
        "stride": "1",
        "tracker": "iou",
        "detector_profile": "office",
        "half": False,
        "reasoning_profile": "default",
        "vehicle_crops": False,
        "device": "cpu",
        "source_sha256": source_sha,
        "case_id": case_id,
        "camera_label": camera_label,
        "original_filename": "sample-clip.mp4" if attach_sample_mp4 else f"{job_id}.jsonl",
        "recorded_start_iso": None,
        "clock_offset_seconds": 0.0,
        "created": created_iso,
        "bytes": sum(p.stat().st_size for p in folder.rglob("*") if p.is_file()),
    }
    (folder / "job.json").write_text(json.dumps(item), encoding="utf-8")
    store.upsert_job(item)
    return item


# ---------------------------------------------------------------------------
# 1. Case-linked job protection during pruning
# ---------------------------------------------------------------------------


def test_pruning_protects_case_linked_jobs_and_allows_unassigned_cleanup(tmp_path):
    with app_module.make_app(tmp_path, ROOT, 0, retention_days=7, max_disk_mb=100) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            _, created_case = _http_json(
                f"{base}/api/cases",
                method="POST",
                payload={"case_number": "CASE-PROT-01", "title": "Protected Footage"},
                origin=base,
            )
            case_id = created_case["case"]["id"]
            jobs = server.jobs
            old_ts = datetime.now(timezone.utc) - timedelta(days=45)
            protected_id = "a" * 32
            unassigned_id = "b" * 32

            with jobs.lock:
                jobs.items[protected_id] = _seed_job_dir(
                    jobs.root,
                    jobs.store,
                    protected_id,
                    case_id=case_id,
                    created=old_ts,
                    attach_sample_mp4=True,
                )
                jobs.items[unassigned_id] = _seed_job_dir(
                    jobs.root,
                    jobs.store,
                    unassigned_id,
                    case_id=None,
                    created=old_ts,
                    attach_sample_mp4=True,
                )

            status, prune_report = _http_json(
                f"{base}/api/workspace/prune",
                method="POST",
                payload={"retention_days": 7, "max_disk_mb": 0.01},
                origin=base,
            )
            assert status == 200
            assert unassigned_id in prune_report["pruned_ids"]
            assert protected_id not in prune_report["pruned_ids"]
            assert prune_report["protected_case_jobs"] >= 1
            assert (jobs.root / protected_id / "input.mp4").is_file()
            assert not (jobs.root / unassigned_id).exists()
        finally:
            server.shutdown()


# ---------------------------------------------------------------------------
# 2. Independent Content Credentials, Media Hash, and Audit Chain checks
# ---------------------------------------------------------------------------


def test_provenance_c2pa_and_independent_integrity_mismatch(tmp_path):
    sample_creds = inspect_content_credentials(SAMPLE_DIR / "sample-clip.mp4")
    assert sample_creds["status"] == "absent"
    assert sample_creds["has_embedded_manifest"] is False
    assert "Origin unknown" in sample_creds["origin_interpretation"]
    assert "does not indicate" in sample_creds["origin_interpretation"]

    bad_creds = inspect_content_credentials(SAMPLE_DIR / "sample-c2pa-invalid.jpg")
    assert bad_creds["status"] == "validation_failed"
    assert bad_creds["has_embedded_manifest"] is True
    assert bad_creds["signer"]
    assert len(bad_creds["signed_claims"]) >= 1
    assert len(bad_creds["validation_errors"]) >= 1

    with app_module.make_app(tmp_path, ROOT, 0) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            jobs = server.jobs
            tampered_id = "c" * 32
            with jobs.lock:
                jobs.items[tampered_id] = _seed_job_dir(
                    jobs.root,
                    jobs.store,
                    tampered_id,
                    attach_sample_mp4=True,
                    tamper_mp4_after_hash=True,
                )
            jobs.store.append_audit("job_seeded", "job", tampered_id, {"source": "test"})

            status, payload = _http_json(f"{base}/api/jobs/{tampered_id}/integrity")
            assert status == 200
            assert payload["media_hash"]["status"] == "mismatch"
            assert payload["media_hash"]["checked_file"] == "input.mp4"
            assert payload["content_credentials"]["status"] == "absent"
            assert payload["audit_chain"]["valid"] is True
            assert payload["audit_chain"]["status"] == "verified"

            local_verify = verify_media_hash(
                jobs.root / tampered_id,
                jobs.items[tampered_id]["source_sha256"],
            )
            assert local_verify["status"] == "mismatch"
        finally:
            server.shutdown()


# ---------------------------------------------------------------------------
# 3. Mixed-frame chronological search-before-limit & tie-breaker
# ---------------------------------------------------------------------------


def test_mixed_frame_chronological_search_before_limit(tmp_path):
    jobs_root = tmp_path / "jobs"
    sample_job = {
        "id": "d" * 32,
        "status": "completed",
        "camera_label": "Courtyard Sample",
        "original_filename": "sample-clip.mp4",
        "source_sha256": "abc",
    }
    job_dir = jobs_root / sample_job["id"]
    job_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(SAMPLE_DIR / "sample-evidence.jsonl", job_dir / "result.jsonl")

    # Query "bicycle" across frames that also hold backpack/person/events; cap limit=5
    hits = search_evidence(jobs_root, [sample_job], query="bicycle", limit=5)
    assert len(hits) == 5
    timestamps = [h["timestamp_seconds"] for h in hits]
    # Must sort chronologically BEFORE slicing [:5] -> earliest hits around 0.5s..1.5s, NOT 11.5s
    assert timestamps == sorted(timestamps)
    assert timestamps[-1] <= 3.0

    # Combined structured + free-text search must still match multi-object frame
    combo_hits = search_evidence(jobs_root, [sample_job], query="backpack", object_label="bicycle", limit=10)
    assert len(combo_hits) >= 1
    assert any(h["match_kind"] in {"object", "relation", "event"} for h in combo_hits)

    # Confirm raw + confirmed relations merge & deterministic tie-breaker on equal timestamps
    tie_job = {
        "id": "e" * 32,
        "status": "completed",
        "camera_label": "Tie Cam",
        "original_filename": "tie.jsonl",
        "source_sha256": "def",
    }
    tie_dir = jobs_root / tie_job["id"]
    tie_dir.mkdir(parents=True, exist_ok=True)
    tie_rows = [
        {
            "type": "session",
            "schema_version": 2,
            "source_kind": "simulated_detections",
            "relation_endpoint_kind": "track_id",
            "camera_label": "Tie Cam",
        },
        {
            "type": "frame",
            "frame_index": 2,
            "timestamp_seconds": 1.0,
            "regions": [
                {"id": "r1", "track_id": "t1", "label": "bicycle"},
                {"id": "r2", "track_id": "t2", "label": "backpack"},
            ],
            "confirmed_relations": [
                {"subject_id": "t2", "predicate": "strapped_to", "object_id": "t1", "confidence": 0.91}
            ],
            "events": [],
        },
        {
            "type": "frame",
            "frame_index": 1,
            "timestamp_seconds": 1.0,
            "regions": [{"id": "r3", "track_id": "t3", "label": "bicycle"}],
            "relations": [],
            "events": [],
        },
    ]
    (tie_dir / "result.jsonl").write_text(
        "\n".join(json.dumps(r) for r in tie_rows) + "\n", encoding="utf-8"
    )
    tie_hits = search_evidence(jobs_root, [tie_job], query="bicycle", limit=10)
    assert [h["frame_index"] for h in tie_hits[:2]] == [1, 2]
    strapped = search_evidence(jobs_root, [tie_job], query="strapped_to", limit=5)
    assert len(strapped) == 1 and strapped[0]["match_kind"] == "relation"


# ---------------------------------------------------------------------------
# 4. Notes & Places CRUD + case sync + strict two-case scoping
# ---------------------------------------------------------------------------


def test_notes_places_and_strict_two_case_report_scoping(tmp_path):
    with app_module.make_app(tmp_path, ROOT, 0) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            _, c_a = _http_json(
                f"{base}/api/cases",
                method="POST",
                payload={"case_number": "CASE-ALPHA-01", "title": "North Courtyard Case"},
                origin=base,
            )
            _, c_b = _http_json(
                f"{base}/api/cases",
                method="POST",
                payload={"case_number": "CASE-BETA-02", "title": "South Annex Secret Case"},
                origin=base,
            )
            cid_a = c_a["case"]["id"]
            cid_b = c_b["case"]["id"]

            jobs = server.jobs
            job_a = "1" * 32
            job_b = "2" * 32
            with jobs.lock:
                jobs.items[job_a] = _seed_job_dir(
                    jobs.root,
                    jobs.store,
                    job_a,
                    case_id=None,
                    camera_label="Alpha Entrance Camera",
                    attach_sample_mp4=True,
                )
                jobs.items[job_b] = _seed_job_dir(
                    jobs.root,
                    jobs.store,
                    job_b,
                    case_id=cid_b,
                    camera_label="Beta Restricted Camera",
                    attach_sample_mp4=True,
                )

            # Create note & place BEFORE assigning job_a -> then sync via metadata PATCH
            s, note_res = _http_json(
                f"{base}/api/jobs/{job_a}/notes",
                method="POST",
                payload={
                    "finding_id": "ev-alpha-01",
                    "frame_index": 0,
                    "timestamp_seconds": 0.5,
                    "body": "ALPHA_NOTE_UNIQUE: backpack matches courier arrival",
                    "author": "Reviewer A",
                },
                origin=base,
            )
            assert s == 201
            note_id = note_res["note"]["id"]

            s, place_res = _http_json(
                f"{base}/api/jobs/{job_a}/places",
                method="POST",
                payload={
                    "name": "ALPHA_PLACE_COURTYARD",
                    "status": "confirmed",
                    "lat": 37.422,
                    "lon": -122.084,
                    "frame_index": 0,
                    "timestamp_seconds": 0.5,
                    "source_label": "Facility Plan v4",
                    "reasoning": "ALPHA_PLACE_REASONING: Brick arch alignment verified",
                },
                origin=base,
            )
            assert s == 201
            place_id = place_res["place"]["id"]

            # Assign job_a to cid_a and verify notes + places synced to cid_a
            s, updated_job = _http_json(
                f"{base}/api/jobs/{job_a}/metadata",
                method="PATCH",
                payload={"case_id": cid_a},
                origin=base,
            )
            assert s == 200
            assert updated_job["case_id"] == cid_a
            _, case_notes = _http_json(f"{base}/api/cases/{cid_a}/notes")
            assert any(n["id"] == note_id and n["case_id"] == cid_a for n in case_notes["notes"])
            _, case_places = _http_json(f"{base}/api/cases/{cid_a}/places")
            assert any(p["id"] == place_id and p["case_id"] == cid_a for p in case_places["places"])

            # Patch note & place
            s, pnote = _http_json(
                f"{base}/api/notes/{note_id}",
                method="PATCH",
                payload={"body": "ALPHA_NOTE_UPDATED: backpack matches courier arrival"},
                origin=base,
            )
            assert s == 200 and "ALPHA_NOTE_UPDATED" in pnote["note"]["body"]

            # Seed bookmarks into BOTH cases and distinct note/place into CASE-BETA
            _, bm_a = _http_json(
                f"{base}/api/jobs/{job_a}/bookmarks",
                method="POST",
                payload={
                    "case_id": cid_a,
                    "frame_index": 0,
                    "timestamp_seconds": 0.5,
                    "tag": "observation",
                    "caption": "ALPHA_BOOKMARK_INCLUDED",
                },
                origin=base,
            )
            _, _bm_excluded = _http_json(
                f"{base}/api/jobs/{job_a}/bookmarks",
                method="POST",
                payload={
                    "case_id": cid_a,
                    "frame_index": 0,
                    "timestamp_seconds": 0.5,
                    "tag": "handoff",
                    "caption": "ALPHA_BOOKMARK_EXCLUDED_BY_FILTER",
                },
                origin=base,
            )
            _http_json(
                f"{base}/api/jobs/{job_b}/notes",
                method="POST",
                payload={"body": "BETA_SECRET_NOTE_MUST_NOT_LEAK", "author": "Reviewer B"},
                origin=base,
            )
            _http_json(
                f"{base}/api/jobs/{job_b}/places",
                method="POST",
                payload={"name": "BETA_SECRET_ANNEX", "status": "confirmed", "lat": 10.0, "lon": 20.0},
                origin=base,
            )
            _http_json(
                f"{base}/api/jobs/{job_b}/bookmarks",
                method="POST",
                payload={
                    "case_id": cid_b,
                    "frame_index": 0,
                    "timestamp_seconds": 0.5,
                    "tag": "observation",
                    "caption": "BETA_SECRET_BOOKMARK",
                },
                origin=base,
            )

            # HTML report for CASE-ALPHA with include_findings selecting only bm_a
            inc = f"bm-{bm_a['bookmark']['id']}"
            r_status, r_bytes = _http_bytes(
                f"{base}/cases/{cid_a}/report?include_findings={inc}"
            )
            report_html = r_bytes.decode("utf-8")
            assert r_status == 200
            assert "CASE-ALPHA-01" in report_html
            assert "ALPHA_BOOKMARK_INCLUDED" in report_html
            assert "ALPHA_BOOKMARK_EXCLUDED_BY_FILTER" not in report_html
            assert "ALPHA_NOTE_UPDATED" in report_html
            assert "ALPHA_PLACE_COURTYARD" in report_html
            assert "Media Hash" in report_html
            assert "Content Creds" in report_html
            # Zero leakage from CASE-BETA!
            for forbidden in (
                "CASE-BETA-02",
                "South Annex Secret Case",
                "BETA_SECRET_NOTE_MUST_NOT_LEAK",
                "BETA_SECRET_ANNEX",
                "BETA_SECRET_BOOKMARK",
                job_b,
            ):
                assert forbidden not in report_html

            # ZIP bundle for CASE-ALPHA
            z_status, z_bytes = _http_bytes(
                f"{base}/cases/{cid_a}/export.zip?include_findings={inc}"
            )
            assert z_status == 200
            with zipfile.ZipFile(io.BytesIO(z_bytes)) as zf:
                names = set(zf.namelist())
                assert {"report.html", "audit-log.json", "case-metadata.json", "case-manifest.json"} <= names
                audit_text = zf.read("audit-log.json").decode("utf-8")
                meta_text = zf.read("case-metadata.json").decode("utf-8")
                assert "BETA_SECRET" not in audit_text
                assert job_b not in audit_text
                assert "BETA_SECRET" not in meta_text
                assert "ALPHA_PLACE_COURTYARD" in meta_text

            # Audit scoping filter sanity check directly on store audit log
            scoped_audit = filter_case_audit_entries(jobs.store.list_audit(limit=200), cid_a, {job_a})
            assert all(job_b not in json.dumps(row) for row in scoped_audit)

            # Delete note & place and verify job delete cascades remaining notes/places
            d_note_status, _ = _http_json(
                f"{base}/api/notes/{note_id}", method="DELETE", origin=base
            )
            assert d_note_status == 200
            _http_json(
                f"{base}/api/jobs/{job_a}/notes",
                method="POST",
                payload={"body": "CASCADE_NOTE"},
                origin=base,
            )
            _http_json(f"{base}/api/jobs/{job_a}", method="DELETE", origin=base)
            _, after_del_notes = _http_json(f"{base}/api/jobs/{job_a}/notes")
            assert after_del_notes["notes"] == []
            _, after_del_places = _http_json(f"{base}/api/jobs/{job_a}/places")
            assert after_del_places["places"] == []
        finally:
            server.shutdown()


# ---------------------------------------------------------------------------
# 5. Public static build & netlify.toml validation
# ---------------------------------------------------------------------------


def test_public_static_build_and_netlify_config(tmp_path):
    dist_dir = tmp_path / "dist"
    report = build_public_site(dist_dir)
    assert report["file_count"] >= 12
    index_html = (dist_dir / "index.html").read_text(encoding="utf-8")
    assert 'data-runtime="public-static"' in index_html
    assert (dist_dir / "assets" / "sample" / "sample-clip.mp4").is_file()
    assert (dist_dir / "assets" / "sample" / "sample-c2pa-invalid.jpg").is_file()
    assert (dist_dir / "assets" / "hairline-figure.js").is_file()

    cfg = tomllib.loads((ROOT / "netlify.toml").read_text(encoding="utf-8"))
    assert cfg["build"]["publish"] == "dist"
    assert "build_public_site.py" in cfg["build"]["command"]
    assert any(r.get("from") == "/*" and r.get("status") == 200 for r in cfg.get("redirects", []))
