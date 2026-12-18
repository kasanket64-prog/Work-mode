"""Upload, warm-worker orchestration, SQLite persistence, SSE progress, and review workspace."""

import argparse
import hashlib
import hmac
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import zipfile
from dataclasses import asdict, fields
from datetime import datetime, timedelta, timezone
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import as_file, files
from math import isfinite
from pathlib import Path
from threading import Condition, Lock, Thread
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from PIL import Image, ImageDraw

from .benchmark import run_benchmark
from .demo import make_demo
from .provenance import inspect_content_credentials, verify_media_hash
from .reasoning import ReasoningSettings, load_reasoning
from .replay import replay
from .report import (
    compute_wall_clock,
    render_case_report_html,
    search_evidence,
    verify_media,
)
from .review import HTML, annotation_template, evaluate, read_records
from .store import WorkspaceStore
from .vehicles import lookup
from .worker import WarmWorkerManager

MAX_UPLOAD = 512 * 1024 * 1024
EXTENSIONS = {".mp4", ".avi", ".mov", ".mkv", ".webm", ".jpg", ".jpeg", ".png"}
IMAGES = {".jpg", ".jpeg", ".png"}
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
DETECTOR_PROFILES = {
    "office": "configs/detector-office.toml",
    "default": "configs/detector.toml",
    "detail": "configs/detector-detail.toml",
}
TRACKERS = {"iou", "iou-motion", "kalman"}
CSP_POLICY = (
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; "
    "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
    "connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
)


def _format_toml_value(value) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, str):
        return json.dumps(value)
    if isinstance(value, (list, tuple)):
        return "[" + ", ".join(_format_toml_value(item) for item in value) + "]"
    raise ValueError(f"unsupported TOML value: {value!r}")


def write_reasoning_toml(path: Path, settings: ReasoningSettings) -> None:
    lines = [
        f"window_seconds = {settings.window_seconds}",
        f"min_hits = {settings.min_hits}",
        f"min_duration_seconds = {settings.min_duration_seconds}",
        f"relation_threshold = {settings.relation_threshold}",
        f"max_gap_seconds = {settings.max_gap_seconds}",
        f"unattended_seconds = {settings.unattended_seconds}",
        f"stationary_fraction = {settings.stationary_fraction}",
        f"person_near_fraction = {settings.person_near_fraction}",
        f"zone_margin_fraction = {settings.zone_margin_fraction}",
        f"dwell_seconds = {settings.dwell_seconds}",
        f"pair_distance_change_fraction = {settings.pair_distance_change_fraction}",
    ]
    for zone in settings.zones:
        lines.extend(
            [
                "",
                "[[zones]]",
                f"id = {_format_toml_value(zone['id'])}",
                f"box = {_format_toml_value(zone['box'])}",
                f"labels = {_format_toml_value(zone['labels'])}",
            ]
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def validate_magic_bytes(path: Path, extension: str) -> None:
    ext = extension.lower()
    with path.open("rb") as stream:
        header = stream.read(16)
    if ext in {".jpg", ".jpeg"}:
        valid = header.startswith(b"\xff\xd8\xff")
    elif ext == ".png":
        valid = header.startswith(b"\x89PNG\r\n\x1a\n")
    elif ext in {".mp4", ".mov"}:
        valid = len(header) >= 8 and header[4:8] in {b"ftyp", b"moov", b"mdat", b"wide", b"free"}
    elif ext == ".avi":
        valid = len(header) >= 12 and header[:4] == b"RIFF" and header[8:12] == b"AVI "
    elif ext in {".mkv", ".webm"}:
        valid = header.startswith(b"\x1a\x45\xdf\xa3")
    else:
        valid = False
    if not valid:
        raise ValueError("Uploaded file content does not match its declared media format.")


def command(
    source,
    output,
    mode,
    limit,
    reasoning_config=None,
    *,
    stride="15",
    auto_stride=False,
    device=None,
    vehicle_crops=False,
    preview_dir=None,
    tracker="iou",
    detector_config="configs/detector-office.toml",
    half=False,
):
    if mode == "plates":
        cmd = [
            sys.executable,
            "-m",
            "camera_system.plates",
            str(source),
            "--output",
            str(output),
            "--max-frames",
            str(limit),
        ]
        if str(stride) != "15" and str(stride) != "auto":
            cmd.extend(["--stride", str(stride)])
        if device:
            cmd.extend(["--device", str(device)])
        if vehicle_crops:
            cmd.append("--vehicle-crops")
        if preview_dir:
            cmd.extend(["--preview-dir", str(preview_dir)])
        return cmd
    common = [
        "--output",
        str(output),
        "--include-preview",
        *(["--preview-dir", str(preview_dir)] if preview_dir else []),
        "--analyze-people",
        "--config",
        "configs/camera.toml",
        "--detector-config",
        str(detector_config or "configs/detector-office.toml"),
        *(["--device", str(device)] if device else []),
    ]
    if source.suffix.lower() in IMAGES:
        return [
            sys.executable,
            "-m",
            "camera_system.cli",
            "--image",
            str(source),
            "--detect",
            *common,
        ]
    use_auto = auto_stride or str(stride) == "auto"
    numeric_stride = "15" if str(stride) == "auto" else str(stride)
    return [
        sys.executable,
        "-m",
        "camera_system.video_cli",
        "--video",
        str(source),
        "--max-frames",
        str(limit),
        "--stride",
        numeric_stride,
        *(["--auto-stride"] if use_auto else []),
        "--relation-every",
        "1",
        "--tracker",
        str(tracker or "iou"),
        *(["--half"] if half else []),
        *(["--reasoning-config", str(reasoning_config)] if reasoning_config else []),
        *common,
    ]


class JobEventBus:
    """Thread-safe condition variable for SSE subscribers."""

    def __init__(self):
        self.cond = Condition()
        self.seq = 0
        self.closed = False

    def notify(self) -> None:
        with self.cond:
            self.seq += 1
            self.cond.notify_all()

    def close(self) -> None:
        with self.cond:
            self.closed = True
            self.seq += 1
            self.cond.notify_all()

    def wait(self, last_seq: int, timeout: float = 15.0) -> tuple[int, bool]:
        with self.cond:
            if self.seq == last_seq and not self.closed:
                self.cond.wait(timeout=timeout)
            return self.seq, self.closed


def _dir_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    total = 0
    for child in path.rglob("*"):
        if child.is_file():
            try:
                total += child.stat().st_size
            except OSError:
                continue
    return total


class Jobs:
    def __init__(
        self,
        root,
        workspace,
        reasoning_config=None,
        *,
        warm_worker: bool = False,
        retention_days: float | None = None,
        max_disk_mb: float | None = None,
    ):
        self.root, self.workspace = root.resolve(), workspace.resolve()
        self.reasoning_config = reasoning_config
        self.root.mkdir(parents=True, exist_ok=True)
        self.lock = Lock()
        self._replay_lock = Lock()
        self._closed = False
        self.active = None
        self.worker = None
        self.items = {}
        self.bus = JobEventBus()
        self.store = WorkspaceStore(self.root / "fieldnote.db")
        self.warm_worker = WarmWorkerManager(self.workspace) if warm_worker else None
        self.retention_days = retention_days
        self.max_disk_mb = max_disk_mb
        for path in self.root.glob("*/job.json"):
            try:
                item = json.loads(path.read_text(encoding="utf-8-sig"))
                if item["status"] in {"processing", "uploading", "cancelling"}:
                    item["status"] = "interrupted"
                    self.save(item)
                else:
                    self.store.upsert_job(item)
                self.items[item["id"]] = item
            except (OSError, ValueError, KeyError):
                continue
        self.prune_storage()

    def close(self) -> None:
        self._closed = True
        self.bus.close()
        if self.warm_worker is not None:
            self.warm_worker.close()
        worker = None
        with self.lock:
            if self.active and self.active in self.items:
                self.items[self.active]["status"] = "cancelling"
            worker = self.worker
        if worker is not None and worker.is_alive() and worker is not threading.current_thread():
            worker.join(timeout=5)
        self.store.close()

    def save(self, item):
        folder = self.root / item["id"]
        if folder.is_dir():
            temporary = folder / "job.tmp"
            temporary.write_text(json.dumps(item), encoding="utf-8")
            temporary.replace(folder / "job.json")
        if not self._closed:
            self.store.upsert_job(item)

    def _hydrate_item(self, raw_item: dict, eval_count: int) -> dict:
        item = dict(raw_item)
        progress = item.pop("progress", {})
        item.update(
            progress.get("values", {"frames_processed": 0, "coverage": "Coverage not recorded"})
        )
        item["has_log"] = (self.root / item["id"] / "processing.log").is_file()
        item["evaluation_count"] = eval_count
        return item

    def get_one(self, key: str) -> dict | None:
        with self.lock:
            raw = self.items.get(key)
            if raw is None:
                return None
            self.update_progress(raw)
            snapshot_copy = dict(raw)
        eval_count = len(self.store.list_evaluations(key))
        return self._hydrate_item(snapshot_copy, eval_count)

    def snapshot(self):
        with self.lock:
            for item in self.items.values():
                self.update_progress(item)
            raw_items = sorted(
                (dict(item) for item in self.items.values()),
                key=lambda item: item["created"],
                reverse=True,
            )
        eval_counts = self.store.evaluation_counts() if not self._closed else {}
        return [self._hydrate_item(item, eval_counts.get(item["id"], 0)) for item in raw_items]

    def update_progress(self, item):
        """Called under the job lock; results are append-only while workers run."""
        folder = self.root / item["id"]
        output = folder / "result.jsonl"
        if not output.is_file():
            return
        stat = output.stat()
        image = any((folder / ("input" + ext)).is_file() for ext in IMAGES)
        signature = [stat.st_ino, stat.st_mtime_ns, stat.st_size, image]
        previous = item.get("progress", {})
        if previous.get("signature") == signature:
            return
        old = previous.get("signature")
        append = (
            item["status"] in {"processing", "cancelling"}
            and old
            and not image
            and not old[3]
            and old[0] == stat.st_ino
            and old[2] < stat.st_size
        )
        values = (
            dict(previous["values"])
            if append
            else {"frames_processed": 0, "coverage": "Coverage not recorded"}
        )
        offset = previous["offset"] if append else 0
        if image:
            try:
                record = json.loads(output.read_text(encoding="utf-8-sig"))
                if isinstance(record, dict) and isinstance(record.get("regions"), list):
                    values.update(frames_processed=1, coverage="Single image")
            except json.JSONDecodeError:
                pass
        else:
            with output.open("rb") as stream:
                stream.seek(offset)
                while line := stream.readline():
                    # Revisit a partially written record on the next append.
                    if not line.endswith(b"\n") and item["status"] in {"processing", "cancelling"}:
                        break
                    offset = stream.tell()
                    try:
                        record = json.loads(line)
                    except (ValueError, UnicodeError):
                        if not line.endswith(b"\n"):
                            offset -= len(line)
                        continue
                    if not isinstance(record, dict):
                        continue
                    if record.get("type") == "frame":
                        values["frames_processed"] += 1
                        values["last_timestamp_seconds"] = record.get("timestamp_seconds")
                    elif record.get("type") == "summary":
                        values["coverage"] = {
                            "max_frames": "Stopped at sampled-frame limit; full video coverage is not established",
                            "video_eof_or_decode_failure": "Video ended or decoding stopped; only sampled frames were analyzed",
                        }.get(record.get("end_reason"), "Coverage not recorded")
        item["progress"] = {"signature": signature, "offset": offset, "values": values}
        self.save(item)

    def media_sources(self, key: str) -> list[Path]:
        return [
            source
            for ext in EXTENSIONS
            if (source := self.root / key / ("input" + ext)).is_file()
        ]

    def delete(self, key: str, *, pruning: bool = False) -> int:
        with self.lock:
            item = self.items.get(key)
            if item is None:
                raise KeyError(key)
            if key == self.active or item["status"] in {"processing", "cancelling"}:
                raise ValueError("Cannot delete an active analysis.")
            if pruning and item.get("case_id"):
                raise ValueError("Cannot prune footage assigned to a case.")
            folder = self.root / key
            if folder.parent != self.root or folder.resolve() != folder:
                raise ValueError("Invalid saved analysis directory.")
            freed = _dir_bytes(folder)
            if folder.exists():
                shutil.rmtree(folder)
            self.store.delete_job(key)
            self.items.pop(key)
            self.store.append_audit(
                "job_deleted",
                "job",
                key,
                {"freed_bytes": freed, "case_id": item.get("case_id"), "automatic": pruning},
            )
        self.bus.notify()
        return freed

    def prune_storage(self) -> int:
        return int(self.prune_storage_with_report()["removed"])

    def prune_storage_with_report(
        self,
        *,
        retention_days: float | None = None,
        max_disk_mb: float | None = None,
    ) -> dict:
        eff_retention = self.retention_days if retention_days is None else float(retention_days)
        eff_max_mb = self.max_disk_mb if max_disk_mb is None else float(max_disk_mb)
        with self.lock:
            all_items = list(self.items.values())
            protected_case_jobs = sum(1 for item in all_items if item.get("case_id"))
            if eff_retention is None and eff_max_mb is None:
                return {"removed": 0, "protected_case_jobs": protected_case_jobs, "pruned_ids": []}
            candidates = sorted(
                (
                    item
                    for item in all_items
                    if item["id"] != self.active
                    and not item.get("case_id")
                    and item.get("status") not in {"processing", "cancelling"}
                ),
                key=lambda item: str(item.get("created", "")),
            )
        removed = 0
        pruned_ids: list[str] = []
        now = datetime.now(timezone.utc)
        if eff_retention is not None:
            cutoff = now - timedelta(days=eff_retention)
            for item in list(candidates):
                try:
                    created = datetime.fromisoformat(str(item.get("created", "")))
                    if created.tzinfo is None:
                        created = created.replace(tzinfo=timezone.utc)
                except ValueError:
                    continue
                if created < cutoff:
                    try:
                        self.delete(item["id"], pruning=True)
                        removed += 1
                        pruned_ids.append(item["id"])
                        candidates.remove(item)
                    except (KeyError, ValueError, OSError):
                        pass
        if eff_max_mb is not None:
            limit_bytes = int(eff_max_mb * 1024 * 1024)
            while candidates and _dir_bytes(self.root) > limit_bytes:
                oldest = candidates.pop(0)
                try:
                    self.delete(oldest["id"], pruning=True)
                    removed += 1
                    pruned_ids.append(oldest["id"])
                except (KeyError, ValueError, OSError):
                    continue
        return {
            "removed": removed,
            "protected_case_jobs": protected_case_jobs,
            "pruned_ids": pruned_ids,
        }

    def cancel(self, key):
        with self.lock:
            item = self.items.get(key)
            if key != self.active or item is None:
                return False
            item["status"] = "cancelling"
            self.save(item)
        self.bus.notify()
        return True

    def retry(self, key):
        with self.lock:
            previous = self.items.get(key)
            if (
                self.active
                or not previous
                or previous["status"] not in {"failed", "cancelled", "interrupted"}
            ):
                raise ValueError("Retry requires an unsuccessful job and no active analysis.")
            sources = self.media_sources(key)
            if len(sources) != 1:
                raise ValueError("Saved upload is missing or ambiguous. Upload the file again.")
            source = sources[0]
            if not 0 < source.stat().st_size <= MAX_UPLOAD:
                raise ValueError("Saved upload must be between 1 byte and 512 MB.")
            item = {
                "id": uuid4().hex,
                "status": "processing",
                "mode": previous["mode"],
                "limit": previous["limit"],
                "stride": previous.get("stride", "15"),
                "reasoning_profile": previous.get("reasoning_profile", "default"),
                "vehicle_crops": bool(previous.get("vehicle_crops", False)),
                "device": previous.get("device", "cpu"),
                "tracker": previous.get("tracker", "iou"),
                "detector_profile": previous.get("detector_profile", "office"),
                "half": bool(previous.get("half", False)),
                "source_sha256": previous.get("source_sha256"),
                "case_id": previous.get("case_id"),
                "camera_label": previous.get("camera_label"),
                "original_filename": previous.get("original_filename"),
                "recorded_start_iso": previous.get("recorded_start_iso"),
                "clock_offset_seconds": previous.get("clock_offset_seconds", 0.0),
                "created": datetime.now(timezone.utc).isoformat(),
                "bytes": source.stat().st_size,
                "retry_of": key,
            }
            self.active = item["id"]
        folder = self.root / item["id"]
        try:
            folder.mkdir()
            copied = folder / source.name
            shutil.copyfile(source, copied)
            worker = Thread(target=self.run, args=(item, copied), daemon=True)
            with self.lock:
                self.save(item)
                self.items[item["id"]] = item
                self.worker = worker
            self.store.append_audit("job_retried", "job", item["id"], {"retry_of": key})
            self.bus.notify()
            worker.start()
            return dict(item)
        except Exception:
            with self.lock:
                if self.active == item["id"]:
                    self.active = None
                if item["id"] in self.items:
                    item.update(
                        status="failed",
                        error="Could not start retry. Check available disk space and retry.",
                    )
                    self.save(item)
                else:
                    shutil.rmtree(folder, ignore_errors=True)
            self.bus.notify()
            raise

    def _resolve_reasoning_config(self, item: dict, folder: Path) -> Path | None:
        profile = item.get("reasoning_profile", "default")
        if profile == "behavior":
            candidate = self.workspace / "configs" / "behavior.toml"
            return candidate if candidate.is_file() else self.reasoning_config
        if profile == "zones":
            zones = self.store.list_zones()
            if zones:
                zone_cfg = folder / "reasoning-zones.toml"
                write_reasoning_toml(zone_cfg, ReasoningSettings(zones=zones))
                return zone_cfg
            return self.reasoning_config
        return self.reasoning_config

    def run(self, item, source):
        folder = self.root / item["id"]
        output = folder / "result.jsonl"
        log_path = folder / "processing.log"
        preview_dir = folder / "frames"
        reasoning_cfg = self._resolve_reasoning_config(item, folder)
        stride_val = item.get("stride", "15")
        device_val = item.get("device") if item.get("device") in {"cpu", "cuda", "auto"} else None
        vehicle_crops = bool(item.get("vehicle_crops", False))
        tracker_val = item.get("tracker") if item.get("tracker") in TRACKERS else "iou"
        det_profile = str(item.get("detector_profile") or "office")
        detector_cfg = DETECTOR_PROFILES.get(det_profile, DETECTOR_PROFILES["office"])
        half_val = bool(item.get("half", False))
        stream_cfg = item.get("stream_capture")
        try:
            if self.warm_worker is not None and not stream_cfg:

                def is_cancelled():
                    with self.lock:
                        return item["status"] == "cancelling"

                req = {
                    "job_id": item["id"],
                    "mode": item["mode"],
                    "source": str(source),
                    "output": str(output),
                    "limit": item["limit"],
                    "stride": stride_val,
                    "auto_stride": stride_val == "auto",
                    "device": device_val,
                    "vehicle_crops": vehicle_crops,
                    "tracker": tracker_val,
                    "detector_config": detector_cfg,
                    "half": half_val,
                    "reasoning_config": str(reasoning_cfg) if reasoning_cfg else None,
                    "preview_dir": str(preview_dir),
                }
                result = self.warm_worker.run_job(
                    req,
                    log_path,
                    is_cancelled=is_cancelled,
                    progress_cb=lambda _: self.bus.notify(),
                )
                if result.get("status") == "cancelled":
                    with self.lock:
                        item["status"] = "cancelled"
                    return
                if result.get("exit_code"):
                    raise RuntimeError(
                        result.get("error")
                        or "Analysis failed. See processing.log in this job's folder."
                    )
            else:
                environment = os.environ.copy()
                environment.setdefault("HF_HOME", str(self.workspace / ".hf_cache"))
                environment.setdefault("YOLO_CONFIG_DIR", str(self.workspace / ".yolo"))
                if stream_cfg:
                    use_auto = stride_val == "auto"
                    numeric_stride = "15" if stride_val == "auto" else str(stride_val)
                    cmd = [
                        sys.executable,
                        "-m",
                        "camera_system.video_cli",
                        *(
                            ["--stream", str(stream_cfg["stream"])]
                            if stream_cfg.get("stream")
                            else ["--camera", str(stream_cfg["camera"])]
                        ),
                        "--output",
                        str(output),
                        "--max-frames",
                        str(item["limit"]),
                        "--stride",
                        numeric_stride,
                        *(["--auto-stride"] if use_auto else []),
                        "--relation-every",
                        "1",
                        "--tracker",
                        tracker_val,
                        *(["--half"] if half_val else []),
                        "--include-preview",
                        "--preview-dir",
                        str(preview_dir),
                        "--analyze-people",
                        "--config",
                        "configs/camera.toml",
                        "--detector-config",
                        detector_cfg,
                        *(["--device", str(device_val)] if device_val else []),
                        *(["--reasoning-config", str(reasoning_cfg)] if reasoning_cfg else []),
                        *(["--live-buffer"] if stream_cfg.get("live_buffer") else []),
                        *(
                            ["--reconnect-attempts", str(int(stream_cfg["reconnect_attempts"]))]
                            if stream_cfg.get("reconnect_attempts")
                            else []
                        ),
                        *(
                            ["--stream-credentials-env", str(stream_cfg["credentials_env"])]
                            if stream_cfg.get("credentials_env")
                            else []
                        ),
                    ]
                else:
                    cmd = command(
                        source,
                        output,
                        item["mode"],
                        item["limit"],
                        reasoning_cfg,
                        stride=stride_val,
                        auto_stride=(stride_val == "auto"),
                        device=device_val,
                        vehicle_crops=vehicle_crops,
                        preview_dir=preview_dir,
                        tracker=tracker_val,
                        detector_config=detector_cfg,
                        half=half_val,
                    )
                with log_path.open("w", encoding="utf-8") as log:
                    process = subprocess.Popen(
                        cmd,
                        cwd=self.workspace,
                        env=environment,
                        stdout=log,
                        stderr=log,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                    )
                    deadline = time.monotonic() + 3600
                    while process.poll() is None:
                        with self.lock:
                            cancelling = item["status"] == "cancelling"
                        if cancelling or time.monotonic() > deadline:
                            if os.name == "nt":
                                subprocess.run(
                                    ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                    stdout=log,
                                    stderr=log,
                                    check=False,
                                )
                            else:
                                process.kill()
                            process.wait()
                            with self.lock:
                                was_cancelling = item["status"] == "cancelling"
                            if was_cancelling:
                                with self.lock:
                                    item["status"] = "cancelled"
                                return
                            raise RuntimeError("Analysis exceeded the one-hour job limit.")
                        try:
                            process.wait(timeout=1)
                        except subprocess.TimeoutExpired:
                            pass
                        self.bus.notify()
                    code = process.returncode
                if code:
                    raise RuntimeError("Analysis failed. See processing.log in this job's folder.")
            rows = read_records(output)
            page = HTML.replace(
                "__DATA__", json.dumps(rows, allow_nan=False).replace("<", "\\u003c")
            )
            (folder / "review.html").write_text(page, encoding="utf-8")
            with self.lock:
                item["status"] = "completed"
        except Exception as exc:
            with self.lock:
                item.update(status="failed", error=str(exc))
        finally:
            with self.lock:
                if self.active == item["id"]:
                    self.active = None
                self.save(item)
            self.prune_storage()
            self.bus.notify()


def _torch_cuda_supported(has_torch: bool, gpu_detected: bool) -> bool:
    """Report whether PyTorch actually supports CUDA on this host without loading torch."""
    if "torch" in sys.modules:
        try:
            return bool(sys.modules["torch"].cuda.is_available())
        except Exception:
            return False
    if not has_torch or not gpu_detected:
        return False
    try:
        spec = importlib.util.find_spec("torch")
    except Exception:
        return False
    if spec and spec.origin:
        version_py = Path(spec.origin).parent / "version.py"
        if version_py.is_file():
            try:
                for raw_line in version_py.read_text(encoding="utf-8").splitlines():
                    line = raw_line.strip()
                    if line == "cuda = None" or (
                        line.startswith("cuda:") and line.endswith("= None")
                    ):
                        return False
            except OSError:
                pass
    return True


def _system_status(jobs: Jobs, workspace: Path, auth_required: bool) -> dict:
    has_torch = importlib.util.find_spec("torch") is not None
    gpu_detected = shutil.which("nvidia-smi") is not None
    hf_cache = Path(os.environ.get("HF_HOME") or (workspace / ".hf_cache"))
    yolo_dir = Path(os.environ.get("YOLO_CONFIG_DIR") or (workspace / ".yolo"))
    detect_cached = (workspace / "yolo11n.pt").is_file() or (yolo_dir / "yolo11n.pt").is_file()
    pose_cached = (
        (workspace / "yolo11n-pose.pt").is_file() or (yolo_dir / "yolo11n-pose.pt").is_file()
    )
    with jobs.lock:
        active_job = jobs.active
        job_count = len(jobs.items)
    return {
        "python_version": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",
        "capabilities": {
            "inference": importlib.util.find_spec("relsgg") is not None,
            "detection": importlib.util.find_spec("ultralytics") is not None,
            "video": importlib.util.find_spec("cv2") is not None,
            "plates": importlib.util.find_spec("fast_alpr") is not None,
            "torch": has_torch,
            "cuda": _torch_cuda_supported(has_torch, gpu_detected),
        },
        "cache": {
            "hf_cache_exists": hf_cache.is_dir(),
            "yolo_detect_weights": detect_cached,
            "yolo_pose_weights": pose_cached,
        },
        "warm_worker": jobs.warm_worker is not None,
        "active_job": active_job,
        "job_count": job_count,
        "workspace_bytes": _dir_bytes(jobs.root),
        "retention_days": jobs.retention_days,
        "max_disk_mb": jobs.max_disk_mb,
        "auth_required": auth_required,
    }


def _merge_verdicts(rows: list[dict], verdicts: dict[str, dict]) -> list[dict]:
    if not verdicts:
        return rows
    merged = []
    for row in rows:
        if row.get("type") != "frame" or not row.get("events"):
            merged.append(row)
            continue
        updated_events = []
        for event in row["events"]:
            copy_event = dict(event)
            eid = copy_event.get("event_id")
            if eid and eid in verdicts:
                saved = verdicts[eid]
                if saved.get("verdict"):
                    copy_event["review_verdict"] = saved["verdict"]
                if saved.get("note"):
                    copy_event["review_note"] = saved["note"]
            updated_events.append(copy_event)
        merged.append({**row, "events": updated_events})
    return merged


def _job_frames_summary(
    job_folder: Path,
    job_id: str,
    limit: int = 120,
    offset: int = 0,
    verdicts: dict[str, dict] | None = None,
) -> dict:
    """Return compact per-frame summaries, boxes, relations, and preview URLs for multi-frame UI."""
    result_file = job_folder / "result.jsonl"
    if not result_file.is_file():
        return {
            "job_id": job_id,
            "session": {},
            "frame_count": 0,
            "total_frames": 0,
            "offset": 0,
            "limit": limit,
            "frames": [],
        }
    try:
        rows = read_records(result_file)
    except (OSError, ValueError):
        return {
            "job_id": job_id,
            "session": {},
            "frame_count": 0,
            "total_frames": 0,
            "offset": 0,
            "limit": limit,
            "frames": [],
        }

    if verdicts:
        rows = _merge_verdicts(rows, verdicts)
    session_info = next((r for r in rows if r.get("type") == "session"), {})
    all_frames = [r for r in rows if r.get("type") == "frame"]
    bounded_limit = max(1, min(600, int(limit)))
    bounded_offset = max(0, int(offset))
    compact_frames = []
    for row in all_frames[bounded_offset : bounded_offset + bounded_limit]:
        preview_path = row.get("preview_path")
        if isinstance(preview_path, str) and re.fullmatch(
            r"(frame-\d+|image-0)\.jpg", preview_path
        ):
            preview_url = f"/jobs/{job_id}/frames/{preview_path}"
        elif isinstance(row.get("preview_data_url"), str) and re.fullmatch(
            r"data:image/jpeg;base64,[A-Za-z0-9+/=]+", row["preview_data_url"]
        ):
            preview_url = row["preview_data_url"]
        else:
            preview_url = None
        regions = [
            {
                "id": reg.get("id"),
                "track_id": reg.get("track_id"),
                "label": reg.get("label"),
                "box": reg.get("box"),
                "detection_score": reg.get("detection_score"),
            }
            for reg in row.get("regions", [])
            if isinstance(reg, dict)
        ]
        person_summary = [
            {
                k: v
                for k, v in p.items()
                if k not in {"keypoints", "keypoint_scores"}
            }
            for p in row.get("person_analysis", [])
            if isinstance(p, dict)
        ]
        compact_frames.append(
            {
                "frame_index": row.get("frame_index", 0),
                "frame_id": row.get("frame_id"),
                "timestamp_seconds": row.get("timestamp_seconds"),
                "image_size": row.get("image_size"),
                "preview_url": preview_url,
                "regions": regions,
                "relations": row.get("relations", []),
                "confirmed_relations": row.get("confirmed_relations", []),
                "events": row.get("events", []),
                "zones": row.get("zones", []),
                "behavior_observations": row.get("behavior_observations", []),
                "person_analysis": person_summary,
                "plates": row.get("plates", []),
            }
        )
    return {
        "job_id": job_id,
        "session": session_info,
        "frame_count": len(all_frames),
        "total_frames": len(all_frames),
        "offset": bounded_offset,
        "limit": bounded_limit,
        "frames": compact_frames,
    }


def _auth_gate_html(auth_error: bool = False) -> bytes:
    err_msg = "Invalid workspace token. Check your environment token and try again." if auth_error else ""
    page = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fieldnote · Workspace Sign In</title>
<style>
  :root{{color-scheme:dark;--bg:#06070a;--card:#10141c;--ink:#f4f6f9;--muted:#9ca3af;--accent:#d4ff47;--line:rgba(255,255,255,.1)}}
  *{{box-sizing:border-box}}
  body{{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:radial-gradient(60% 50% at 25% 15%,rgba(56,189,248,.12),transparent 70%),var(--bg);color:var(--ink);font:14px/1.55 "Segoe UI",Arial,sans-serif}}
  .card{{width:min(420px,100%);background:var(--card);border:1px solid var(--line);border-radius:16px;padding:28px;box-shadow:0 24px 60px rgba(0,0,0,.7)}}
  .eyebrow{{font:600 10px/1.4 ui-monospace,monospace;letter-spacing:1.8px;color:#38bdf8;text-transform:uppercase}}
  h1{{margin:8px 0 6px;font-size:24px;letter-spacing:-.5px}}
  p{{color:var(--muted);margin:0 0 18px}}
  label{{display:grid;gap:6px;font-size:12.5px;color:var(--muted)}}
  input{{width:100%;padding:11px 12px;border-radius:9px;border:1px solid var(--line);background:#07090e;color:var(--ink);font:14px ui-monospace,monospace}}
  button{{margin-top:14px;width:100%;padding:11px 16px;border-radius:9px;border:0;background:var(--accent);color:#06070a;font-weight:700;cursor:pointer}}
  .err{{margin-top:12px;color:#ff7a6b;font-size:12.5px;min-height:18px}}
</style>
</head>
<body>
  <main class="card">
    <span class="eyebrow">FIELDNOTE WORKSPACE AUTHENTICATION</span>
    <h1>Unlock Local Studio</h1>
    <p>Enter the configured <code>FIELDNOTE_AUTH_TOKEN</code> to start an HttpOnly browser session.</p>
    <form id="auth-form">
      <label>Workspace Access Token
        <input id="auth-token" type="password" autocomplete="current-password" required autofocus placeholder="Enter token">
      </label>
      <button type="submit">Unlock Workspace ↗</button>
      <p id="auth-err" class="err" role="status">{err_msg}</p>
    </form>
  </main>
  <script>
    'use strict';
    document.getElementById('auth-form').addEventListener('submit', async evt => {{
      evt.preventDefault();
      const errEl = document.getElementById('auth-err');
      errEl.textContent = 'Verifying token…';
      try {{
        const res = await fetch('/api/auth/session', {{
          method: 'POST',
          headers: {{'Content-Type': 'application/json'}},
          body: JSON.stringify({{token: document.getElementById('auth-token').value}}),
        }});
        const data = await res.json().catch(() => ({{}}));
        if (!res.ok) {{ errEl.textContent = data.error || 'Authentication failed.'; return; }}
        location.replace(location.pathname === '/login' ? '/' : location.pathname + location.hash);
      }} catch {{
        errEl.textContent = 'Could not reach workspace server.';
      }}
    }});
  </script>
</body>
</html>
"""
    return page.encode("utf-8")


def _render_demo_frame_thumbnails(rows: list[dict], frames_dir: Path) -> list[dict]:
    """Render synthetic 300x300 JPEG frame previews matching make_demo() coordinates."""
    frames_dir.mkdir(parents=True, exist_ok=True)
    rendered: list[dict] = []
    for row in rows:
        copy = dict(row)
        if copy.get("type") == "frame":
            idx = int(copy.get("frame_index", 0))
            ts = float(copy.get("timestamp_seconds", 0.0))
            img = Image.new("RGB", (300, 300), (14, 22, 20))
            draw = ImageDraw.Draw(img)
            for g in range(0, 300, 30):
                draw.line([(g, 0), (g, 300)], fill=(24, 38, 33), width=1)
                draw.line([(0, g), (300, g)], fill=(24, 38, 33), width=1)
            for reg in copy.get("regions", []):
                x1, y1, x2, y2 = [int(v * 3) for v in reg["box"]]
                lbl = reg.get("label", "object")
                color = (212, 255, 71) if lbl == "person" else (56, 189, 248)
                fill = (42, 56, 22) if lbl == "person" else (18, 52, 68)
                draw.rectangle([x1, y1, x2, y2], fill=fill, outline=color, width=3)
            ev_count = len(copy.get("events", []))
            draw.text((10, 10), f"SYNTHETIC DEMO #{idx:02d} t={ts:.0f}s", fill=(180, 210, 198))
            if ev_count:
                draw.rectangle([6, 266, 294, 294], fill=(95, 45, 18), outline=(255, 190, 85), width=2)
                draw.text((14, 274), "ALERT: POSSIBLE UNATTENDED BAG", fill=(255, 220, 140))
            fname = f"frame-{idx}.jpg"
            img.save(frames_dir / fname, format="JPEG", quality=85)
            copy["preview_path"] = fname
        rendered.append(copy)
    return rendered


def _job_integrity_payload(jobs: Jobs, job_id: str, item: dict | None) -> dict:
    """Compute independent Content Credentials, live Media SHA-256, and Audit Chain status."""
    folder = jobs.root / job_id
    expected = item.get("source_sha256") if item else None
    orig_name = str(item.get("original_filename") or "").lower() if item else ""
    fallback_ok = bool(item and orig_name.endswith((".json", ".jsonl")))
    media_hash = verify_media_hash(folder, expected, fallback_to_result=fallback_ok)
    sources = [folder / f"input{ext}" for ext in EXTENSIONS]
    existing = [p for p in sources if p.is_file()]
    if len(existing) == 1:
        creds = inspect_content_credentials(existing[0])
    else:
        creds = inspect_content_credentials(folder / "__missing_source__")
        creds["summary"] = (
            "No binary source media file attached (synthetic JSONL/preview only)."
            if item and (folder / "result.jsonl").is_file()
            else "Source media unavailable for Content Credentials inspection."
        )
    chain_valid, chain_count = jobs.store.verify_audit_chain()
    return {
        "job_id": job_id,
        "media_hash": media_hash,
        "content_credentials": creds,
        "audit_chain": {
            "status": "verified" if chain_valid else "invalid",
            "valid": chain_valid,
            "entries": chain_count,
            "summary": (
                f"Hash-chained audit ledger verified ({chain_count} entries)."
                if chain_valid
                else f"Audit ledger chain verification failed ({chain_count} entries)."
            ),
        },
    }


def _build_case_zip(
    jobs: Jobs,
    case: dict,
    case_jobs: list[dict],
    verdicts_by_job: dict[str, dict],
    bookmarks: list[dict],
    entities: list[dict],
    case_audit: list[dict],
    chain_valid: bool,
    chain_count: int,
    *,
    notes: list[dict] | None = None,
    places: list[dict] | None = None,
    integrity_by_job: dict[str, dict] | None = None,
    selected_finding_ids: set[str] | list[str] | None = None,
) -> bytes:
    """Create an in-memory forensic ZIP archive with SHA-256 manifest."""
    notes_list = notes or []
    places_list = places or []
    integrity_map = integrity_by_job or {}
    report_html = render_case_report_html(
        case,
        case_jobs,
        verdicts_by_job,
        bookmarks,
        entities,
        case_audit,
        chain_valid,
        chain_count,
        notes=notes_list,
        places=places_list,
        integrity_by_job=integrity_map,
        selected_finding_ids=selected_finding_ids,
    ).encode("utf-8")
    bundle_files: list[tuple[str, bytes]] = [
        ("report.html", report_html),
        ("audit-log.json", json.dumps(case_audit, indent=2, allow_nan=False).encode("utf-8")),
        (
            "case-metadata.json",
            json.dumps(
                {
                    "case": case,
                    "jobs": case_jobs,
                    "bookmarks": bookmarks,
                    "notes": notes_list,
                    "places": places_list,
                    "integrity_by_job": integrity_map,
                    "entities": entities,
                },
                indent=2,
                allow_nan=False,
            ).encode("utf-8"),
        ),
    ]
    for job in case_jobs:
        jid = job["id"]
        res_path = jobs.root / jid / "result.jsonl"
        if res_path.is_file():
            bundle_files.append((f"jobs/{jid}/result.jsonl", res_path.read_bytes()))
    seen_frames: set[str] = set()
    for bm in bookmarks:
        jid = str(bm["job_id"])
        fidx = int(bm["frame_index"])
        for candidate in (f"frame-{fidx}.jpg", "image-0.jpg"):
            fpath = jobs.root / jid / "frames" / candidate
            arcname = f"frames/{jid}/{candidate}"
            if fpath.is_file() and arcname not in seen_frames:
                seen_frames.add(arcname)
                bundle_files.append((arcname, fpath.read_bytes()))
    manifest = {
        "schema_version": 1,
        "exported_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "case_id": case["id"],
        "case_number": case["case_number"],
        "audit_chain_valid": chain_valid,
        "audit_chain_entries": chain_count,
        "files": [
            {
                "path": arcname,
                "bytes": len(raw),
                "sha256": hashlib.sha256(raw).hexdigest(),
            }
            for arcname, raw in bundle_files
        ],
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, raw in bundle_files:
            zf.writestr(arcname, raw)
        zf.writestr("case-manifest.json", json.dumps(manifest, indent=2, allow_nan=False))
    return buf.getvalue()


def make_app(
    root,
    workspace,
    port=8780,
    reasoning_config=None,
    *,
    host: str = "127.0.0.1",
    auth_token: str | None = None,
    warm_worker: bool = False,
    strict_uploads: bool = False,
    retention_days: float | None = None,
    max_disk_mb: float | None = None,
):
    if host not in LOOPBACK_HOSTS and not auth_token:
        raise ValueError("Non-loopback binding requires an auth token (--auth-token-env).")
    jobs = Jobs(
        root,
        workspace,
        reasoning_config,
        warm_worker=warm_worker,
        retention_days=retention_days,
        max_disk_mb=max_disk_mb,
    )
    home = files("camera_system").joinpath("templates/workspace.html").read_bytes()
    loopback_only = host in LOOPBACK_HOSTS

    class Handler(BaseHTTPRequestHandler):
        def _query_token(self) -> str:
            return parse_qs(urlsplit(self.path).query).get("token", [""])[0]

        def _extract_token(self) -> tuple[str, str]:
            auth = self.headers.get("Authorization", "")
            if auth.lower().startswith("bearer "):
                return auth[7:].strip(), "header"
            token = self.headers.get("X-Fieldnote-Token")
            if token:
                return token.strip(), "header"
            cookie_hdr = self.headers.get("Cookie", "")
            if cookie_hdr:
                cookie = SimpleCookie()
                try:
                    cookie.load(cookie_hdr)
                except Exception:
                    pass
                if "fieldnote_token" in cookie:
                    return cookie["fieldnote_token"].value, "cookie"
                for part in cookie_hdr.split(";"):
                    k, _, v = part.strip().partition("=")
                    if k == "fieldnote_token" and v:
                        return v.strip().strip('"'), "cookie"
            query_token = self._query_token()
            if query_token:
                return query_token, "query"
            return "", "none"

        def local(self, write=False, *, check_token: bool = True):
            hdr_host = self.headers.get("Host")
            if not hdr_host:
                return False
            token_source = "none"
            supplied = ""
            if auth_token:
                supplied, token_source = self._extract_token()
            if loopback_only:
                allowed = {
                    f"127.0.0.1:{self.server.server_port}",
                    f"localhost:{self.server.server_port}",
                    f"[::1]:{self.server.server_port}",
                }
                if hdr_host not in allowed:
                    return False
                if write and self.headers.get("Origin") != f"http://{hdr_host}":
                    return False
            else:
                if write:
                    origin = self.headers.get("Origin")
                    allowed_origins = {f"http://{hdr_host}", f"https://{hdr_host}"}
                    if origin:
                        if origin not in allowed_origins:
                            return False
                    elif auth_token and check_token and token_source == "cookie":
                        return False
            if auth_token and check_token:
                if not supplied or not hmac.compare_digest(supplied.encode(), auth_token.encode()):
                    return False
            return True

        def respond(
            self,
            status,
            data,
            content_type="application/json",
            *,
            cache_control: str = "no-store",
            extra_headers: dict[str, str] | None = None,
        ):
            body = data if isinstance(data, bytes) else json.dumps(data).encode()
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", cache_control)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            if content_type.startswith("text/html"):
                self.send_header("Content-Security-Policy", CSP_POLICY)
            if extra_headers:
                for hdr_k, hdr_v in extra_headers.items():
                    self.send_header(hdr_k, hdr_v)
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True

        def _read_json_body(self, max_bytes: int = 262144):
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get("Transfer-Encoding") or not 0 < length <= max_bytes:
                raise ValueError(f"Expected JSON body between 1 byte and {max_bytes} bytes.")
            if self.headers.get_content_type() != "application/json":
                raise ValueError("Expected application/json content type.")
            return json.loads(self.rfile.read(length))

        def _serve_ranged_file(
            self, source: Path, content_type: str, head_only: bool = False, cache_control: str = "no-store"
        ):
            size = source.stat().st_size
            requested = self.headers.get("Range")
            if size == 0:
                if requested:
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */0")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                start, end = 0, -1
            else:
                start, end = 0, size - 1
                if requested:
                    match = re.fullmatch(r"bytes=(\d{0,20})-(\d{0,20})", requested)
                    if not match or not any(match.groups()):
                        if head_only:
                            self.send_response(400)
                            self.send_header("Content-Length", "0")
                            self.end_headers()
                            return
                        return self.respond(400, {"error": "Expected a single byte range"})
                    first, last = match.groups()
                    if first:
                        start = int(first)
                        end = min(int(last), end) if last else end
                    else:
                        start = max(0, size - int(last))
                if start > end or start >= size:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
            content_length = 0 if size == 0 else end - start + 1
            self.send_response(206 if requested else 200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(content_length))
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Cache-Control", cache_control)
            self.send_header("X-Content-Type-Options", "nosniff")
            if requested:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.end_headers()
            if head_only or content_length == 0:
                return
            try:
                with source.open("rb") as stream:
                    stream.seek(start)
                    remaining = content_length
                    while remaining:
                        chunk = stream.read(min(1024 * 1024, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def serve_media(self, key, head_only=False):
            sources = jobs.media_sources(key)
            if len(sources) != 1:
                if head_only:
                    self.send_response(404)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                return self.respond(404, {"error": "Saved media is unavailable"})
            source = sources[0]
            mime = {
                ".mp4": "video/mp4",
                ".mov": "video/quicktime",
                ".webm": "video/webm",
                ".avi": "video/x-msvideo",
                ".mkv": "video/x-matroska",
                ".jpg": "image/jpeg",
                ".jpeg": "image/jpeg",
                ".png": "image/png",
            }
            return self._serve_ranged_file(source, mime[source.suffix], head_only=head_only)

        def _serve_sse(self):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.end_headers()
            with jobs.bus.cond:
                seq = jobs.bus.seq
            send_snapshot = True
            try:
                while True:
                    if send_snapshot:
                        payload = json.dumps(jobs.snapshot(), allow_nan=False)
                        msg = f"event: jobs\ndata: {payload}\n\n".encode("utf-8")
                        self.wfile.write(msg)
                        self.wfile.flush()
                    new_seq, closed = jobs.bus.wait(seq, timeout=15.0)
                    if closed:
                        break
                    if new_seq == seq:
                        self.wfile.write(b": heartbeat\n\n")
                        self.wfile.flush()
                        send_snapshot = False
                    else:
                        seq = new_seq
                        send_snapshot = True
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            self.close_connection = True

        def do_HEAD(self):
            if not self.local():
                self.send_response(403)
                self.end_headers()
                return
            path = urlsplit(self.path).path
            if path == "/favicon.ico":
                self.send_response(204)
                self.end_headers()
                return
            media = re.fullmatch(r"/jobs/([a-f0-9]{32})/media", path)
            if media:
                return self.serve_media(media[1], head_only=True)
            if path == "/assets/sample/sample-clip.mp4":
                tpl = files("camera_system").joinpath("templates", "sample/sample-clip.mp4")
                if tpl.is_file():
                    with as_file(tpl) as fs_path:
                        return self._serve_ranged_file(
                            fs_path, "video/mp4", head_only=True, cache_control="public, max-age=3600"
                        )
            self.send_response(404)
            self.end_headers()

        def do_GET(self):
            if not self.local(check_token=False):
                return self.respond(403, {"error": "Local access only"})
            try:
                parsed = urlsplit(self.path)
                path = parsed.path
                workspace_paths = {
                    "/",
                    "/home",
                    "/overview",
                    "/features",
                    "/open",
                    "/review",
                    "/notes",
                    "/origin",
                    "/places",
                    "/report",
                    "/dashboard",
                    "/multiframe",
                    "/cases",
                    "/search",
                    "/analyze",
                    "/workspace",
                    "/history",
                    "/demo",
                    "/docs",
                    "/questions",
                    "/login",
                }
                if auth_token:
                    q_token = self._query_token()
                    if path in workspace_paths:
                        if q_token:
                            if hmac.compare_digest(q_token.encode(), auth_token.encode()):
                                return self.respond(
                                    303,
                                    b"",
                                    "text/plain; charset=utf-8",
                                    extra_headers={
                                        "Location": "/" if path == "/login" else path,
                                        "Set-Cookie": (
                                            f"fieldnote_token={auth_token}; Path=/; HttpOnly; SameSite=Lax"
                                        ),
                                    },
                                )
                            return self.respond(403, {"error": "Local access only"})
                        supplied, _ = self._extract_token()
                        if not supplied or not hmac.compare_digest(supplied.encode(), auth_token.encode()):
                            return self.respond(
                                200 if path == "/login" else 401,
                                _auth_gate_html(auth_error=bool(supplied)),
                                "text/html; charset=utf-8",
                            )
                    else:
                        supplied, _ = self._extract_token()
                        if not supplied or not hmac.compare_digest(supplied.encode(), auth_token.encode()):
                            return self.respond(403, {"error": "Local access only"})
                if path == "/favicon.ico":
                    self.send_response(204)
                    self.end_headers()
                    return
                if path in workspace_paths:
                    return self.respond(200, home, "text/html; charset=utf-8")
                if path == "/assets/sample/sample-clip.mp4":
                    tpl = files("camera_system").joinpath("templates", "sample/sample-clip.mp4")
                    if not tpl.is_file():
                        return self.respond(404, {"error": "Sample video not found"})
                    with as_file(tpl) as fs_path:
                        return self._serve_ranged_file(
                            fs_path, "video/mp4", head_only=False, cache_control="public, max-age=3600"
                        )
                assets = {
                    "/assets/workspace.css": ("workspace.css", "text/css; charset=utf-8", "public, max-age=3600"),
                    "/assets/workspace.js": ("workspace.js", "text/javascript; charset=utf-8", "public, max-age=3600"),
                    "/assets/analyzer.js": ("analyzer.js", "text/javascript; charset=utf-8", "public, max-age=3600"),
                    "/assets/provenance.js": ("provenance.js", "text/javascript; charset=utf-8", "public, max-age=3600"),
                    "/assets/hairline-figure.js": (
                        "hairline-figure.js",
                        "text/javascript; charset=utf-8",
                        "public, max-age=3600",
                    ),
                    "/assets/gsap.min.js": ("gsap.min.js", "text/javascript; charset=utf-8", "public, max-age=3600"),
                    "/assets/ScrollTrigger.min.js": (
                        "ScrollTrigger.min.js",
                        "text/javascript; charset=utf-8",
                        "public, max-age=3600",
                    ),
                    "/assets/three.min.js": ("three.min.js", "text/javascript; charset=utf-8", "public, max-age=3600"),
                    "/assets/demo-horse.jpg": ("demo-horse.jpg", "image/jpeg", "public, max-age=3600"),
                    "/assets/demo-result.json": ("demo-result.json", "application/json", "no-store"),
                    "/assets/sample/sample-evidence.jsonl": (
                        "sample/sample-evidence.jsonl",
                        "application/x-ndjson; charset=utf-8",
                        "public, max-age=3600",
                    ),
                    "/assets/sample/sample-manifest.json": (
                        "sample/sample-manifest.json",
                        "application/json",
                        "no-store",
                    ),
                    "/assets/sample/place-candidate-a.jpg": (
                        "sample/place-candidate-a.jpg",
                        "image/jpeg",
                        "public, max-age=3600",
                    ),
                    "/assets/sample/place-candidate-b.jpg": (
                        "sample/place-candidate-b.jpg",
                        "image/jpeg",
                        "public, max-age=3600",
                    ),
                    "/assets/sample/sample-c2pa-invalid.jpg": (
                        "sample/sample-c2pa-invalid.jpg",
                        "image/jpeg",
                        "public, max-age=3600",
                    ),
                }
                if path in assets:
                    name, content_type, cache_ctrl = assets[path]
                    tpl = files("camera_system").joinpath("templates", name)
                    if not tpl.is_file():
                        return self.respond(404, {"error": "Asset not found"})
                    return self.respond(200, tpl.read_bytes(), content_type, cache_control=cache_ctrl)
                if path == "/api/jobs":
                    return self.respond(200, jobs.snapshot())
                job_get = re.fullmatch(r"/api/jobs/([a-f0-9]{32})", path)
                if job_get:
                    found = jobs.get_one(job_get[1])
                    if found is None:
                        return self.respond(404, {"error": "Analysis not found"})
                    return self.respond(200, found)
                frames_sum = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/frames-summary", path)
                if frames_sum:
                    jid = frames_sum[1]
                    with jobs.lock:
                        exists = jid in jobs.items
                    if not exists:
                        return self.respond(404, {"error": "Analysis not found"})
                    qs = parse_qs(parsed.query)
                    try:
                        lim = int(qs.get("limit", ["120"])[0])
                        off = int(qs.get("offset", ["0"])[0])
                    except ValueError:
                        return self.respond(400, {"error": "limit and offset must be integers"})
                    return self.respond(
                        200,
                        _job_frames_summary(
                            jobs.root / jid,
                            jid,
                            limit=lim,
                            offset=off,
                            verdicts=jobs.store.get_verdicts(jid),
                        ),
                    )
                if path == "/api/events":
                    return self._serve_sse()
                if path == "/api/system/status":
                    return self.respond(200, _system_status(jobs, workspace, bool(auth_token)))
                if path == "/api/zones":
                    return self.respond(200, {"zones": jobs.store.list_zones()})
                if path == "/api/cases":
                    with jobs.lock:
                        snapshot_jobs = list(jobs.items.values())
                    bm_counts = jobs.store.bookmark_counts_by_case()
                    enriched = []
                    for case in jobs.store.list_cases():
                        cid = case["id"]
                        enriched.append(
                            {
                                **case,
                                "job_count": sum(1 for j in snapshot_jobs if j.get("case_id") == cid),
                                "bookmark_count": bm_counts.get(cid, 0),
                            }
                        )
                    return self.respond(200, {"cases": enriched})
                case_detail = re.fullmatch(r"/api/cases/([A-Za-z0-9_-]{1,40})", path)
                if case_detail:
                    cid = case_detail[1]
                    case = jobs.store.get_case(cid)
                    if case is None:
                        return self.respond(404, {"error": "Case not found"})
                    case_jobs = [j for j in jobs.snapshot() if j.get("case_id") == cid]
                    integrity_by_job = {
                        j["id"]: _job_integrity_payload(jobs, j["id"], j) for j in case_jobs
                    }
                    return self.respond(
                        200,
                        {
                            "case": case,
                            "jobs": case_jobs,
                            "bookmarks": jobs.store.list_bookmarks(case_id=cid),
                            "notes": jobs.store.list_notes(case_id=cid),
                            "places": jobs.store.list_places(case_id=cid),
                            "integrity_by_job": integrity_by_job,
                            "entities": jobs.store.list_entities(cid),
                        },
                    )
                case_report = re.fullmatch(r"/cases/([A-Za-z0-9_-]{1,40})/report", path)
                if case_report:
                    cid = case_report[1]
                    case = jobs.store.get_case(cid)
                    if case is None:
                        return self.respond(404, {"error": "Case not found"})
                    qs = parse_qs(parsed.query)
                    inc_raw = qs.get("include_findings", [""])[0].strip()
                    selected_ids = {s.strip() for s in inc_raw.split(",") if s.strip()} if inc_raw else None
                    case_jobs = [j for j in jobs.snapshot() if j.get("case_id") == cid]
                    verdicts_by_job = {j["id"]: jobs.store.get_verdicts(j["id"]) for j in case_jobs}
                    bookmarks = [
                        bm
                        for bm in jobs.store.list_bookmarks(case_id=cid)
                        if bm["job_id"] in verdicts_by_job
                    ]
                    notes = jobs.store.list_notes(case_id=cid)
                    places = jobs.store.list_places(case_id=cid)
                    entities = jobs.store.list_entities(cid)
                    for entity in entities:
                        entity["linked_tracks"] = [
                            track
                            for track in entity["linked_tracks"]
                            if track["job_id"] in verdicts_by_job
                        ]
                    integrity_by_job = {
                        j["id"]: _job_integrity_payload(jobs, j["id"], j) for j in case_jobs
                    }
                    jobs.store.append_audit("report_exported", "case", cid, {"job_count": len(case_jobs)})
                    chain_valid, chain_count = jobs.store.verify_audit_chain()
                    case_audit = jobs.store.list_audit(limit=500, case_id=cid)
                    media_status = {
                        j["id"]: verify_media(jobs.media_sources(j["id"]), j.get("source_sha256"))
                        for j in case_jobs
                    }
                    report_html = render_case_report_html(
                        case,
                        case_jobs,
                        verdicts_by_job,
                        bookmarks,
                        entities,
                        case_audit,
                        chain_valid,
                        chain_count,
                        media_status,
                        notes=notes,
                        places=places,
                        integrity_by_job=integrity_by_job,
                        selected_finding_ids=selected_ids,
                    )
                    return self.respond(200, report_html.encode("utf-8"), "text/html; charset=utf-8")
                case_zip = re.fullmatch(r"/cases/([A-Za-z0-9_-]{1,40})/export\.zip", path)
                if case_zip:
                    cid = case_zip[1]
                    case = jobs.store.get_case(cid)
                    if case is None:
                        return self.respond(404, {"error": "Case not found"})
                    qs = parse_qs(parsed.query)
                    inc_raw = qs.get("include_findings", [""])[0].strip()
                    selected_ids = {s.strip() for s in inc_raw.split(",") if s.strip()} if inc_raw else None
                    case_jobs = [j for j in jobs.snapshot() if j.get("case_id") == cid]
                    verdicts_by_job = {j["id"]: jobs.store.get_verdicts(j["id"]) for j in case_jobs}
                    bookmarks = [
                        bm
                        for bm in jobs.store.list_bookmarks(case_id=cid)
                        if bm["job_id"] in verdicts_by_job
                    ]
                    notes = jobs.store.list_notes(case_id=cid)
                    places = jobs.store.list_places(case_id=cid)
                    entities = jobs.store.list_entities(cid)
                    for entity in entities:
                        entity["linked_tracks"] = [
                            track
                            for track in entity["linked_tracks"]
                            if track["job_id"] in verdicts_by_job
                        ]
                    integrity_by_job = {
                        j["id"]: _job_integrity_payload(jobs, j["id"], j) for j in case_jobs
                    }
                    jobs.store.append_audit(
                        "case_bundle_exported", "case", cid, {"job_count": len(case_jobs)}
                    )
                    chain_valid, chain_count = jobs.store.verify_audit_chain()
                    case_audit = jobs.store.list_audit(limit=500, case_id=cid)
                    zip_bytes = _build_case_zip(
                        jobs,
                        case,
                        case_jobs,
                        verdicts_by_job,
                        bookmarks,
                        entities,
                        case_audit,
                        chain_valid,
                        chain_count,
                        notes=notes,
                        places=places,
                        integrity_by_job=integrity_by_job,
                        selected_finding_ids=selected_ids,
                    )
                    safe_num = re.sub(r"[^A-Za-z0-9_-]+", "_", case["case_number"]).strip("_") or cid
                    return self.respond(
                        200,
                        zip_bytes,
                        "application/zip",
                        extra_headers={
                            "Content-Disposition": f'attachment; filename="fieldnote-{safe_num}.zip"'
                        },
                    )
                job_integrity = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/integrity", path)
                if job_integrity:
                    jid = job_integrity[1]
                    found = jobs.get_one(jid)
                    if found is None and not (jobs.root / jid / "result.jsonl").is_file():
                        return self.respond(404, {"error": "Analysis not found"})
                    return self.respond(200, _job_integrity_payload(jobs, jid, found))
                job_notes = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/notes", path)
                if job_notes:
                    return self.respond(200, {"notes": jobs.store.list_notes(job_id=job_notes[1])})
                case_notes = re.fullmatch(r"/api/cases/([A-Za-z0-9_-]{1,40})/notes", path)
                if case_notes:
                    return self.respond(200, {"notes": jobs.store.list_notes(case_id=case_notes[1])})
                job_places = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/places", path)
                if job_places:
                    return self.respond(200, {"places": jobs.store.list_places(job_id=job_places[1])})
                case_places = re.fullmatch(r"/api/cases/([A-Za-z0-9_-]{1,40})/places", path)
                if case_places:
                    return self.respond(200, {"places": jobs.store.list_places(case_id=case_places[1])})
                job_bms = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/bookmarks", path)
                if job_bms:
                    return self.respond(200, {"bookmarks": jobs.store.list_bookmarks(job_id=job_bms[1])})
                case_bms = re.fullmatch(r"/api/cases/([A-Za-z0-9_-]{1,40})/bookmarks", path)
                if case_bms:
                    return self.respond(
                        200, {"bookmarks": jobs.store.list_bookmarks(case_id=case_bms[1])}
                    )
                case_ents = re.fullmatch(r"/api/cases/([A-Za-z0-9_-]{1,40})/entities", path)
                if case_ents:
                    return self.respond(200, {"entities": jobs.store.list_entities(case_ents[1])})
                if path == "/api/search":
                    qs = parse_qs(parsed.query)
                    with jobs.lock:
                        snapshot_jobs = list(jobs.items.values())
                    lim = 100
                    if "limit" in qs:
                        try:
                            lim = int(qs["limit"][0])
                        except ValueError:
                            lim = 100
                    hits = search_evidence(
                        jobs.root,
                        snapshot_jobs,
                        query=qs.get("q", [""])[0],
                        case_id=qs.get("case_id", [""])[0] or None,
                        object_label=qs.get("label", [""])[0] or None,
                        color=qs.get("color", [""])[0] or None,
                        plate=qs.get("plate", [""])[0] or None,
                        event_type=qs.get("event_type", [""])[0] or None,
                        limit=lim,
                    )
                    return self.respond(200, {"results": hits})
                if path == "/api/audit":
                    valid, count = jobs.store.verify_audit_chain()
                    qs = parse_qs(parsed.query)
                    lim = 100
                    if "limit" in qs:
                        try:
                            lim = int(qs["limit"][0])
                        except ValueError:
                            lim = 100
                    return self.respond(
                        200,
                        {
                            "chain_valid": valid,
                            "chain_count": count,
                            "entries": jobs.store.list_audit(limit=lim),
                        },
                    )
                verdicts_match = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/verdicts", path)
                if verdicts_match:
                    return self.respond(200, {"verdicts": jobs.store.get_verdicts(verdicts_match[1])})
                evals_match = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/evaluations", path)
                if evals_match:
                    return self.respond(
                        200, {"evaluations": jobs.store.list_evaluations(evals_match[1])}
                    )
                ann_match = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/annotations", path)
                if ann_match:
                    key = ann_match[1]
                    saved = jobs.store.get_annotation(key)
                    if saved is not None:
                        return self.respond(200, saved)
                    result_file = jobs.root / key / "result.jsonl"
                    if not result_file.is_file():
                        return self.respond(404, {"error": "Saved results are unavailable"})
                    try:
                        rows = read_records(result_file)
                        return self.respond(200, annotation_template(rows))
                    except (OSError, ValueError) as exc:
                        return self.respond(409, {"error": str(exc)})
                frame_match = re.fullmatch(
                    r"/jobs/([a-f0-9]{32})/frames/(frame-\d+\.jpg|image-0\.jpg)", path
                )
                if frame_match:
                    key, filename = frame_match.groups()
                    target = jobs.root / key / "frames" / filename
                    if target.is_file():
                        return self.respond(
                            200,
                            target.read_bytes(),
                            "image/jpeg",
                            cache_control="public, max-age=3600",
                        )
                    return self.respond(404, {"error": "Frame thumbnail is unavailable"})
                media = re.fullmatch(r"/jobs/([a-f0-9]{32})/media", path)
                if media:
                    return self.serve_media(media[1], head_only=False)
                match = re.fullmatch(r"/jobs/([a-f0-9]{32})/(review|result|log)", path)
                if match:
                    key, kind = match.groups()
                    if kind == "review":
                        result_file = jobs.root / key / "result.jsonl"
                        if result_file.is_file():
                            try:
                                rows = read_records(result_file)
                            except (OSError, ValueError):
                                return self.respond(
                                    409, {"error": "Saved results are unavailable or invalid"}
                                )
                            rows = _merge_verdicts(rows, jobs.store.get_verdicts(key))
                            try:
                                encoded_rows = json.dumps(rows, allow_nan=False).replace("<", "\\u003c")
                            except ValueError:
                                return self.respond(
                                    409, {"error": "Saved results contain invalid numeric values"}
                                )
                            page = HTML.replace("__DATA__", encoded_rows)
                            return self.respond(200, page.encode("utf-8"), "text/html; charset=utf-8")
                    name = {
                        "review": "review.html",
                        "result": "result.jsonl",
                        "log": "processing.log",
                    }[kind]
                    target = jobs.root / key / name
                    if target.is_file():
                        return self.respond(
                            200,
                            target.read_bytes(),
                            {
                                "review": "text/html; charset=utf-8",
                                "result": "application/x-ndjson",
                                "log": "text/plain; charset=utf-8",
                            }[kind],
                        )
                self.respond(404, {"error": "Not found"})
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except (ValueError, TypeError) as exc:
                self.close_connection = True
                self.respond(400, {"error": str(exc)})
            except OSError:
                self.close_connection = True
                self.respond(400, {"error": "Local file or connection error while processing request."})

        def do_DELETE(self):
            if not self.local(write=True):
                self.close_connection = True
                return self.respond(403, {"error": "Same-origin local access required"})
            try:
                path = urlsplit(self.path).path
                job_match = re.fullmatch(r"/api/jobs/([a-f0-9]{32})", path)
                if job_match:
                    key = job_match[1]
                    try:
                        freed = jobs.delete(key)
                        return self.respond(200, {"deleted": key, "freed_bytes": freed})
                    except KeyError:
                        return self.respond(404, {"error": "Analysis not found"})
                    except ValueError as exc:
                        return self.respond(409, {"error": str(exc)})
                    except OSError:
                        return self.respond(500, {"error": "Could not remove saved analysis files"})
                case_del = re.fullmatch(r"/api/cases/([A-Za-z0-9_-]{1,40})", path)
                if case_del:
                    cid = case_del[1]
                    with jobs.lock:
                        if not jobs.store.delete_case(cid):
                            return self.respond(404, {"error": "Case not found"})
                        for item in jobs.items.values():
                            if item.get("case_id") == cid:
                                item["case_id"] = None
                                jobs.save(item)
                        jobs.store.append_audit("case_deleted", "case", cid)
                    jobs.bus.notify()
                    return self.respond(200, {"deleted": cid})
                bm_del = re.fullmatch(r"/api/bookmarks/(\d{1,12})", path)
                if bm_del:
                    bid = int(bm_del[1])
                    if jobs.store.delete_bookmark(bid):
                        jobs.store.append_audit("bookmark_deleted", "bookmark", str(bid))
                        return self.respond(200, {"deleted": bid})
                    return self.respond(404, {"error": "Bookmark not found"})
                ent_del = re.fullmatch(r"/api/entities/(\d{1,12})", path)
                if ent_del:
                    eid = int(ent_del[1])
                    if jobs.store.delete_entity(eid):
                        jobs.store.append_audit("entity_deleted", "entity", str(eid))
                        return self.respond(200, {"deleted": eid})
                    return self.respond(404, {"error": "Entity not found"})
                note_del = re.fullmatch(r"/api/notes/(\d{1,12})", path)
                if note_del:
                    nid = int(note_del[1])
                    if jobs.store.delete_note(nid):
                        jobs.store.append_audit("note_deleted", "note", str(nid))
                        return self.respond(200, {"deleted": nid})
                    return self.respond(404, {"error": "Note not found"})
                place_del = re.fullmatch(r"/api/places/(\d{1,12})", path)
                if place_del:
                    pid = int(place_del[1])
                    if jobs.store.delete_place(pid):
                        jobs.store.append_audit("place_deleted", "place", str(pid))
                        return self.respond(200, {"deleted": pid})
                    return self.respond(404, {"error": "Place not found"})
                zone_match = re.fullmatch(r"/api/zones/([A-Za-z0-9._-]{1,64})", path)
                if zone_match:
                    if jobs.store.delete_zone(zone_match[1]):
                        jobs.store.append_audit("zone_deleted", "zone", zone_match[1])
                        return self.respond(200, {"deleted": zone_match[1]})
                    return self.respond(404, {"error": "Zone not found"})
                self.respond(404, {"error": "Not found"})
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except (ValueError, TypeError) as exc:
                self.close_connection = True
                self.respond(400, {"error": str(exc)})
            except OSError:
                self.close_connection = True
                self.respond(400, {"error": "Local file or connection error while processing request."})

        def do_PATCH(self):
            if not self.local(write=True):
                self.close_connection = True
                return self.respond(403, {"error": "Same-origin local access required"})
            try:
                self.connection.settimeout(30)
                path = urlsplit(self.path).path
                job_meta = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/metadata", path)
                if job_meta:
                    key = job_meta[1]
                    payload = self._read_json_body(65536)
                    if not isinstance(payload, dict):
                        raise ValueError("Expected JSON metadata object.")
                    changes: dict = {}
                    has_case = "case_id" in payload
                    if has_case:
                        cid = payload["case_id"]
                        if cid is not None:
                            cid = str(cid).strip() or None
                        changes["case_id"] = cid
                    if "camera_label" in payload:
                        lbl = payload["camera_label"]
                        changes["camera_label"] = (
                            (str(lbl).strip()[:100] or None) if lbl is not None else None
                        )
                    has_clock = "recorded_start_iso" in payload or "clock_offset_seconds" in payload
                    if "recorded_start_iso" in payload:
                        raw_start = payload["recorded_start_iso"]
                        if raw_start is None or not str(raw_start).strip():
                            changes["recorded_start_iso"] = None
                        else:
                            txt = str(raw_start).strip()[:40]
                            iso_check = txt[:-1] + "+00:00" if txt.endswith("Z") else txt
                            datetime.fromisoformat(iso_check)
                            changes["recorded_start_iso"] = txt
                    if "clock_offset_seconds" in payload:
                        off = payload["clock_offset_seconds"]
                        val = 0.0 if off is None else float(off)
                        if not isfinite(val) or not -86400 <= val <= 86400:
                            raise ValueError("clock_offset_seconds must be within [-86400, 86400].")
                        changes["clock_offset_seconds"] = val
                    with jobs.lock:
                        live_item = jobs.items.get(key)
                        if live_item is None:
                            return self.respond(404, {"error": "Analysis not found"})
                        cid = changes.get("case_id")
                        if cid is not None and jobs.store.get_case(cid) is None:
                            raise ValueError("Selected case does not exist.")
                        live_item.update(changes)
                        jobs.save(live_item)
                        updated = dict(live_item)
                        if has_case:
                            jobs.store.sync_job_notes_case(key, updated.get("case_id"))
                            jobs.store.sync_job_places_case(key, updated.get("case_id"))
                        if has_case or has_clock:
                            jobs.store.sync_job_bookmarks(
                                key,
                                updated.get("case_id"),
                                updated.get("recorded_start_iso"),
                                float(updated.get("clock_offset_seconds") or 0.0),
                                update_case=has_case,
                                update_clock=has_clock,
                            )
                        jobs.store.append_audit(
                            "job_metadata_updated",
                            "job",
                            key,
                            {
                                "case_id": updated.get("case_id"),
                                "camera_label": updated.get("camera_label"),
                            },
                        )
                    jobs.bus.notify()
                    return self.respond(200, updated)
                bm_patch = re.fullmatch(r"/api/bookmarks/(\d{1,12})", path)
                if bm_patch:
                    bid = int(bm_patch[1])
                    payload = self._read_json_body(32768)
                    try:
                        saved_bm = jobs.store.update_bookmark(bid, payload)
                    except KeyError:
                        return self.respond(404, {"error": "Bookmark not found"})
                    jobs.store.append_audit(
                        "bookmark_updated", "bookmark", str(bid), {"tag": saved_bm["tag"]}
                    )
                    return self.respond(200, {"bookmark": saved_bm})
                note_patch = re.fullmatch(r"/api/notes/(\d{1,12})", path)
                if note_patch:
                    nid = int(note_patch[1])
                    payload = self._read_json_body(32768)
                    try:
                        saved_note = jobs.store.update_note(nid, payload)
                    except KeyError:
                        return self.respond(404, {"error": "Note not found"})
                    jobs.store.append_audit(
                        "note_updated",
                        "note",
                        str(nid),
                        {"case_id": saved_note.get("case_id"), "job_id": saved_note["job_id"]},
                    )
                    return self.respond(200, {"note": saved_note})
                place_patch = re.fullmatch(r"/api/places/(\d{1,12})", path)
                if place_patch:
                    pid = int(place_patch[1])
                    payload = self._read_json_body(32768)
                    try:
                        saved_place = jobs.store.update_place(pid, payload)
                    except KeyError:
                        return self.respond(404, {"error": "Place not found"})
                    jobs.store.append_audit(
                        "place_updated",
                        "place",
                        str(pid),
                        {
                            "case_id": saved_place.get("case_id"),
                            "job_id": saved_place["job_id"],
                            "status": saved_place["status"],
                        },
                    )
                    return self.respond(200, {"place": saved_place})
                case_patch = re.fullmatch(r"/api/cases/([A-Za-z0-9_-]{1,40})", path)
                if case_patch:
                    cid = case_patch[1]
                    payload = self._read_json_body(65536)
                    try:
                        saved = jobs.store.update_case(cid, payload)
                    except KeyError:
                        return self.respond(404, {"error": "Case not found"})
                    jobs.store.append_audit("case_updated", "case", cid, {"status": saved["status"]})
                    return self.respond(200, {"case": saved})
                return self.respond(404, {"error": "Not found"})
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except (ValueError, TypeError) as exc:
                self.close_connection = True
                self.respond(400, {"error": str(exc)})
            except OSError:
                self.close_connection = True
                self.respond(400, {"error": "Local file or connection error while processing request."})

        def do_PUT(self):
            if not self.local(write=True):
                self.close_connection = True
                return self.respond(403, {"error": "Same-origin local access required"})
            try:
                self.connection.settimeout(30)
                path = urlsplit(self.path).path
                verdicts_match = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/verdicts", path)
                if verdicts_match:
                    key = verdicts_match[1]
                    if not (jobs.root / key / "result.jsonl").is_file():
                        return self.respond(404, {"error": "Analysis not found"})
                    payload = self._read_json_body(262144)
                    if not isinstance(payload, dict) or not isinstance(payload.get("verdicts"), dict):
                        raise ValueError("Expected JSON object with verdicts dictionary.")
                    with jobs.lock:
                        saved = jobs.store.set_verdicts(key, payload["verdicts"])
                        jobs.store.append_audit(
                            "verdicts_saved", "job", key,
                            {"count": len(saved), "case_id": jobs.items.get(key, {}).get("case_id")},
                        )
                    jobs.bus.notify()
                    return self.respond(200, {"verdicts": saved})
                ann_match = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/annotations", path)
                if ann_match:
                    key = ann_match[1]
                    if not (jobs.root / key / "result.jsonl").is_file():
                        return self.respond(404, {"error": "Analysis not found"})
                    payload = self._read_json_body(262144)
                    saved = jobs.store.save_annotation(key, payload)
                    return self.respond(200, saved)
                return self.respond(404, {"error": "Not found"})
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except (ValueError, TypeError) as exc:
                self.close_connection = True
                self.respond(400, {"error": str(exc)})
            except OSError:
                self.close_connection = True
                self.respond(400, {"error": "Local file or connection error while processing request."})

        def do_POST(self):
            path = urlsplit(self.path).path
            if path in {"/api/auth/session", "/api/auth/logout"}:
                if not self.local(write=True, check_token=False):
                    self.close_connection = True
                    return self.respond(403, {"error": "Same-origin local access required"})
                try:
                    self.connection.settimeout(30)
                    if path == "/api/auth/logout":
                        length = int(self.headers.get("Content-Length", "0"))
                        if length > 0:
                            self.rfile.read(min(length, 256))
                        return self.respond(
                            200,
                            {"authenticated": False},
                            extra_headers={
                                "Set-Cookie": "fieldnote_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax"
                            },
                        )
                    payload = self._read_json_body(4096)
                    if not isinstance(payload, dict):
                        raise ValueError("Expected JSON token object.")
                    if not auth_token:
                        return self.respond(200, {"authenticated": True, "auth_required": False})
                    supplied = str(payload.get("token") or "").strip()
                    if not supplied or not hmac.compare_digest(supplied, auth_token):
                        return self.respond(403, {"error": "Invalid workspace token"})
                    return self.respond(
                        200,
                        {"authenticated": True},
                        extra_headers={
                            "Set-Cookie": (
                                f"fieldnote_token={auth_token}; Path=/; HttpOnly; SameSite=Lax"
                            )
                        },
                    )
                except (BrokenPipeError, ConnectionResetError):
                    self.close_connection = True
                    return
                except (ValueError, TypeError) as exc:
                    self.close_connection = True
                    return self.respond(400, {"error": str(exc)})
            if not self.local(write=True):
                self.close_connection = True
                return self.respond(403, {"error": "Same-origin local access required"})
            try:
                self.connection.settimeout(30)
                length = int(self.headers.get("Content-Length", "0"))
                if self.headers.get("Transfer-Encoding") or length < 0 or length > MAX_UPLOAD:
                    raise ValueError("Upload must have a known size between 1 byte and 512 MB.")
                cancel = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/cancel", path)
                retry = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/retry", path)
                if retry:
                    if length > 32:
                        raise ValueError("Retry body too large")
                    if length:
                        self.rfile.read(length)
                    try:
                        item = jobs.retry(retry[1])
                    except ValueError as exc:
                        return self.respond(409, {"error": str(exc)})
                    return self.respond(202, item)
                if cancel:
                    if length > 32:
                        raise ValueError("Cancellation body too large")
                    if length:
                        self.rfile.read(length)
                    cancelled = jobs.cancel(cancel[1])
                    if cancelled:
                        jobs.store.append_audit("job_cancelled", "job", cancel[1])
                    return self.respond(
                        202 if cancelled else 409,
                        {"message": "Cancellation requested if this job is active"},
                    )
                if path == "/api/demo-job":
                    if length > 32768 or (
                        length > 0 and self.headers.get_content_type() != "application/json"
                    ):
                        raise ValueError("Demo request must be small JSON")
                    payload = json.loads(self.rfile.read(length)) if length > 0 else {}
                    if not isinstance(payload, dict):
                        raise ValueError("Expected JSON object")
                    case_id_arg = str(payload.get("case_id") or "").strip() or None
                    if case_id_arg is not None and jobs.store.get_case(case_id_arg) is None:
                        raise ValueError("Selected case does not exist.")
                    rows, truth = make_demo()
                    key = uuid4().hex
                    folder = jobs.root / key
                    folder.mkdir(parents=True, exist_ok=True)
                    rendered_rows = _render_demo_frame_thumbnails(rows, folder / "frames")
                    out_jsonl = folder / "result.jsonl"
                    with out_jsonl.open("w", encoding="utf-8") as stream:
                        for row in rendered_rows:
                            stream.write(json.dumps(row, allow_nan=False) + "\n")
                    linked_rows = read_records(out_jsonl)
                    page = HTML.replace(
                        "__DATA__", json.dumps(linked_rows, allow_nan=False).replace("<", "\\u003c")
                    )
                    (folder / "review.html").write_text(page, encoding="utf-8")
                    item = {
                        "id": key,
                        "status": "completed",
                        "mode": "scene",
                        "limit": 36,
                        "stride": "1",
                        "tracker": "iou",
                        "detector_profile": "office",
                        "half": False,
                        "reasoning_profile": "default",
                        "vehicle_crops": False,
                        "device": "cpu",
                        "source_sha256": hashlib.sha256(out_jsonl.read_bytes()).hexdigest(),
                        "case_id": case_id_arg,
                        "camera_label": "Synthetic Demo · Unattended Bag",
                        "original_filename": "demo-scenario.jsonl",
                        "recorded_start_iso": None,
                        "clock_offset_seconds": 0.0,
                        "created": datetime.now(timezone.utc).isoformat(),
                        "bytes": out_jsonl.stat().st_size,
                    }
                    with jobs.lock:
                        jobs.items[key] = item
                        jobs.save(item)
                    draft_ann = dict(annotation_template(linked_rows), **truth, annotation_status="draft")
                    jobs.store.save_annotation(key, draft_ann)
                    jobs.store.append_audit("demo_job_seeded", "job", key, {"case_id": case_id_arg})
                    jobs.bus.notify()
                    return self.respond(201, dict(item))
                if path == "/api/workspace/prune":
                    if length > 4096 or (length > 0 and self.headers.get_content_type() != "application/json"):
                        raise ValueError("Prune payload must be small JSON")
                    payload = json.loads(self.rfile.read(length)) if length > 0 else {}
                    if not isinstance(payload, dict):
                        raise ValueError("Expected JSON object")
                    ret_arg = payload.get("retention_days")
                    disk_arg = payload.get("max_disk_mb")
                    report = jobs.prune_storage_with_report(
                        retention_days=float(ret_arg) if ret_arg is not None else None,
                        max_disk_mb=float(disk_arg) if disk_arg is not None else None,
                    )
                    jobs.store.append_audit(
                        "workspace_pruned",
                        "workspace",
                        "storage",
                        {"removed": report["removed"], "protected_case_jobs": report["protected_case_jobs"]},
                    )
                    jobs.bus.notify()
                    return self.respond(200, report)
                if length == 0:
                    raise ValueError("Upload must have a known size between 1 byte and 512 MB.")
                if path == "/api/streams/capture":
                    if length > 32768 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Stream capture request must be small JSON")
                    payload = json.loads(self.rfile.read(length))
                    if not isinstance(payload, dict):
                        raise ValueError("Expected JSON stream configuration")
                    stream_url = payload.get("stream")
                    camera_idx = payload.get("camera")
                    if (stream_url is None) == (camera_idx is None):
                        raise ValueError("Provide either stream URL or camera index")
                    creds_env = str(payload.get("credentials_env") or "").strip() or None
                    if stream_url is not None:
                        stream_url = str(stream_url).strip()
                        parsed_stream = urlsplit(stream_url)
                        if (
                            parsed_stream.scheme not in {"http", "https", "rtsp"}
                            or not parsed_stream.hostname
                            or parsed_stream.username
                            or parsed_stream.password
                            or parsed_stream.fragment
                        ):
                            raise ValueError(
                                "Stream URL must use http/https/rtsp without embedded credentials"
                            )
                        if creds_env is not None:
                            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,63}", creds_env):
                                raise ValueError("Invalid credentials_env name")
                            secret = os.environ.get(creds_env, "")
                            if not secret or ":" not in secret:
                                raise ValueError(
                                    f"Environment variable {creds_env} must be set as username:password"
                                )
                        display_name = f"stream:{parsed_stream.hostname}"
                    else:
                        if type(camera_idx) is not int or camera_idx < 0:
                            raise ValueError("camera index must be a nonnegative integer")
                        if creds_env is not None:
                            raise ValueError("credentials_env is only supported with stream URLs")
                        display_name = f"camera:{camera_idx}"
                    limit = int(payload.get("limit", 30))
                    if not 1 <= limit <= 600:
                        raise ValueError("limit must be in [1, 600]")
                    raw_stride = str(payload.get("stride", "1")).strip().lower()
                    if raw_stride != "auto":
                        s_num = int(raw_stride)
                        if not 1 <= s_num <= 120:
                            raise ValueError("stride must be 'auto' or in [1, 120]")
                        raw_stride = str(s_num)
                    tracker_val = str(payload.get("tracker", "kalman")).strip().lower()
                    if tracker_val not in TRACKERS:
                        raise ValueError("tracker must be iou, iou-motion, or kalman")
                    det_profile = str(payload.get("detector_profile", "office")).strip().lower()
                    if det_profile not in DETECTOR_PROFILES:
                        raise ValueError("detector_profile must be office, default, or detail")
                    profile = str(payload.get("reasoning_profile", "default")).strip().lower()
                    if profile not in {"default", "behavior", "zones"}:
                        raise ValueError("reasoning_profile must be default, behavior, or zones")
                    device_val = str(payload.get("device", "cpu")).strip().lower()
                    if device_val not in {"cpu", "auto", "cuda"}:
                        raise ValueError("device must be cpu, auto, or cuda")
                    half_val = bool(payload.get("half", False))
                    live_buffer = bool(payload.get("live_buffer", True))
                    reconnects = int(payload.get("reconnect_attempts", 2))
                    if not 0 <= reconnects <= 20:
                        raise ValueError("reconnect_attempts must be in [0, 20]")
                    case_id_arg = str(payload.get("case_id") or "").strip() or None
                    if case_id_arg is not None and jobs.store.get_case(case_id_arg) is None:
                        raise ValueError("Selected case does not exist.")
                    cam_lbl = str(payload.get("camera_label") or display_name).strip()[:100] or display_name
                    with jobs.lock:
                        if jobs.active:
                            self.close_connection = True
                            return self.respond(
                                409, {"error": "Another analysis is running; wait for it to finish."}
                            )
                        key = uuid4().hex
                        jobs.active = key
                    folder = jobs.root / key
                    try:
                        folder.mkdir()
                        item = {
                            "id": key,
                            "status": "processing",
                            "mode": "scene",
                            "limit": limit,
                            "stride": raw_stride,
                            "tracker": tracker_val,
                            "detector_profile": det_profile,
                            "half": half_val,
                            "reasoning_profile": profile,
                            "vehicle_crops": False,
                            "device": device_val,
                            "source_sha256": None,
                            "case_id": case_id_arg,
                            "camera_label": cam_lbl,
                            "original_filename": display_name,
                            "recorded_start_iso": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                            "clock_offset_seconds": 0.0,
                            "created": datetime.now(timezone.utc).isoformat(),
                            "bytes": 0,
                            "stream_capture": {
                                "stream": stream_url,
                                "camera": camera_idx,
                                "credentials_env": creds_env,
                                "live_buffer": live_buffer,
                                "reconnect_attempts": reconnects,
                            },
                        }
                        worker = Thread(target=jobs.run, args=(item, folder / "stream.ref"), daemon=True)
                        with jobs.lock:
                            jobs.items[key] = item
                            jobs.save(item)
                            jobs.worker = worker
                        jobs.store.append_audit(
                            "stream_capture_started",
                            "job",
                            key,
                            {"source": display_name, "case_id": case_id_arg, "tracker": tracker_val},
                        )
                        jobs.bus.notify()
                        worker.start()
                    except Exception:
                        with jobs.lock:
                            if jobs.active == key:
                                jobs.active = None
                            if key in jobs.items:
                                jobs.items[key].update(status="failed", error="Could not start stream capture")
                                jobs.save(jobs.items[key])
                            else:
                                shutil.rmtree(folder, ignore_errors=True)
                        jobs.bus.notify()
                        raise
                    return self.respond(202, dict(item))
                if path == "/api/zones":
                    if length > 32768 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Zone definition must be small JSON")
                    payload = json.loads(self.rfile.read(length))
                    zone = jobs.store.upsert_zone(payload)
                    jobs.store.append_audit("zone_updated", "zone", zone["id"])
                    return self.respond(200, {"zone": zone, "zones": jobs.store.list_zones()})
                if path == "/api/cases":
                    if length > 32768 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Case payload must be small JSON")
                    payload = json.loads(self.rfile.read(length))
                    with jobs.lock:
                        created = jobs.store.create_case(payload)
                        jobs.store.append_audit(
                            "case_created",
                            "case",
                            created["id"],
                            {"case_number": created["case_number"], "title": created["title"]},
                        )
                    return self.respond(201, {"case": created})
                job_bm_post = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/bookmarks", path)
                if job_bm_post:
                    if length > 32768 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Bookmark must be small JSON")
                    key = job_bm_post[1]
                    with jobs.lock:
                        item = jobs.items.get(key)
                    if item is None and not (jobs.root / key / "result.jsonl").is_file():
                        return self.respond(404, {"error": "Analysis not found"})
                    payload = json.loads(self.rfile.read(length))
                    if isinstance(payload, dict) and item is not None:
                        if "case_id" not in payload and item.get("case_id"):
                            payload = dict(payload, case_id=item["case_id"])
                        if "wall_clock" not in payload and item.get("recorded_start_iso"):
                            ts_val = payload.get("timestamp_seconds")
                            if type(ts_val) in (int, float) and isfinite(ts_val):
                                payload = dict(
                                    payload,
                                    wall_clock=compute_wall_clock(
                                        item["recorded_start_iso"],
                                        float(ts_val),
                                        float(item.get("clock_offset_seconds") or 0.0),
                                    ),
                                )
                    if isinstance(payload, dict) and payload.get("case_id"):
                        if jobs.store.get_case(str(payload["case_id"])) is None:
                            raise ValueError("Selected case does not exist.")
                    bm = jobs.store.add_bookmark(key, payload)
                    jobs.store.append_audit(
                        "bookmark_added",
                        "job",
                        key,
                        {
                            "bookmark_id": bm["id"],
                            "tag": bm["tag"],
                            "frame": bm["frame_index"],
                            "case_id": bm["case_id"]
                            if item and bm["case_id"] == item.get("case_id")
                            else None,
                        },
                    )
                    return self.respond(201, {"bookmark": bm})
                case_ent_post = re.fullmatch(r"/api/cases/([A-Za-z0-9_-]{1,40})/entities", path)
                if case_ent_post:
                    if length > 65536 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Entity dossier must be small JSON")
                    cid = case_ent_post[1]
                    payload = json.loads(self.rfile.read(length))
                    try:
                        ent = jobs.store.upsert_entity(cid, payload)
                    except KeyError:
                        return self.respond(404, {"error": "Case or entity not found"})
                    jobs.store.append_audit(
                        "entity_updated", "case", cid, {"entity_id": ent["id"], "label": ent["label"]}
                    )
                    return self.respond(201, {"entity": ent})
                job_notes_post = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/notes", path)
                if job_notes_post:
                    if length > 32768 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Note must be small JSON")
                    key = job_notes_post[1]
                    with jobs.lock:
                        item = jobs.items.get(key)
                    if item is None and not (jobs.root / key / "result.jsonl").is_file():
                        return self.respond(404, {"error": "Analysis not found"})
                    payload = json.loads(self.rfile.read(length))
                    if isinstance(payload, dict) and item is not None and "case_id" not in payload and item.get("case_id"):
                        payload = dict(payload, case_id=item["case_id"])
                    if isinstance(payload, dict) and payload.get("case_id"):
                        if jobs.store.get_case(str(payload["case_id"])) is None:
                            raise ValueError("Selected case does not exist.")
                    saved_note = jobs.store.add_note(key, payload)
                    jobs.store.append_audit(
                        "note_added",
                        "note",
                        str(saved_note["id"]),
                        {
                            "case_id": saved_note.get("case_id"),
                            "job_id": key,
                            "finding_id": saved_note.get("finding_id"),
                        },
                    )
                    return self.respond(201, {"note": saved_note})
                job_places_post = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/places", path)
                if job_places_post:
                    if length > 32768 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Place must be small JSON")
                    key = job_places_post[1]
                    with jobs.lock:
                        item = jobs.items.get(key)
                    if item is None and not (jobs.root / key / "result.jsonl").is_file():
                        return self.respond(404, {"error": "Analysis not found"})
                    payload = json.loads(self.rfile.read(length))
                    if isinstance(payload, dict) and item is not None and "case_id" not in payload and item.get("case_id"):
                        payload = dict(payload, case_id=item["case_id"])
                    if isinstance(payload, dict) and payload.get("case_id"):
                        if jobs.store.get_case(str(payload["case_id"])) is None:
                            raise ValueError("Selected case does not exist.")
                    try:
                        saved_place = jobs.store.upsert_place(key, payload)
                    except KeyError:
                        return self.respond(404, {"error": "Place not found"})
                    jobs.store.append_audit(
                        "place_saved",
                        "place",
                        str(saved_place["id"]),
                        {
                            "case_id": saved_place.get("case_id"),
                            "job_id": key,
                            "status": saved_place["status"],
                        },
                    )
                    return self.respond(201, {"place": saved_place})
                replay_match = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/replay", path)
                if replay_match:
                    if length > 32768 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Replay settings must be small JSON")
                    key = replay_match[1]
                    payload = json.loads(self.rfile.read(length))
                    if not isinstance(payload, dict):
                        raise ValueError("Expected JSON settings object")
                    with jobs._replay_lock:
                        with jobs.lock:
                            item = jobs.items.get(key)
                            ready = item is not None and item["status"] == "completed"
                            mode_ok = item is not None and item.get("mode") == "scene"
                        result_path = jobs.root / key / "result.jsonl"
                        if item is None and result_path.is_file():
                            ready, mode_ok = True, True
                        if not ready or not mode_ok:
                            return self.respond(409, {"error": "Choose a completed scene analysis"})
                        orig_backup = jobs.root / key / "original-result.jsonl"
                        if payload.get("restore_original"):
                            if not orig_backup.is_file():
                                return self.respond(
                                    409, {"error": "No original backup exists to restore"}
                                )
                            tmp_tag = uuid4().hex[:8]
                            tmp_jsonl = jobs.root / key / f"result.{tmp_tag}.tmp"
                            shutil.copyfile(orig_backup, tmp_jsonl)
                            tmp_jsonl.replace(result_path)
                            linked_rows = read_records(result_path)
                            merged_rows = _merge_verdicts(linked_rows, jobs.store.get_verdicts(key))
                            page = HTML.replace(
                                "__DATA__",
                                json.dumps(merged_rows, allow_nan=False).replace("<", "\\u003c"),
                            )
                            tmp_html = jobs.root / key / f"review.{tmp_tag}.tmp"
                            tmp_html.write_text(page, encoding="utf-8")
                            tmp_html.replace(jobs.root / key / "review.html")
                            with jobs.lock:
                                if key in jobs.items:
                                    jobs.items[key].pop("progress", None)
                                    jobs.save(jobs.items[key])
                            jobs.store.append_audit("job_restored_original", "job", key)
                            jobs.bus.notify()
                            events_count = sum(
                                len(r.get("events", [])) for r in linked_rows if r.get("type") == "frame"
                            )
                            confirmed_count = sum(
                                len(r.get("confirmed_relations", []))
                                for r in linked_rows
                                if r.get("type") == "frame"
                            )
                            restored_settings = linked_rows[0].get("reasoning", {})
                            return self.respond(
                                200,
                                {
                                    "status": "restored",
                                    "events_count": events_count,
                                    "confirmed_relations_count": confirmed_count,
                                    "zones_count": len(restored_settings.get("zones", [])),
                                    "reasoning": restored_settings,
                                },
                            )
                        source_jsonl = orig_backup if orig_backup.is_file() else result_path
                        rows = read_records(source_jsonl)
                        if rows[0].get("relation_endpoint_kind") != "track_id":
                            return self.respond(
                                409, {"error": "Replay requires a tracked video session"}
                            )
                        base_reasoning = rows[0].get("reasoning")
                        valid_names = {f.name for f in fields(ReasoningSettings)}
                        merged_params = (
                            {k: v for k, v in base_reasoning.items() if k in valid_names}
                            if isinstance(base_reasoning, dict)
                            else {}
                        )
                        params = dict(payload)
                        use_saved_zones = bool(params.pop("use_saved_zones", True))
                        params.pop("restore_original", None)
                        merged_params.update(params)
                        if use_saved_zones and "zones" not in params:
                            merged_params["zones"] = jobs.store.list_zones()
                        settings = ReasoningSettings(**merged_params)
                        if not orig_backup.exists():
                            shutil.copyfile(result_path, orig_backup)
                        replayed_rows = list(replay(rows, settings))
                        tmp_tag = uuid4().hex[:8]
                        tmp_jsonl = jobs.root / key / f"result.{tmp_tag}.tmp"
                        with tmp_jsonl.open("w", encoding="utf-8") as stream:
                            for row in replayed_rows:
                                stream.write(json.dumps(row, allow_nan=False) + "\n")
                        tmp_jsonl.replace(result_path)
                        linked_rows = read_records(result_path)
                        merged_rows = _merge_verdicts(linked_rows, jobs.store.get_verdicts(key))
                        page = HTML.replace(
                            "__DATA__",
                            json.dumps(merged_rows, allow_nan=False).replace("<", "\\u003c"),
                        )
                        tmp_html = jobs.root / key / f"review.{tmp_tag}.tmp"
                        tmp_html.write_text(page, encoding="utf-8")
                        tmp_html.replace(jobs.root / key / "review.html")
                        with jobs.lock:
                            if key in jobs.items:
                                jobs.items[key].pop("progress", None)
                                jobs.save(jobs.items[key])
                            jobs.store.append_audit(
                                "job_replayed",
                                "job",
                                key,
                                {
                                    "zones_count": len(settings.zones),
                                    "case_id": jobs.items.get(key, {}).get("case_id"),
                                },
                            )
                    jobs.bus.notify()
                    events_count = sum(
                        len(r.get("events", [])) for r in linked_rows if r.get("type") == "frame"
                    )
                    confirmed_count = sum(
                        len(r.get("confirmed_relations", []))
                        for r in linked_rows
                        if r.get("type") == "frame"
                    )
                    return self.respond(
                        200,
                        {
                            "status": "replayed",
                            "events_count": events_count,
                            "confirmed_relations_count": confirmed_count,
                            "zones_count": len(settings.zones),
                            "reasoning": asdict(settings),
                        },
                    )
                bench_match = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/benchmark", path)
                if bench_match:
                    if length > 262144 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Benchmark payload must be JSON smaller than 256 KB")
                    key = bench_match[1]
                    payload = json.loads(self.rfile.read(length))
                    if not isinstance(payload, dict):
                        raise ValueError("Expected JSON benchmark payload")
                    with jobs.lock:
                        item = jobs.items.get(key)
                        ready = item is not None and item["status"] == "completed"
                    if not ready:
                        return self.respond(409, {"error": "Choose a completed analysis"})
                    truth = payload.get("truth") if "truth" in payload else payload
                    if not truth or not isinstance(truth, dict) or truth.get("events") is None:
                        saved_ann = jobs.store.get_annotation(key)
                        if saved_ann is None:
                            raise ValueError("Supply reviewed truth annotations or save them first")
                        truth = saved_ann
                    if not isinstance(truth.get("events"), list) or len(truth["events"]) > 200:
                        raise ValueError("Annotations need an events list with at most 200 entries")
                    tol = float(payload.get("tolerance", 2.0))
                    thresholds = payload.get("thresholds")
                    rows = read_records(jobs.root / key / "result.jsonl")
                    report = run_benchmark(rows, truth, tolerance=tol, thresholds=thresholds)
                    jobs.store.append_audit(
                        "benchmark_run",
                        "job",
                        key,
                        {"best_threshold": report.get("best_in_sample_threshold")},
                    )
                    return self.respond(200, report)
                evaluation = re.fullmatch(r"/api/jobs/([a-f0-9]{32})/evaluate", path)
                if evaluation:
                    if length > 262144 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Annotations must be JSON smaller than 256 KB")
                    truth = json.loads(self.rfile.read(length))
                    with jobs.lock:
                        item = jobs.items.get(evaluation[1])
                        ready = item is not None and item["status"] == "completed"
                    if not ready:
                        return self.respond(409, {"error": "Choose a completed analysis"})
                    try:
                        rows = read_records(jobs.root / evaluation[1] / "result.jsonl")
                        if (
                            not isinstance(truth, dict)
                            or not isinstance(truth.get("events"), list)
                            or len(truth["events"]) > 200
                        ):
                            raise ValueError(
                                "Annotations need an events list with at most 200 entries"
                            )
                        metrics = evaluate(rows, truth)
                    except (ValueError, TypeError, KeyError, AttributeError) as exc:
                        raise ValueError("Invalid annotations: " + str(exc)) from exc
                    jobs.store.add_evaluation(evaluation[1], metrics)
                    jobs.store.append_audit(
                        "evaluation_recorded",
                        "job",
                        evaluation[1],
                        {"f1": (metrics.get("events") or {}).get("f1")},
                    )
                    jobs.bus.notify()
                    return self.respond(200, metrics)
                if path == "/api/vehicle-lookup":
                    if length > 4096 or self.headers.get_content_type() != "application/json":
                        raise ValueError("Expected small JSON request")
                    payload = json.loads(self.rfile.read(length))
                    if not isinstance(payload, dict) or set(payload) != {"country", "identifier"}:
                        raise ValueError("Expected country and identifier")
                    result = lookup(**payload)
                    jobs.store.append_audit(
                        "vehicle_lookup",
                        "vehicle",
                        str(payload["country"]).upper(),
                        {"status": result.get("status")},
                    )
                    return self.respond(200, result)
                if path != "/api/jobs":
                    return self.respond(404, {"error": "Not found"})
                extension = self.headers.get("X-File-Extension", "").lower()
                mode = self.headers.get("X-Analysis-Mode", "scene")
                limit = int(self.headers.get("X-Frame-Limit", "60"))
                stride_hdr = self.headers.get("X-Frame-Stride", "15").strip().lower()
                profile = self.headers.get("X-Reasoning-Profile", "default").strip().lower()
                crops_hdr = self.headers.get("X-Vehicle-Crops", "0").strip().lower()
                device_hdr = self.headers.get("X-Device", "cpu").strip().lower()
                tracker_hdr = self.headers.get("X-Tracker", "iou").strip().lower()
                det_prof_hdr = self.headers.get("X-Detector-Profile", "office").strip().lower()
                half_hdr = self.headers.get("X-Half-Precision", "0").strip().lower()
                if (
                    extension not in EXTENSIONS
                    or mode not in {"scene", "plates"}
                    or not 1 <= limit <= 600
                ):
                    raise ValueError("Unsupported file, mode or frame limit")
                if stride_hdr != "auto":
                    stride_num = int(stride_hdr)
                    if not 1 <= stride_num <= 120:
                        raise ValueError("Frame stride must be 'auto' or an integer in [1, 120]")
                    stride_hdr = str(stride_num)
                if profile not in {"default", "behavior", "zones"}:
                    raise ValueError("Reasoning profile must be default, behavior, or zones")
                if device_hdr not in {"cpu", "auto", "cuda"}:
                    raise ValueError("Compute device must be cpu, auto, or cuda")
                if crops_hdr not in {"0", "1", "false", "true"}:
                    raise ValueError("X-Vehicle-Crops must be 0 or 1")
                if tracker_hdr not in TRACKERS:
                    raise ValueError("Tracker must be iou, iou-motion, or kalman")
                if det_prof_hdr not in DETECTOR_PROFILES:
                    raise ValueError("Detector profile must be office, default, or detail")
                if half_hdr not in {"0", "1", "false", "true"}:
                    raise ValueError("X-Half-Precision must be 0 or 1")
                vehicle_crops = crops_hdr in {"1", "true"}
                half_enabled = half_hdr in {"1", "true"}
                if mode == "plates" and extension in IMAGES:
                    raise ValueError("Plate mode currently needs a video")
                case_id_hdr = self.headers.get("X-Case-Id", "").strip() or None
                if case_id_hdr is not None and jobs.store.get_case(case_id_hdr) is None:
                    raise ValueError("Selected case does not exist.")
                camera_label_hdr = self.headers.get("X-Camera-Label", "").strip()[:100] or None
                raw_orig_name = self.headers.get("X-Original-Filename", "").strip()
                orig_name_hdr = (
                    Path(raw_orig_name.replace("\\", "/")).name[:160] or None
                    if raw_orig_name
                    else None
                )
                raw_rec_start = self.headers.get("X-Recorded-Start", "").strip()[:40] or None
                if raw_rec_start is not None:
                    iso_chk = raw_rec_start[:-1] + "+00:00" if raw_rec_start.endswith("Z") else raw_rec_start
                    datetime.fromisoformat(iso_chk)
                raw_offset = self.headers.get("X-Clock-Offset", "").strip()
                clock_offset = 0.0
                if raw_offset:
                    clock_offset = float(raw_offset)
                    if not isfinite(clock_offset) or not -86400 <= clock_offset <= 86400:
                        raise ValueError("X-Clock-Offset must be within [-86400, 86400] seconds")
                with jobs.lock:
                    if jobs.active:
                        self.close_connection = True
                        return self.respond(
                            409, {"error": "Another analysis is running; wait for it to finish."}
                        )
                    key = uuid4().hex
                    jobs.active = key
                folder = jobs.root / key
                try:
                    folder.mkdir()
                    source = folder / ("input" + extension)
                    sha256 = hashlib.sha256()
                    with source.open("xb") as stream:
                        remaining = length
                        while remaining:
                            chunk = self.rfile.read(min(1024 * 1024, remaining))
                            if not chunk:
                                raise ValueError("Upload ended early")
                            sha256.update(chunk)
                            stream.write(chunk)
                            remaining -= len(chunk)
                    if strict_uploads or not loopback_only:
                        validate_magic_bytes(source, extension)
                    item = {
                        "id": key,
                        "status": "processing",
                        "mode": mode,
                        "limit": limit,
                        "stride": stride_hdr,
                        "tracker": tracker_hdr,
                        "detector_profile": det_prof_hdr,
                        "half": half_enabled,
                        "reasoning_profile": profile,
                        "vehicle_crops": vehicle_crops,
                        "device": device_hdr,
                        "source_sha256": sha256.hexdigest(),
                        "case_id": case_id_hdr,
                        "camera_label": camera_label_hdr,
                        "original_filename": orig_name_hdr,
                        "recorded_start_iso": raw_rec_start,
                        "clock_offset_seconds": clock_offset,
                        "created": datetime.now(timezone.utc).isoformat(),
                        "bytes": length,
                    }
                    worker = Thread(target=jobs.run, args=(item, source), daemon=True)
                    with jobs.lock:
                        jobs.items[key] = item
                        jobs.save(item)
                        jobs.worker = worker
                    jobs.store.append_audit(
                        "media_ingested",
                        "job",
                        key,
                        {
                            "sha256": item["source_sha256"],
                            "case_id": case_id_hdr,
                            "camera_label": camera_label_hdr,
                            "bytes": length,
                        },
                    )
                    jobs.bus.notify()
                    worker.start()
                except Exception:
                    with jobs.lock:
                        if jobs.active == key:
                            jobs.active = None
                        if key in jobs.items:
                            jobs.items[key].update(status="failed", error="Could not start analysis")
                            jobs.save(jobs.items[key])
                        else:
                            shutil.rmtree(folder, ignore_errors=True)
                    jobs.bus.notify()
                    raise
                self.respond(202, dict(item))
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except (ValueError, TypeError) as exc:
                self.close_connection = True
                err_body = {"error": str(exc)}
                if path == "/api/vehicle-lookup":
                    err_body.update(status="invalid_request", message=str(exc))
                self.respond(400, err_body)
            except OSError:
                self.close_connection = True
                self.respond(
                    400, {"error": "Local file or connection error while processing request."}
                )

        def log_message(self, *args):
            pass

    class WorkspaceHTTPServer(ThreadingHTTPServer):
        daemon_threads = True

        def server_close(self):
            jobs.close()
            super().server_close()

    server = WorkspaceHTTPServer((host, port), Handler)
    server.jobs = jobs
    return server


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8780)
    parser.add_argument("--data", type=Path, default=Path("outputs/workspace"))
    parser.add_argument(
        "--reasoning-config", type=Path, help="Reviewed event/zone configuration for scene videos"
    )
    parser.add_argument(
        "--warm-worker",
        action="store_true",
        help="Keep a persistent worker process so loaded model weights stay warm across jobs",
    )
    parser.add_argument(
        "--strict-uploads",
        action="store_true",
        help="Verify uploaded file magic bytes match their declared extension",
    )
    parser.add_argument(
        "--auth-token-env",
        help="Environment variable containing the bearer/header token (required for non-loopback --host)",
    )
    parser.add_argument("--retention-days", type=float, help="Delete finished jobs older than N days")
    parser.add_argument("--max-disk-mb", type=float, help="Prune oldest finished jobs above this size")
    args = parser.parse_args()
    if not Path("configs/camera.toml").is_file():
        parser.error("Run this command from the Work-mode repository root")
    auth_token = None
    if args.auth_token_env:
        auth_token = os.environ.get(args.auth_token_env, "").strip()
        if not auth_token:
            parser.error(f"Environment variable {args.auth_token_env} is empty or unset")
    if args.host not in LOOPBACK_HOSTS and not auth_token:
        parser.error("--auth-token-env is required when binding to a non-loopback --host")
    if args.reasoning_config:
        try:
            args.reasoning_config = args.reasoning_config.resolve()
            load_reasoning(args.reasoning_config)
        except (OSError, ValueError, TypeError) as exc:
            parser.error(str(exc))
    with make_app(
        args.data,
        Path.cwd(),
        args.port,
        args.reasoning_config,
        host=args.host,
        auth_token=auth_token,
        warm_worker=args.warm_worker,
        strict_uploads=args.strict_uploads,
        retention_days=args.retention_days,
        max_disk_mb=args.max_disk_mb,
    ) as server:
        display_host = "127.0.0.1" if args.host == "0.0.0.0" else args.host
        print(f"Workspace: http://{display_host}:{server.server_port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            if server.jobs.active:
                server.jobs.cancel(server.jobs.active)
                if server.jobs.worker:
                    server.jobs.worker.join(timeout=15)


if __name__ == "__main__":
    main()
