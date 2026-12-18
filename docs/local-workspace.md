# Local upload and analysis website

From the repository root, after installing the project's inference, detection,
video, tracking, and optional plate dependencies (or use `scripts/start-workspace.ps1` / `scripts/start-workspace.sh`):

```powershell
.\.venv\Scripts\python.exe -m camera_system.app --port 8780 --warm-worker --strict-uploads
```

For non-loopback hosting (including inside Docker with `docker compose up --build`; see [CPU and GPU launch instructions](fullstack-completion-2026-11-22.md#container-usage)), bind `--host 0.0.0.0` alongside `--auth-token-env FIELDNOTE_AUTH_TOKEN`. Unauthenticated browsers visiting page routes receive an unlock page (`/login`) or can open `/?token=<TOKEN>`, which sets an `HttpOnly; SameSite=Lax` cookie (`fieldnote_token`) via `303` redirect with `Referrer-Policy: no-referrer`; API and `/jobs/*` routes require the cookie or `Authorization: Bearer` / `X-Fieldnote-Token` headers. The **Lock** button (`POST /api/auth/logout`) clears the cookie. Set `--retention-days` and `--max-disk-mb` to prune old unassigned jobs automatically; jobs assigned to cases are exempt from automatic pruning. Loopback recognition accepts `127.0.0.1`, `localhost`, and IPv6 `[::1]`.

Open http://127.0.0.1:8780/. The workspace uses client-side routes (`/`, `/open`, `/review`, `/notes`, `/origin`, `/places`, `/report`, `/dashboard`, `/multiframe`, `/cases`, `/search`, `/analyze`, `/history`, `/demo`, `/questions`) with the redesigned light-first **Field Note Analyzer** shell sharing playback position across Findings, Notes, Video Origin, Places, and Report Preview. Completing or selecting any job adds an **Open in Analyzer** button that loads its synced detections, notes, places, media SHA-256, Content Credentials status, and audit chain into the shared review workspace.

A standalone public static site (`dist/`, configured in `netlify.toml` without deploying live) can also be built and previewed via `python scripts/build_public_site.py --output dist --serve --port 8791`. On static builds (`data-runtime="public-static"`), `/api/*` polling and SSE are skipped cleanly with zero console errors while the public synthetic sample and browser-local `.json`/`.jsonl`/`.mp4` inspection stay functional.

In **Analyze Studio** (`/analyze`), upload a video or image (with upload cancellation via **Cancel Upload**), configure frame limit (`1..600`), stride (`auto` or `1..120`), reasoning profile (`default`, `behavior`, or `zones`), tracker algorithm (`X-Tracker`: `kalman`, `iou-motion`, `iou`), detector profile (`X-Detector-Profile`: `office`, `default`, `detail`), compute device (`cpu`, `auto`, `cuda`), half precision (`X-Half-Precision`, CUDA only), optional vehicle crops, and optional Case/DVR metadata (`camera_label`, `recorded_start_iso`, `clock_offset_seconds`). You can also seed the synthetic 36-frame bag demo (**Seed 36-Frame Demo Video** -> `POST /api/demo-job`) or launch a bounded local/RTSP capture (**Live Camera / RTSP Stream Capture** -> `POST /api/streams/capture`). Scene analysis includes detection, tracking, person pose observations, temporal image movement, scheduled relationships, and candidate-event reasoning. The workspace header displays live runtime capabilities (`/api/system/status`) and receives updates over Server-Sent Events (`/api/events`, with automatic 3-second polling fallback).

The job list shows preparation/analysis stages, processed frame counts and a
**Stop analysis** button for active jobs. Progress does not invent a completion
percentage or time estimate for inference. Upload transfer has its own progress bar.
Cancellation stops the worker process; partial output remains in the job folder.
Failed, cancelled and interrupted jobs have a **Retry saved upload** button.
Retry copies the saved media into a new job, retains the mode and frame limit,
and runs from the beginning using the current server/model configuration.
The original result and log are preserved. Only one analysis can run at a time.
Each retry retains another media copy on disk; it does not resume partial inference.
Images produce one result rather than a sampled video frame count.

History also shows the last sampled timestamp and recorded coverage. A completed
job may have stopped at the frame limit; it does not mean the entire video was
analyzed. OpenCV cannot reliably distinguish end-of-file from a decode failure,
so that outcome is shown explicitly. Older outputs without an end reason report
unknown coverage. **Open processing log** displays worker diagnostics as plain
text, including for failed jobs, without needing to browse the output folder.
Coverage and logs are under **Coverage & processing details**.

Video reviews include **Watch the original recording**. Select a sampled frame
or candidate moment, then use **Jump to selected evidence frame** to seek the
source recording. Playback does not run inference or imply every frame was
analyzed. Browser codec support varies; unsupported recordings retain their
sampled evidence view. The original media route supports seeking with bounded
byte-range responses and retains the same localhost access checks as results.
Opening another result file in the review removes the original player so evidence
from different recordings is not accidentally mixed.

Reviews served by the workspace use the current template and original result
data; previously saved standalone HTML snapshots remain unchanged. Optional
vehicle lookups and the reference camera directory are collapsed below the review.

The website remains **local-only**. A localhost address cannot be shared as a
public website. Public hosting requires a suitable inference server plus upload
access, storage, retention and resource limits; this redesign does not publish
your workspace or recordings. All homepage assets are bundled locally, with no
remote font or image requests.

For a completed scene video, expand **Evaluate against reviewed annotations**
in its history card. Select a JSON file following the annotation format in
[the prototype guide](prototype-guide.md#evaluation), review the displayed
metrics, and download them. Evaluation uses a two-second event matching tolerance
and confirmed relationships. It does not score object detection or plate OCR.
Annotations must cover every sampled timestamp in the run. Single images are
not supported by this video evaluator. Empty annotations mean that a reviewer
verified there were no target events; do not use them as guessed ground truth.

New predictions undergo conservative object-class consistency checks. For
example, a car cannot be the object of `wearing`. Rejected candidates are kept
in `rejected_relations` with their original score and reason, and can be expanded
in the investigation. Unknown labels remain eligible; this is a rule-based
screen, not a trained accuracy improvement or a substitute for evaluation.

## Image-zone entry and exit

Copy `configs/reasoning-zones.example.toml` to your own configuration and set
each rectangle to the relevant area in your fixed camera image. Coordinates
are normalized `[left, top, right, bottom]` from 0 to 1. Choose the detector
class names to observe. Start the website with that reviewed configuration:

```powershell
.\.venv\Scripts\python.exe -m camera_system.app --port 8780 --reasoning-config configs/my-zones.toml
```

The same `--reasoning-config` option works with `camera_system.video_cli`.
New scene videos carry the rectangles in their results and show them in the
investigation. Image and plate jobs do not use zone reasoning. A track's
bottom-center must first establish a stable state and then a different stable
state; the example requires three observations across at least 0.5 seconds.
A boundary margin prevents brief edge jitter from accumulating confirmation.
Missing tracks, long timestamp gaps and resolution changes reset evidence.
Disappearance is not an exit event. These observations describe image regions,
not proof that a person entered a physical room. Moving cameras need separate
motion compensation before using this feature reliably.

To compare settings quickly using saved detections and tracks:

```powershell
.\.venv\Scripts\python.exe -m camera_system.replay outputs/session.jsonl --reasoning-config configs/my-zones.toml --output outputs/replayed.jsonl
.\.venv\Scripts\python.exe -m camera_system.review outputs/replayed.jsonl --output outputs/replayed.html
```

Both output filenames must be new. Replay preserves the original file, recorded
model timings and observations; it recomputes screened relationships, temporal
confirmation and events only. It cannot recover missed detections or improve
track IDs. The session marks `reasoning_replayed=true`. Zone event annotations
must include the matching `zone_id` as well as event type, track and timestamp;
evaluation cannot match events from different zones.

The application uses the project's `.hf_cache` and `.yolo` directories unless
the corresponding environment variables were explicitly set. First use may
download missing weights. The browser upload is local; model downloads do not
upload footage. Explicit official vehicle lookup sends the entered identifier
to that provider only after the user's confirmation.

## Limits and storage

- Loopback (`127.0.0.1`, `localhost`, `[::1]`) binds locally with same-origin checks. Non-loopback `--host` binding requires `--auth-token-env <ENV_VAR>` (`Authorization: Bearer`, `X-Fieldnote-Token`, or `HttpOnly` `fieldnote_token` cookie via `/login` or `POST /api/auth/session`).
- One analysis job executes at a time (isolated subprocess or persistent `--warm-worker`), with up to 512 MB per upload and up to 600 sampled video frames.
- **Command Dashboard & Multi-Frame Wall**: view KPIs, 3D scene topology (with WebGL/canvas theme adaptation and projected entity/edge badges), a synchronized 4-camera matrix, and switch Multi-Frame layouts (`1×1`, `2×1`, `2×2`, `3×2`, and paginated 24-tile **Contact Sheet** up to 600 frames) with `0.5×`/`1×`/`2×` sync playback and `Reset Sync`.
- **Case Desk & Chain of Custody**: open/edit cases (`PATCH /api/cases/<id>`), assign clips (`PATCH /api/jobs/<id>/metadata`, automatically syncing bookmark wall-clock times), copy full SHA-256 digests, calibrate DVR clock skew, edit bookmarks (`PATCH /api/bookmarks/<id>`), pick/link cross-camera tracks into entities, inspect scoped SHA-256 audit logs, open printable HTML reports (`/cases/<id>/report`), and download self-contained forensic bundles (`GET /cases/<id>/export.zip`).
- Workspace metadata, verdicts, saved zones, bookmarks, entities, annotations, and evaluations persist in SQLite (`outputs/workspace/fieldnote.db`) synced alongside per-job `job.json` files. Completed jobs can be deleted from the workspace UI (`DELETE /api/jobs/<id>`), or pruned automatically with `--retention-days` and `--max-disk-mb`.
- Inside `review.html` served from the workspace, reviewers have keyboard navigation (`Left`/`Right`/`Space`/`+`/`-`/`0`/`B`/`P`/`M`/`1`/`2`/`3`, disabled while typing in inputs), per-frame non-destructive redaction masks, split A/B reference comparison, server-synced verdicts and reviewer notes (`PUT /api/jobs/<id>/verdicts`, preserved across replays), canvas Zone & Replay studio (`/api/zones` and `/api/jobs/<id>/replay` including **Restore original** baseline), and Annotation & Calibration Benchmark studio (`/api/jobs/<id>/annotations`, `/evaluate`, and `/benchmark`). Loading a local `.json`/`.jsonl` file in `review.html` resets hosted mutations cleanly so offline snapshots cannot mutate a workspace job.
- Files are named by the server; user filenames are not filesystem paths. `--strict-uploads` (auto-enabled on non-loopback binds) verifies file magic bytes match extensions.
- Live RTSP/HTTP stream ingestion and camera capture (`--stream-credentials-env`, `--live-buffer`, `--reconnect-attempts`, or `POST /api/streams/capture`) run without writing credentials to session logs or JSONL records.

## Temporal observations

For people and vehicles, a bounded three-second track window reports image
displacement after at least three observations over one second. Missing tracks,
resolution changes and gaps greater than 1.5 seconds reset evidence. These are
image-coordinate observations, not measured speed, walking/running recognition,
fall recognition, intent or proof of entering/leaving a scene. Camera motion and
tracking mistakes can affect results. This layer needs labeled footage before
any accuracy claims.

## Verification

2026-10-08: full suite 85 passed, 4 optional tests skipped; Ruff passed.
Zone transitions, boundary jitter, missing tracks, time gaps, resolution changes,
cross-zone evaluation and preservation of replay inputs have runnable tests.
Replaying the saved 19-frame traffic session completed with zero confirmed zone
events and one screened relationship. This is execution evidence, not a labeled
accuracy benchmark. The example zone is not enabled in the default website.

```powershell
.\.venv\Scripts\python.exe -m pytest -q -p no:cacheprovider
```

Tests cover origin protection, upload extension validation, single-job admission,
command selection, motion continuity, missing tracks and resolution changes.
Mocked tests verify logic; real-model smoke checks separately verify wiring.

Verified on 2026-10-07: 75 tests passed, 4 optional tests skipped; Ruff passed
for the changed Python modules. Real uploaded image, three-frame scene-video,
and three-frame plate-video jobs completed and generated review pages. A real
scene job was cancelled successfully. Browser inspection confirmed the job
history and saved scene investigation load. The scene-video processing summary
reported 79.49 seconds including startup; this is not a real-time claim.

These smoke checks establish execution, not recognition accuracy. The traffic
sample includes an incorrect candidate relationship (a person "wearing" a car),
so relationship calibration and labeled evaluation remain release requirements.
Walking/running/fall recognition and production deployment are not complete.
