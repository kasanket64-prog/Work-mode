"""Generate deterministic, browser-playable sample video, evidence JSONL, places, and C2PA fixture."""

from __future__ import annotations

import hashlib
import json
import struct
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
SAMPLE_DIR = ROOT / "src" / "camera_system" / "templates" / "sample"

W, H = 640, 360
FPS = 10
DURATION_SECONDS = 12.5
TOTAL_VIDEO_FRAMES = int(FPS * DURATION_SECONDS)  # 125 frames -> 0.0s .. 12.4s


def _box_norm_to_px(box: tuple[float, float, float, float]) -> tuple[int, int, int, int]:
    """Convert 0..100 synthetic detector coords into 640x360 canvas pixels."""
    x1, y1, x2, y2 = box
    return (
        int(round(x1 * W / 100.0)),
        int(round(y1 * H / 100.0)),
        int(round(x2 * W / 100.0)),
        int(round(y2 * H / 100.0)),
    )


def _scene_state(t: float) -> dict:
    """Deterministic object tracks at timestamp t (0.0 .. 12.0s)."""
    # Parked bicycle stays on left-mid courtyard across timestamps 0.5 .. 12.0
    bike_present = t >= 0.4
    # Parked sedan visible at upper right from t=0.0..5.0
    car_present = t <= 5.2

    # Courier walks left -> bench (0.0..4.0s), sets bag down at t=4.0s, walks off right -> gone after 6.0s
    if t <= 4.0:
        px = 14.0 + (t / 4.0) * 32.0  # 14 -> 46
        person_box = (px, 28.0, px + 11.0, 82.0)
        holding = True
        bag_box = (px + 4.5, 48.0, px + 13.5, 65.0)
    elif t <= 6.0:
        px = 46.0 + ((t - 4.0) / 2.0) * 40.0  # 46 -> 86
        person_box = (px, 28.0, px + 11.0, 82.0)
        holding = False
        bag_box = (48.0, 56.0, 57.0, 73.0)
    else:
        person_box = None
        holding = False
        bag_box = (48.0, 56.0, 57.0, 73.0)

    regions = [
        {
            "id": "det-bag",
            "track_id": "track-1",
            "label": "backpack",
            "box": [round(v, 2) for v in bag_box],
            "detection_score": 0.91,
        }
    ]
    if person_box is not None:
        regions.append(
            {
                "id": "det-person",
                "track_id": "track-2",
                "label": "person",
                "box": [round(v, 2) for v in person_box],
                "detection_score": 0.94,
            }
        )
    if bike_present:
        regions.append(
            {
                "id": "det-bicycle",
                "track_id": "track-3",
                "label": "bicycle",
                "box": [8.0, 56.0, 24.0, 81.0],
                "detection_score": 0.88,
            }
        )
    if car_present:
        regions.append(
            {
                "id": "det-car",
                "track_id": "track-4",
                "label": "car",
                "box": [68.0, 18.0, 93.0, 38.0],
                "detection_score": 0.86,
            }
        )
    return {
        "regions": regions,
        "holding": holding,
        "person_box": person_box,
        "bag_box": bag_box,
        "bike_present": bike_present,
        "car_present": car_present,
    }


def _draw_video_frame(t: float) -> Image.Image:
    img = Image.new("RGB", (W, H), (238, 236, 229))
    draw = ImageDraw.Draw(img)

    # Architectural courtyard paving & north bench zone
    draw.rectangle([0, 0, W, 110], fill=(214, 217, 210))  # North stone facade
    for col in range(0, W, 64):
        draw.line([(col, 110), (col, H)], fill=(224, 221, 212), width=1)
    for row in range(110, H, 45):
        draw.line([(0, row), (W, row)], fill=(224, 221, 212), width=1)

    # North Gate zone rectangle
    zx1, zy1, zx2, zy2 = _box_norm_to_px((42.0, 42.0, 66.0, 82.0))
    draw.rectangle([zx1, zy1, zx2, zy2], fill=(226, 232, 223), outline=(49, 108, 84), width=2)
    draw.text((zx1 + 6, zy1 + 4), "ZONE: north-bench", fill=(31, 86, 66))

    # Bench geometry inside zone
    draw.rectangle([282, 232, 392, 250], fill=(138, 121, 98), outline=(72, 62, 50), width=2)

    state = _scene_state(t)

    if state["car_present"]:
        cx1, cy1, cx2, cy2 = _box_norm_to_px((68.0, 18.0, 93.0, 38.0))
        draw.rectangle([cx1, cy1 + 12, cx2, cy2], fill=(82, 95, 110), outline=(36, 44, 54), width=2)
        draw.rectangle([cx1 + 18, cy1, cx2 - 22, cy1 + 14], fill=(116, 130, 145))
        draw.text((cx1 + 6, cy1 - 14), "car [track-4]", fill=(44, 54, 64))

    if state["bike_present"]:
        bx1, by1, bx2, by2 = _box_norm_to_px((8.0, 56.0, 24.0, 81.0))
        draw.ellipse([bx1 + 4, by2 - 36, bx1 + 40, by2], outline=(42, 49, 46), width=3)
        draw.ellipse([bx2 - 40, by2 - 36, bx2 - 4, by2], outline=(42, 49, 46), width=3)
        draw.line([(bx1 + 22, by2 - 18), (bx1 + 48, by1 + 18), (bx2 - 22, by2 - 18)], fill=(31, 86, 66), width=3)
        draw.text((bx1, by1 - 14), "bicycle [track-3]", fill=(31, 86, 66))

    if state["person_box"] is not None:
        px1, py1, px2, py2 = _box_norm_to_px(state["person_box"])
        cx = (px1 + px2) // 2
        draw.ellipse([cx - 12, py1, cx + 12, py1 + 24], fill=(214, 178, 152), outline=(42, 49, 46), width=2)
        draw.rectangle([px1 + 6, py1 + 26, px2 - 6, py1 + 98], fill=(38, 61, 89), outline=(22, 27, 24), width=2)
        draw.rectangle([px1 + 10, py1 + 98, cx - 2, py2], fill=(74, 79, 84))
        draw.rectangle([cx + 2, py1 + 98, px2 - 10, py2], fill=(74, 79, 84))
        draw.text((px1, py1 - 14), "person [track-2]", fill=(22, 27, 24))

    gx1, gy1, gx2, gy2 = _box_norm_to_px(state["bag_box"])
    draw.rectangle([gx1, gy1, gx2, gy2], fill=(154, 88, 36), outline=(22, 27, 24), width=2)
    draw.text((gx1, gy1 - 14), "backpack [track-1]", fill=(154, 52, 18))

    # Top header strip for unmistakable sample identification & timestamp accuracy
    draw.rectangle([0, 0, W, 28], fill=(22, 27, 24))
    draw.text(
        (12, 8),
        f"SAMPLE FOOTAGE · COURTYARD NORTH · t = {t:05.2f}s (SYNTHETIC FIXTURE)",
        fill=(242, 240, 232),
    )
    if t >= 8.5:
        draw.rectangle([12, H - 34, 340, H - 10], fill=(180, 83, 9))
        draw.text((20, H - 28), "ALERT CANDIDATE: possible_unattended_bag", fill=(255, 255, 255))
    return img


def build_sample_video_and_evidence() -> tuple[str, list[dict]]:
    SAMPLE_DIR.mkdir(parents=True, exist_ok=True)
    video_path = SAMPLE_DIR / "sample-clip.mp4"

    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        for idx in range(TOTAL_VIDEO_FRAMES):
            t = idx / FPS
            frame_img = _draw_video_frame(t)
            frame_img.save(tmp_dir / f"f_{idx:04d}.png", format="PNG")

        cmd = [
            "ffmpeg",
            "-y",
            "-framerate",
            str(FPS),
            "-i",
            str(tmp_dir / "f_%04d.png"),
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-profile:v",
            "baseline",
            "-level",
            "3.0",
            "-movflags",
            "+faststart",
            str(video_path),
        ]
        subprocess.run(cmd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    sha = hashlib.sha256(video_path.read_bytes()).hexdigest()

    # Build 25 evidence records at 0.0, 0.5, ..., 12.0s matching video_path timestamps 1:1
    rows: list[dict] = [
        {
            "type": "session",
            "schema_version": 2,
            "source_kind": "simulated_detections",
            "relation_endpoint_kind": "track_id",
            "camera_label": "Courtyard North Gate (Public Sample)",
            "recorded_start_iso": "2026-11-18T09:14:00Z",
            "is_sample": True,
            "reasoning": {
                "window_seconds": 3.0,
                "min_hits": 3,
                "min_duration_seconds": 1.0,
                "relation_threshold": 0.3,
                "unattended_seconds": 4.5,
                "zones": [
                    {
                        "id": "north-bench",
                        "box": [0.42, 0.42, 0.66, 0.82],
                        "labels": ["person", "backpack"],
                    }
                ],
            },
            "note": "Public sample scenario on synthetic footage; not a real-world accuracy benchmark.",
        }
    ]

    for i in range(25):
        t = round(i * 0.5, 2)
        st = _scene_state(t)
        raw_relations = []
        confirmed_relations = []
        person_analysis = []
        events = []

        if st["person_box"] is not None:
            person_analysis.append(
                {
                    "person_id": "track-2",
                    "appearance": {"status": "estimated", "value": "navy jacket and dark trousers"},
                    "posture": {"status": "estimated", "value": "upright walking"},
                    "motion": {"status": "estimated", "value": "moving east along courtyard"},
                    "interactions": (
                        [{"predicate": "holding", "object_label": "backpack", "model_score": 0.91}]
                        if st["holding"]
                        else []
                    ),
                }
            )
            if st["holding"]:
                rel = {
                    "subject_id": "track-2",
                    "predicate": "holding",
                    "object_id": "track-1",
                    "score": 0.91,
                    "mean_score": 0.91,
                    "support_count": i + 1,
                }
                raw_relations.append(dict(rel))
                if i >= 2:
                    confirmed_relations.append(dict(rel))
            if st["bike_present"]:
                raw_relations.append(
                    {
                        "subject_id": "track-2",
                        "predicate": "passing",
                        "object_id": "track-3",
                        "score": 0.64,
                    }
                )
        elif st["bike_present"]:
            raw_relations.append(
                {
                    "subject_id": "track-1",
                    "predicate": "near",
                    "object_id": "track-3",
                    "score": 0.58,
                }
            )

        if t == 2.5:
            events.append(
                {
                    "event_id": "ev-zone-entry-1",
                    "type": "zone_entry",
                    "zone_id": "north-bench",
                    "object_track_id": "track-1",
                    "subject_track_id": "track-2",
                    "timestamp_seconds": t,
                    "started_seconds": 1.5,
                    "support_count": 3,
                    "limitation": "Image-coordinate zone transition only; requires human inspection.",
                }
            )
        if t == 8.5:
            events.append(
                {
                    "event_id": "ev-bag-1",
                    "type": "possible_unattended_bag",
                    "object_track_id": "track-1",
                    "timestamp_seconds": t,
                    "started_seconds": 4.0,
                    "observed_unattended_seconds": 4.5,
                    "limitation": "Candidate alert from tracked box positions; confirm original video.",
                }
            )

        rows.append(
            {
                "type": "frame",
                "frame_id": f"frame-{i}",
                "frame_index": i,
                "timestamp_seconds": t,
                "image_size": [100, 100],
                "regions": st["regions"],
                "relations": raw_relations,
                "confirmed_relations": confirmed_relations,
                "person_analysis": person_analysis,
                "events": events,
                "zones": [{"id": "north-bench", "box": [0.42, 0.42, 0.66, 0.82]}],
            }
        )

    rows.append(
        {
            "type": "summary",
            "status": "completed",
            "frames_processed": 25,
            "end_reason": "max_frames",
            "note": "Public sample completed (25 sampled keyframes over 12.5s synthetic clip).",
        }
    )

    jsonl_path = SAMPLE_DIR / "sample-evidence.jsonl"
    jsonl_path.write_text("\n".join(json.dumps(r) for r in rows) + "\n", encoding="utf-8")
    return sha, rows


def build_place_reference_images() -> list[dict]:
    specs = [
        {
            "filename": "place-candidate-a.jpg",
            "name": "North Courtyard Gate (Candidate A)",
            "lat": 37.774929,
            "lon": -122.419416,
            "source_label": "OpenStreetMap Survey Grid (Sample Ref A)",
            "source_url": "https://www.openstreetmap.org/?mlat=37.774929&mlon=-122.419416#map=19/37.774929/-122.419416",
            "reasoning": "Stone bench setback and twin bike rack posts match frames t=0.5s to t=11.5s.",
            "accent": (31, 86, 66),
            "bench_pos": (210, 130, 320, 152),
        },
        {
            "filename": "place-candidate-b.jpg",
            "name": "East Service Passage (Candidate B)",
            "lat": 37.77618,
            "lon": -122.41782,
            "source_label": "OpenStreetMap Survey Grid (Sample Ref B)",
            "source_url": "https://www.openstreetmap.org/?mlat=37.776180&mlon=-122.417820#map=19/37.776180/-122.417820",
            "reasoning": "Alternative alleyway with loading bay and narrow sidewalk; lacks stone bench setback.",
            "accent": (146, 92, 28),
            "bench_pos": (60, 210, 190, 232),
        },
    ]
    out_meta = []
    for sp in specs:
        img = Image.new("RGB", (480, 280), (242, 240, 234))
        draw = ImageDraw.Draw(img)
        for gx in range(0, 480, 40):
            draw.line([(gx, 0), (gx, 280)], fill=(224, 221, 214), width=1)
        for gy in range(0, 280, 40):
            draw.line([(0, gy), (480, gy)], fill=(224, 221, 214), width=1)
        draw.rectangle([40, 44, 440, 240], outline=(110, 118, 113), width=2)
        bx1, by1, bx2, by2 = sp["bench_pos"]
        draw.rectangle([bx1, by1, bx2, by2], fill=sp["accent"], outline=(22, 27, 24), width=2)
        draw.ellipse([230, 120, 250, 140], fill=sp["accent"], outline=(255, 255, 255), width=2)
        draw.rectangle([0, 0, 480, 34], fill=(22, 27, 24))
        draw.text((12, 10), f"{sp['name']} ({sp['lat']:.4f}, {sp['lon']:.4f})", fill=(244, 242, 236))
        draw.text((12, 252), "SAMPLE REFERENCE IMAGE · VERIFY ON SITE / OFFICIAL MAPS", fill=(72, 80, 76))
        img.save(SAMPLE_DIR / sp["filename"], format="JPEG", quality=88)
        out_meta.append(
            {
                "id": sp["filename"].replace(".jpg", ""),
                "name": sp["name"],
                "status": "suggested",
                "lat": sp["lat"],
                "lon": sp["lon"],
                "reference_image_url": f"/assets/sample/{sp['filename']}",
                "source_url": sp["source_url"],
                "source_label": sp["source_label"],
                "reasoning": sp["reasoning"],
            }
        )
    return out_meta


def build_c2pa_tampered_jpeg_fixture() -> str:
    """Create a valid JPEG containing an APP11 JUMBF/C2PA segment with a mismatched hash."""
    import io

    img = Image.new("RGB", (320, 200), (235, 232, 225))
    draw = ImageDraw.Draw(img)
    draw.rectangle([20, 20, 300, 180], outline=(185, 28, 28), width=3)
    draw.text((32, 84), "SAMPLE C2PA TAMPERED FIXTURE", fill=(22, 27, 24))
    draw.text((32, 106), "Embedded hash mismatch for QA verification", fill=(185, 28, 28))
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=85)
    raw = buf.getvalue()
    assert raw.startswith(b"\xff\xd8")

    manifest_json = json.dumps(
        {
            "claim_generator": "FieldNote-Test-Camera/1.0",
            "signer": "Sample Field Authority Test Cert (Self-Signed Fixture)",
            "signed_claims": ["c2pa.actions (created)", "c2pa.hash.data (sha256)"],
            "recorded_edits": ["Clip re-encoded without updating manifest digest"],
            "expected_payload_sha256": "0" * 64,
        }
    ).encode("utf-8")

    # Build a structural JUMBF box: jumb -> jumd ('c2pa' type) + json assertion payload
    c2pa_type = bytes.fromhex("6332706100110010800000aa00389b71")
    jumd_body = c2pa_type + b"\x03c2pa\x00"
    jumd_box = struct.pack(">I4s", 8 + len(jumd_body), b"jumd") + jumd_body
    json_box = struct.pack(">I4s", 8 + len(manifest_json), b"json") + manifest_json
    jumb_inner = jumd_box + json_box
    jumb_box = struct.pack(">I4s", 8 + len(jumb_inner), b"jumb") + jumb_inner

    # JPEG APP11 header: 'JP' (2) + En (2) + Z (4) + JUMBF payload
    app11_payload = b"JP" + struct.pack(">HI", 1, 1) + jumb_box
    app11_segment = b"\xff\xeb" + struct.pack(">H", 2 + len(app11_payload)) + app11_payload

    tampered_bytes = raw[:2] + app11_segment + raw[2:]
    out = SAMPLE_DIR / "sample-c2pa-invalid.jpg"
    out.write_bytes(tampered_bytes)
    return hashlib.sha256(tampered_bytes).hexdigest()


def main():
    sha, rows = build_sample_video_and_evidence()
    places = build_place_reference_images()
    c2pa_sha = build_c2pa_tampered_jpeg_fixture()
    manifest = {
        "is_sample": True,
        "id": "public-sample-courtyard",
        "title": "Courtyard North Unattended Bag (Public Sample)",
        "description": "25 sampled keyframes over a 12.5s synthetic courtyard clip with mixed objects, holding relationships, zone entry, and unattended bag candidate alerts.",
        "video_url": "/assets/sample/sample-clip.mp4",
        "evidence_url": "/assets/sample/sample-evidence.jsonl",
        "expected_sha256": sha,
        "invalid_c2pa_fixture_url": "/assets/sample/sample-c2pa-invalid.jpg",
        "invalid_c2pa_sha256": c2pa_sha,
        "sample_cases": [
            {
                "id": "sample-case-courtyard",
                "case_number": "SAMPLE-2026-01",
                "title": "Courtyard North Evidence Sample",
                "investigator": "Sample Reviewer",
                "status": "open",
            },
            {
                "id": "sample-case-annex",
                "case_number": "SAMPLE-2026-02",
                "title": "South Annex Separate Activity",
                "investigator": "Comparison Case",
                "status": "open",
            },
        ],
        "place_candidates": places,
    }
    (SAMPLE_DIR / "sample-manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Generated sample fixtures in {SAMPLE_DIR} (frames={len(rows)-2}, video_sha256={sha[:12]}...)")


if __name__ == "__main__":
    main()
