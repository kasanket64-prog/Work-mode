"""Comprehensive completion regressions covering pipeline, backend, auth, and frontend."""

import io
import json
import re
import shutil
import subprocess
import sys
import zipfile
from dataclasses import asdict
from itertools import islice
from pathlib import Path
from threading import Event, Thread
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import numpy as np
import pytest
from PIL import Image

import camera_system.app as app_module
from camera_system.benchmark import _settings_from_session, run_benchmark
from camera_system.contracts import Region
from camera_system.demo import make_demo
from camera_system.detection import DetectorSettings, YoloDetector
from camera_system.people import PersonAnalyzer, PoseEstimator
from camera_system.plates import main as plates_main
from camera_system.reasoning import ReasoningSettings
from camera_system.replay import main as replay_main
from camera_system.report import (
    filter_case_audit_entries,
    render_case_report_html,
    search_evidence,
)
from camera_system.tracking import IoUTracker, KalmanTracker
from camera_system.video import FrameSource

ROOT = Path(__file__).resolve().parents[1]
TEMPLATES = ROOT / "src" / "camera_system" / "templates"


def _http_req(
    url: str,
    *,
    method: str = "GET",
    data: bytes | None = None,
    headers: dict[str, str] | None = None,
):
    req = Request(url, data=data, method=method)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    return urlopen(req, timeout=10)


class _NoRedirectHandler:
    """Simple opener helper using urllib without following 303 redirects."""

    @staticmethod
    def get(url: str, headers: dict[str, str] | None = None):
        import urllib.request

        class _StopRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, hdrs, newurl):
                return None

        opener = urllib.request.build_opener(_StopRedirect())
        req = Request(url, headers=headers or {})
        try:
            return opener.open(req, timeout=10)
        except HTTPError as exc:
            return exc


# ---------------------------------------------------------------------------
# Pipeline regressions (Step 1)
# ---------------------------------------------------------------------------


def test_yolo_detector_and_pose_estimator_quantize_behavior(tmp_path, monkeypatch):
    weights = tmp_path / "dummy.pt"
    weights.write_bytes(b"weights")
    calls: list[dict] = []

    class FakeResult:
        boxes = None
        keypoints = None
        names = {0: "person"}

    class FakeYOLO:
        def __init__(self, *_a, **_kw):
            self.ckpt_path = str(weights)

        def predict(self, **kwargs):
            calls.append(kwargs)
            return [FakeResult()]

    fake_ultra = SimpleNamespace(YOLO=FakeYOLO)
    fake_torch_cpu = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False))
    monkeypatch.setitem(sys.modules, "ultralytics", fake_ultra)
    monkeypatch.setitem(sys.modules, "torch", fake_torch_cpu)

    img = Image.new("RGB", (32, 32))
    det_cpu = YoloDetector(DetectorSettings(), device="cpu", half=True)
    det_cpu.detect(img)
    pose_cpu = PoseEstimator(device="cpu", half=True)
    pose_cpu.predict(img)
    assert all("half" not in c and "quantize" not in c for c in calls)

    calls.clear()
    fake_torch_cuda = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: True))
    monkeypatch.setitem(sys.modules, "torch", fake_torch_cuda)
    det_cuda = YoloDetector(DetectorSettings(), device="cuda", half=True)
    det_cuda.detect(img)
    pose_cuda = PoseEstimator(device="cuda", half=True)
    pose_cuda.predict(img)
    assert len(calls) == 2
    assert all(c.get("quantize") == 16 and "half" not in c for c in calls)


def test_person_analyzer_motion_over_1_2s_gap():
    pose = SimpleNamespace(predict=lambda _img: [])
    analyzer = PersonAnalyzer(pose)
    img = Image.new("RGB", (200, 100))
    r0 = [Region("d0", (10.0, 10.0, 50.0, 90.0), "person", track_id="p1")]
    r1 = [Region("d1", (60.0, 10.0, 100.0, 90.0), "person", track_id="p1")]

    analyzer.analyze(img, r0, [], timestamp=0.0)
    obs1 = analyzer.analyze(img, r1, [], timestamp=1.2)
    assert len(obs1) == 1
    assert obs1[0]["motion"]["status"] == "estimated"
    assert obs1[0]["motion"]["value"] != "Not enough previous frames"


def test_framesource_monotonic_live_timestamps_and_idempotent_release(monkeypatch):
    t_vals = iter([100.0, 100.5, 100.4])
    monkeypatch.setattr("camera_system.video.time.perf_counter", lambda: next(t_vals))

    release_calls = {"n": 0}

    class FakeCap:
        def __init__(self, frame):
            self.frame = frame
            self.emitted = 0

        def isOpened(self):
            return True

        def get(self, _prop):
            return 0.0

        def read(self):
            if self.emitted >= 2:
                return False, None
            self.emitted += 1
            return True, self.frame

        def release(self):
            release_calls["n"] += 1

    fake_frame = np.zeros((16, 16, 3), dtype=np.uint8)
    fake_cv2 = SimpleNamespace(
        CAP_PROP_FPS=5,
        COLOR_BGR2RGB=4,
        cvtColor=lambda arr, _code: arr,
        VideoCapture=lambda _s: FakeCap(fake_frame),
    )
    monkeypatch.setitem(sys.modules, "cv2", fake_cv2)

    with FrameSource(0) as src:
        frames = list(islice(src, 2))
        assert len(frames) == 2
        assert frames[1].timestamp_seconds > frames[0].timestamp_seconds
    src._release_capture()
    assert release_calls["n"] == 1


def test_plates_preview_dir_and_tracking_and_replay_and_benchmark(tmp_path, monkeypatch):
    # plates --preview-dir writes sidecar JPGs and session metadata
    class StubPlateSource:
        def __init__(self, *_a, **_kw):
            self.fps = 10.0
            self.frames_read = 1
            self.frames_skipped = 0
            self.end_reason = "video_eof_or_decode_failure"

        def __enter__(self):
            return self

        def __exit__(self, *_a):
            pass

        def __iter__(self):
            yield SimpleNamespace(
                index=0,
                timestamp_seconds=0.0,
                image=Image.new("RGB", (80, 60), "blue"),
            )

    class StubALPR:
        def predict(self, _arr):
            return [
                SimpleNamespace(
                    ocr=SimpleNamespace(text=None, confidence=0.0),
                    detection=SimpleNamespace(
                        bounding_box=SimpleNamespace(x1=5, y1=5, x2=45, y2=25),
                        confidence=0.9,
                    ),
                )
            ]

    monkeypatch.setattr("camera_system.plates.FrameSource", StubPlateSource)
    monkeypatch.setitem(
        sys.modules,
        "fast_alpr",
        SimpleNamespace(ALPR=lambda **_kw: StubALPR()),
    )
    monkeypatch.setitem(
        sys.modules,
        "cv2",
        SimpleNamespace(INTER_CUBIC=2, resize=lambda arr, _d, interpolation=None: arr),
    )

    out_plates = tmp_path / "plates.jsonl"
    pdir = tmp_path / "plate_frames"
    assert plates_main(["clip.mp4", "--output", str(out_plates), "--preview-dir", str(pdir)]) == 0
    plate_rows = [json.loads(line) for line in out_plates.read_text(encoding="utf-8").splitlines()]
    assert plate_rows[0]["previews_embedded"] is False
    assert plate_rows[0]["previews_directory"] == str(pdir)
    assert (pdir / "frame-0.jpg").is_file()

    # Tracking preserves existing track label when detection label is None
    for tracker_cls in (IoUTracker, KalmanTracker):
        tr = tracker_cls()
        first = tr.update([Region("a", (10, 10, 50, 50), "person")], 0.0)
        assert first[0].label == "person"
        second = tr.update([Region("b", (11, 11, 51, 51), None)], 0.1)
        assert second[0].track_id == first[0].track_id
        assert tr._tracks[first[0].track_id].label == "person"
        third = tr.update([Region("c", (11, 11, 51, 51), "car")], 0.2)
        assert third[0].track_id != first[0].track_id

    # Benchmark inherits session reasoning threshold
    demo_rows, truth = make_demo()
    demo_rows[0]["reasoning"] = asdict(ReasoningSettings(relation_threshold=0.72))
    inherited = _settings_from_session(demo_rows)
    assert inherited.relation_threshold == pytest.approx(0.72)
    report = run_benchmark(demo_rows, truth)
    assert "summary" in report

    # Replay handles empty-frame session and deduplicates rejected_relations
    reasoning_cfg = str(ROOT / "configs" / "reasoning.toml")
    empty_in = tmp_path / "empty_in.jsonl"
    empty_out = tmp_path / "empty_out.jsonl"
    empty_in.write_text("", encoding="utf-8")
    assert replay_main([str(empty_in), "--reasoning-config", reasoning_cfg, "--output", str(empty_out)]) == 2

    dedup_in = tmp_path / "dedup_in.jsonl"
    dedup_out = tmp_path / "dedup_out.jsonl"
    rows = [
        {"type": "session", "source_kind": "video", "relation_endpoint_kind": "track_id"},
        {
            "type": "frame",
            "frame_index": 0,
            "timestamp_seconds": 0.0,
            "image_size": [100, 100],
            "regions": [
                {"id": "t1", "box": [0, 0, 20, 20], "label": "person", "track_id": "t1"},
                {"id": "t2", "box": [10, 10, 30, 30], "label": "car", "track_id": "t2"},
            ],
            "relations": [],
            "rejected_relations": [
                {"subject_id": "t1", "predicate": "on", "object_id": "t2", "reason": "self"}
            ],
        },
        {"type": "summary", "status": "completed", "frames_processed": 1},
    ]
    dedup_in.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    assert replay_main([str(dedup_in), "--reasoning-config", reasoning_cfg, "--output", str(dedup_out)]) == 0
    replayed_rows = [json.loads(s) for s in dedup_out.read_text(encoding="utf-8").splitlines()]
    replayed_frame = next(r for r in replayed_rows if r.get("type") == "frame")
    assert len(replayed_frame["rejected_relations"]) == 1


# ---------------------------------------------------------------------------
# Backend unit & HTTP regressions (Step 2)
# ---------------------------------------------------------------------------


def test_report_search_audit_filter_and_timeline_sort(tmp_path):
    job_id = "1" * 32
    job_dir = tmp_path / job_id
    job_dir.mkdir(parents=True)
    rows = [
        {"type": "session", "source_kind": "video"},
        {
            "type": "frame",
            "frame_index": 0,
            "timestamp_seconds": 1.0,
            "image_size": [100, 100],
            "regions": [{"id": "t1", "track_id": "t1", "label": "person", "box": [0, 0, 20, 20]}],
            "person_analysis": [
                {
                    "person_id": "t1",
                    "appearance": {"value": "blue jacket"},
                    "motion": {"value": "walking"},
                }
            ],
            "relations": [{"subject_id": "t1", "predicate": "holding", "object_id": "t2", "score": 0.8}],
            "events": [{"type": "zone_entry", "zone_id": "dock-gate"}],
            "plates": [{"text": "ABC123"}],
        },
    ]
    (job_dir / "result.jsonl").write_text("\n".join(json.dumps(r) for r in rows) + "\n")
    jobs_list = [
        {
            "id": job_id,
            "status": "completed",
            "case_id": "case-1",
            "camera_label": "Gate Cam",
            "source_sha256": "deadbeef",
        }
    ]
    hits = search_evidence(tmp_path, jobs_list, query="ABC123")
    assert any(h["match_kind"] == "plate" for h in hits)
    hits_person = search_evidence(tmp_path, jobs_list, query="blue jacket")
    assert any(h["match_kind"] == "appearance" for h in hits_person)

    entries = [
        {"target_type": "case", "target_id": "case-1", "details": {}},
        {"target_type": "case", "target_id": "case-other", "details": {}},
        {"target_type": "job", "target_id": job_id, "details": {}},
        {"target_type": "job", "target_id": "9" * 32, "details": {}},
        {"target_type": "bookmark", "target_id": "5", "details": {"case_id": "case-1"}},
    ]
    scoped = filter_case_audit_entries(entries, "case-1", {job_id})
    assert len(scoped) == 3

    html_doc = render_case_report_html(
        case={"id": "case-1", "case_number": "C-1", "title": "Sort Check", "status": "open"},
        jobs=[],
        verdicts_by_job={},
        bookmarks=[
            {
                "id": 1,
                "job_id": job_id,
                "frame_index": 20,
                "timestamp_seconds": 100.0,
                "wall_clock": None,
                "tag": "lead",
                "caption": "Hundredth second",
            },
            {
                "id": 2,
                "job_id": job_id,
                "frame_index": 2,
                "timestamp_seconds": 9.0,
                "wall_clock": None,
                "tag": "lead",
                "caption": "Ninth second",
            },
        ],
        entities=[],
        audit_entries=[],
        chain_valid=True,
        chain_count=0,
    )
    assert html_doc.index("Ninth second") < html_doc.index("Hundredth second")


def test_http_auth_cookies_endpoints_and_regressions(tmp_path, monkeypatch):
    class _StubPopen:
        def __init__(self, *_a, **_kw):
            self.pid = 99999
            self.returncode = None
            self._ev = Event()

        def poll(self):
            return self.returncode

        def terminate(self):
            self.returncode = -15
            self._ev.set()

        def kill(self):
            self.returncode = -9
            self._ev.set()

        def wait(self, timeout=None):
            self._ev.wait(timeout)
            if self.returncode is None and timeout is None:
                self.returncode = 0
            return self.returncode

    monkeypatch.setattr(app_module.subprocess, "Popen", _StubPopen)

    with app_module.make_app(
        tmp_path, ROOT, 0, auth_token="secret-token-xyz"
    ) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            # 1. IPv6 loopback parsing check
            fake_handler = server.RequestHandlerClass.__new__(server.RequestHandlerClass)
            fake_handler.server = server
            fake_handler.client_address = ("::1", 55555)
            ipv6_host = f"[::1]:{server.server_port}"
            fake_handler.headers = {"Host": ipv6_host, "Origin": f"http://{ipv6_host}"}
            fake_handler.path = "/"
            assert fake_handler.local(check_token=False) is True

            # 2. Unauthenticated browser gets HTML unlock gate; API gets 403 JSON
            resp_gate = _NoRedirectHandler.get(base + "/")
            assert resp_gate.status == 401
            assert b"Unlock Local Studio" in resp_gate.read()
            with pytest.raises(HTTPError) as err_api:
                _http_req(base + "/api/jobs")
            assert err_api.value.code == 403

            # 3. GET /?token=... redirects 303 with HttpOnly cookie + no-referrer
            redir = _NoRedirectHandler.get(base + "/?token=secret-token-xyz")
            assert redir.status == 303
            set_cookie = redir.headers.get("Set-Cookie", "")
            assert "fieldnote_token=secret-token-xyz" in set_cookie
            assert "HttpOnly" in set_cookie
            assert "SameSite=Lax" in set_cookie
            assert redir.headers.get("Referrer-Policy") == "no-referrer"

            cookie_hdr = {"Cookie": "fieldnote_token=secret-token-xyz"}
            status_payload = json.loads(
                _http_req(base + "/api/system/status", headers=cookie_hdr).read()
            )
            assert status_payload["auth_required"] is True

            # 4. POST /api/auth/session and /api/auth/logout
            sess = _http_req(
                base + "/api/auth/session",
                method="POST",
                data=json.dumps({"token": "secret-token-xyz"}).encode(),
                headers={"Content-Type": "application/json", "Origin": base},
            )
            assert json.loads(sess.read())["authenticated"] is True
            logout = _http_req(
                base + "/api/auth/logout",
                method="POST",
                data=b"{}",
                headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
            )
            assert "Max-Age=0" in logout.headers.get("Set-Cookie", "")

            # 5. Case + Seed Demo Job + Replay restore + Benchmark + Bookmarks + Zip Export
            case_resp = json.loads(
                _http_req(
                    base + "/api/cases",
                    method="POST",
                    data=json.dumps({"case_number": "COMP-01", "title": "Regression Case"}).encode(),
                    headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
                ).read()
            )
            case_id = case_resp["case"]["id"]

            demo_job = json.loads(
                _http_req(
                    base + "/api/demo-job",
                    method="POST",
                    data=json.dumps({"case_id": case_id}).encode(),
                    headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
                ).read()
            )
            job_id = demo_job["id"]
            assert demo_job["limit"] == 36
            assert (tmp_path / job_id / "frames" / "frame-0.jpg").is_file()

            # Create bookmark, then sync via PATCH job metadata, then PATCH bookmark
            bm_created = json.loads(
                _http_req(
                    base + f"/api/jobs/{job_id}/bookmarks",
                    method="POST",
                    data=json.dumps(
                        {
                            "frame_index": 0,
                            "timestamp_seconds": 0.5,
                            "tag": "observation",
                            "caption": "Bag",
                        }
                    ).encode(),
                    headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
                ).read()
            )
            bm_id = bm_created["bookmark"]["id"]
            _http_req(
                base + f"/api/jobs/{job_id}/metadata",
                method="PATCH",
                data=json.dumps(
                    {
                        "camera_label": "Lobby West",
                        "recorded_start_iso": "2026-11-25T10:00:00Z",
                        "clock_offset_seconds": 2.0,
                    }
                ).encode(),
                headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
            )
            bm_patched = json.loads(
                _http_req(
                    base + f"/api/bookmarks/{bm_id}",
                    method="PATCH",
                    data=json.dumps({"tag": "suspect_lead", "caption": "Updated Bag Caption"}).encode(),
                    headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
                ).read()
            )
            assert bm_patched["bookmark"]["tag"] == "suspect_lead"
            assert bm_patched["bookmark"]["caption"] == "Updated Bag Caption"
            assert bm_patched["bookmark"]["wall_clock"] is not None

            # Benchmark endpoint (mark seeded draft annotations reviewed first)
            ann = json.loads(
                _http_req(base + f"/api/jobs/{job_id}/annotations", headers=cookie_hdr).read()
            )
            ann["annotation_status"] = "reviewed"
            _http_req(
                base + f"/api/jobs/{job_id}/annotations",
                method="PUT",
                data=json.dumps(ann).encode(),
                headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
            )
            bench = json.loads(
                _http_req(
                    base + f"/api/jobs/{job_id}/benchmark",
                    method="POST",
                    data=b"{}",
                    headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
                ).read()
            )
            assert bench["summary"]["events"]["f1"] == pytest.approx(1.0)
            assert "false_negatives" in bench["error_attribution"]

            # Replay and restore_original
            rep = json.loads(
                _http_req(
                    base + f"/api/jobs/{job_id}/replay",
                    method="POST",
                    data=json.dumps({"relation_threshold": 0.99}).encode(),
                    headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
                ).read()
            )
            assert rep["status"] == "replayed"
            rest = json.loads(
                _http_req(
                    base + f"/api/jobs/{job_id}/replay",
                    method="POST",
                    data=json.dumps({"restore_original": True}).encode(),
                    headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
                ).read()
            )
            assert rest["status"] == "restored"

            # Case ZIP export
            zip_bytes = _http_req(
                base + f"/cases/{case_id}/export.zip", headers=cookie_hdr
            ).read()
            with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
                names = set(zf.namelist())
                assert {"report.html", "audit-log.json", "case-manifest.json"}.issubset(names)

            # Zone with dot in ID create & delete
            _http_req(
                base + "/api/zones",
                method="POST",
                data=json.dumps({"id": "zone.v1", "box": [0.1, 0.1, 0.5, 0.5], "labels": ["person"]}).encode(),
                headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
            )
            del_z = _http_req(
                base + "/api/zones/zone.v1",
                method="DELETE",
                headers={"Origin": base, **cookie_hdr},
            )
            assert del_z.status == 200

            # HEAD /jobs/{id}/media missing returns 404 with empty body
            head_req = Request(base + f"/jobs/{'f' * 32}/media", method="HEAD", headers=cookie_hdr)
            with pytest.raises(HTTPError) as head_err:
                urlopen(head_req, timeout=10)
            assert head_err.value.code == 404
            assert head_err.value.read() == b""

            # Vehicle lookup 400 payload includes status key
            with pytest.raises(HTTPError) as veh_err:
                _http_req(
                    base + "/api/vehicle-lookup",
                    method="POST",
                    data=b"not json",
                    headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
                )
            assert veh_err.value.code == 400
            veh_body = json.loads(veh_err.value.read())
            assert veh_body["status"] == "invalid_request"

            # POST /api/jobs supports X-Tracker / X-Detector-Profile / X-Half-Precision + empty cancel
            up = json.loads(
                _http_req(
                    base + "/api/jobs",
                    method="POST",
                    data=b"\xff\xd8\xff\xe0" + b"0" * 64,
                    headers={
                        "Content-Type": "application/octet-stream",
                        "Origin": base,
                        "X-File-Extension": ".jpg",
                        "X-Analysis-Mode": "scene",
                        "X-Frame-Limit": "1",
                        "X-Tracker": "kalman",
                        "X-Detector-Profile": "detail",
                        "X-Half-Precision": "0",
                        **cookie_hdr,
                    },
                ).read()
            )
            assert up["tracker"] == "kalman"
            assert up["detector_profile"] == "detail"

            can_resp = _http_req(
                base + f"/api/jobs/{up['id']}/cancel",
                method="POST",
                data=b"",
                headers={"Origin": base, **cookie_hdr},
            )
            assert can_resp.status == 202
            can = json.loads(can_resp.read())
            assert "Cancellation requested" in can["message"]

            # POST /api/streams/capture validates & queues when idle after clearing active job
            with pytest.raises(HTTPError) as cap_err:
                _http_req(
                    base + "/api/streams/capture",
                    method="POST",
                    data=json.dumps({"stream": "rtsp://user:pass@cam/live"}).encode(),
                    headers={"Content-Type": "application/json", "Origin": base, **cookie_hdr},
                )
            assert cap_err.value.code in {400, 409}
        finally:
            server.shutdown()


# ---------------------------------------------------------------------------
# Frontend template & JS regressions (Step 3)
# ---------------------------------------------------------------------------


def test_frontend_completion_hooks_and_js_syntax(tmp_path):
    ws_html = (TEMPLATES / "workspace.html").read_text(encoding="utf-8")
    review_html = (TEMPLATES / "review.html").read_text(encoding="utf-8")
    ws_js = TEMPLATES / "workspace.js"
    ws_text = ws_js.read_text(encoding="utf-8")

    for required_id in (
        'id="toast-banner"',
        'id="auth-logout-btn"',
        'id="tracker"',
        'id="detector-profile"',
        'id="half-precision"',
        'id="cancel-upload"',
        'id="seed-demo-btn"',
        'id="stream-capture-form"',
        'id="mf-speed-select"',
        'id="mf-reset-sync-btn"',
        'id="mf-refresh-btn"',
        'id="mf-sheet-controls"',
        'id="case-edit-toggle"',
        'id="case-edit-form"',
        'id="case-zip-link"',
        'id="case-assign-select"',
        'id="entity-track-picker"',
    ):
        assert required_id in ws_html

    for token in (
        "function showToast",
        "updateDashboardMatrixViewports",
        "updateMultiFrameViewports",
        "/api/demo-job",
        "/api/streams/capture",
        "X-Tracker",
        "X-Detector-Profile",
        "history.pushState",
    ):
        assert token in ws_text

    for hook in ("let hostedActive=", "restore_original", "/benchmark", "Run calibration benchmark"):
        assert hook in review_html

    if shutil.which("node"):
        subprocess.run(["node", "--check", str(ws_js)], check=True)
        match = re.search(r"<script>([\s\S]*?)</script>", review_html)
        assert match is not None
        script_file = tmp_path / "review_inline.js"
        script_file.write_text(match.group(1), encoding="utf-8")
        subprocess.run(["node", "--check", str(script_file)], check=True)
