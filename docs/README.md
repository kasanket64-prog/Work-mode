# Project overview

Status snapshot: 11 December 2026. Work-mode (Field Note Analyzer / Fieldnote) separates public browser-local evidence review from the local Python inference backend. Start with this page; dated verification files record individual runs rather than the current feature list.

## Current state

Three distinct runtime modes are supported:
- **Public static site (`dist/` via `scripts/build_public_site.py` + `netlify.toml`)**: Free-tier static deployment serving the synthetic 12.5s Courtyard sample (`sample-clip.mp4`, `sample-evidence.jsonl`, `sample-c2pa-invalid.jpg`), zero-sign-in review, and browser-local file opening without inference APIs or private workspace data.
- **Browser-local file review**: Opens local `.json`/`.jsonl` findings plus optional local `.mp4`/`.mov`/`.webm`/`.avi`/`.mkv` files in browser memory, restores `localStorage` drafts and playback timestamps with video-reopen prompts on refresh, computes `Web Crypto` SHA-256 and binary JUMBF/C2PA inspection, and previews/exports single-case reports.
- **Local processing backend (`camera-workspace` / `python -m camera_system.app`)**: Runs SQLite persistence (`fieldnote.db`), `notes` and `places` CRUD, SHA-256 hash-chained audit logging, independent media hash + C2PA verification (`/api/jobs/<id>/integrity`), case-protected pruning (`/api/workspace/prune`), YOLO11/RelateAnything processing, Multi-Frame Wall, Case Desk + ZIP export, and CPU/CUDA Docker deployment (including [CPU and CUDA Docker smoke tests](fullstack-completion-2026-11-22.md#docker-smoke-verification-2026-12-03) and [Field Note verification (2026-12-11)](fieldnote-analyzer-verification-2026-12-11.md); see also [audit & 24 frames](fieldnote-analyzer-audit-and-24-frames.md)). Live Netlify deploys remain manual by policy.

| Area | Implemented | Still needed |
| --- | --- | --- |
| Detection and tracking | YOLO11 regions & pose, persistent track IDs (`kalman`, `iou-motion`, `iou`), label preservation across intermittent nulls | Labeled recall and identity-switch evaluation |
| Relationships | Pinned RelateAnything model, configurable vocabulary, consistency filter | Domain calibration and measured precision/recall |
| Event candidates | Dwell, distance trends, zones and unattended-bag reasoning | Independent event labels and false-alarm measurement |
| Person observations | Pose, upper-body appearance, and image movement estimation | Domain validation; walking/running/falls are not implemented classifiers |
| Website & Auth | Home Overview, Command Dashboard, Multi-Frame Wall (1×1..3×2 & paginated Contact Sheet), Case Desk + ZIP export, Lead Search, Analyze Studio (`X-Tracker`, `X-Detector-Profile`, `X-Half-Precision`, demo seed, stream capture), SSE queue, Forensic Review, and `HttpOnly` browser cookie auth | Privacy/retention governance and site-specific deployment hardening |
| Plates and lookups | Optional ALPR OCR (`--preview-dir` sidecars); selected official lookup integrations | Reviewed readings and provider-specific access where required |
| Evaluation & Benchmark | Event/relation scoring, in-browser annotation studio, `camera-benchmark` & `/api/jobs/<id>/benchmark` threshold sweeps & FN/FP attribution | Independently reviewed ground truth across representative footage |
| Packaging & CI | Extras (`video`, `tracking`, `detection`, `plates`, `inference`, `all`), CPU/CUDA `Dockerfile`, Compose, launcher scripts (`.ps1`/`.sh`), `pytest` + `ruff` + `node --check` + dependency audit CI | Target-hardware profiling |

Latest inference continuation: **133 lightweight tests passed, four model tests
skipped**; cached pretrained CPU inference also passed. Windows UTF-8 region
files with a byte-order mark now work. See the [dated verification](inference-verification-2026-10-11.md).

Earlier annotation-download checks: **132 passed, four model tests skipped**.
The preceding inference verification passed all 129 tests including real models;
model execution was unchanged by the browser-only feature. Lint and dependency
checks passed. These verify execution, not recognition accuracy. The six audit
findings have regression coverage; see the [audit backlog](audit-backlog.md) and
[publication verification](publication-2026-10-10.md).

## Work order and completion criteria

| Order | Work | Complete when |
| --- | --- | --- |
| 1 | Reliability and security | Six audit regressions now covered; validate against representative workloads |
| 2 | Supplied-video review package complete | Review HTML and annotation draft generated; browser navigation and verdict export verified. See [review verification](review-package-2026-10-10.md) |
| 3 | Establish the baseline | Independent annotations cover the evaluated footage; precision, recall, F1 and false alarms/hour are saved |
| 4 | Improve the weakest component | Error analysis identifies detection, tracking, relations or rules; improvements are measured on separate test footage |
| 5 | Optional THID experiment | Same labeled frames and comparable metrics demonstrate whether it helps; THID is researched only, not installed/integrated |
| 6 | Live-camera and release work | Target hardware meets agreed cadence, camera/recovery tests pass, storage/access arrangements are defined, and source/configuration changes are reviewed |

Inputs needed: priority event types, acceptable false-alarm/missed-event rates,
independently reviewed footage with quiet periods and difficult scenes, and target
camera/hardware details. Keep tuning and final evaluation clips separate. GPU
purchase is not a prerequisite for labeling or baseline evaluation; assess it
after profiling the chosen workload.

## Run and use the project

| Task | Guide |
| --- | --- |
| Install dependencies and run the first image | [Repository README](../README.md) |
| Start the local upload website | [Local workspace](local-workspace.md) |
| Analyze video, generate review or annotation drafts, evaluate | [Prototype guide](prototype-guide.md) |
| Understand components and original phases | [Architecture](architecture.md) |
| Review dwell, distance trends and event evidence | [Temporal behavior](temporal-behavior.md) |
| Review person observations | [Person analysis](person-analysis.md) |
| Read plates / look up vehicle details | [Plate reading](plate-reading.md), [vehicle lookups](vehicle-lookups.md) |
| Understand camera source references | [Camera sources](camera-sources.md) |
| Compare detector or tracker settings | [Detection comparison](detection-comparison.md), [tracking comparison](tracking-comparison.md) |
| Understand measured runtime | [Performance](performance.md) |
| Check attribution and dependencies | [Third-party notices](../THIRD_PARTY_NOTICES.md), [package configuration](../pyproject.toml) |

Run commands from `Work-mode/` using its `.venv`. The website entry point is
`python -m camera_system.app`, normally at `http://127.0.0.1:8780/`. The workspace
and standalone review opened successfully during the 10 October browser check.
Start the server again when needed; its lifetime is local to your computer.

## Saved work and evidence

Paths below are relative to the repository. `outputs/` is ignored by Git, so these
artifacts are local and will not appear in a fresh clone.

| Artifact | Location | State |
| --- | --- | --- |
| Latest supplied-video analysis | `outputs/user-27183-20261009/session.jsonl` | Completed: 736 decoded frames, 50 analyzed samples |
| Reference image from that video | `outputs/user-27183-20261009/reference-12s.jpg` | Saved |
| Processing diagnostics | `outputs/user-27183-processing-20261009.log` | Saved |
| Latest video's review and annotation draft | `outputs/user-27183-20261009/review.html`, `annotations-draft.json` | Generated and checked; annotations remain unreviewed |
| Earlier traffic annotation draft | `outputs/traffic-annotations-draft-20261009.json` | Unreviewed; different 19-frame traffic session |
| Website-managed jobs | `outputs/workspace/<job-id>/` | Upload, job metadata, results, logs and generated review |

The latest video took 63.4 seconds including startup: **0.79 analyzed FPS** overall,
or 1.27 FPS for measured per-frame processing alone. Its 720 detections are repeated
frame observations, not unique objects. There are 2,471 raw relations, zero temporal
confirmations and 33 unverified event candidates. No real accuracy score exists.

Keep each new analysis in its own directory under `outputs/`. Preserve the original
session and use new filenames for reviews, annotations, replays and metrics. Do not
move old artifacts merely to conform to this convention: scripts and records may
refer to their existing paths. Image-command output filenames must not already exist; exclusive creation preserves existing files.

## Historical verification

- [Completion verification (25 Nov 2026)](completion-verification-2026-11-25.md)
- [Fullstack completion, Docker deployment, calibration benchmark, and Kalman tracking](fullstack-completion-2026-11-22.md)
- [Latest continuation and annotation-export checks](continuation-2026-10-09.md)
- [Original prototype verification](prototype-verification.md)
- [Phase 3 video checks](phase3-video.md)
- [Phase 2 detector checks](phase2-verification.md)
- [Phase 1 checks](verification.md)
- Environment snapshots: `verified-environment-windows-py312.txt` and
  `verified-environment-phase2-windows-py312.txt`.
- Small phase fixtures: `phase1-sample-result.json`, `phase2-sample-result.json`
  and `phase3-sample-result.jsonl`.

## Repository boundaries

Application code stays in `src/camera_system/`, tests in `tests/`, settings in
`configs/`, and diagnostics in `scripts/`. Keep existing module paths stable.
Weights, caches, the virtual environment and generated outputs remain ignored.
The sibling `upstream-inspection/` is the upstream reference checkout. The parent
project's `sources/` directory is synced, read-only reference material.

When work changes, update this page's status and the corresponding audit item.
Record exact validation results in the relevant dated record; do not convert old
test results or synthetic scores into claims about current real-world accuracy.
