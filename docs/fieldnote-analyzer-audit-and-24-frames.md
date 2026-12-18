# Field Note Analyzer — Pre-Edit Audit & 24-Frame Design Reference

**Audit date:** 6 December 2026  
**Repository:** `kasanket64-prog/Work-mode` (branch `main` at `d37a3f5`, ahead 3 commits of `origin/main` `fb242f5`; remote branches: `origin/codex/phase1-relateanything`, `origin/docs/portfolio-technical-overview-20261122`)  
**Working tree preservation:** 34 modified tracked files and 3 untracked user files (`docs/completion-verification-2026-11-25.md`, `scripts/start-workspace.sh`, `tests/test_completion_regressions.py`) from the prior completion pass were preserved untouched before starting this work.  
**GitHub Issues & PRs:** Not accessible offline (`gh` CLI is not installed on the host and the repository is not publicly indexed via web search).  

---

## 1. Baseline Checks Run Before Any Edits

| Check | Command / Environment | Observed Result |
| --- | --- | --- |
| Ruff lint | `.\.venv\Scripts\python.exe -m ruff check src tests scripts` | Exit `0` (`All checks passed!`) |
| JS syntax check | `node --check src/camera_system/templates/workspace.js` | Exit `0` |
| Python test suite | `.\.venv\Scripts\python.exe -m pytest -q` (run outside Windows terminal sandbox so loopback sockets bind) | Exit `0` (`176 passed, 4 skipped in 45.64s`; the 4 skipped tests require opt-in `RUN_MODEL_TESTS=1`) |
| Runtime host capabilities | Python `3.12`, `torch 2.15.0+cpu` (`torch.cuda.is_available() == False`), `ffmpeg 9.1`, `Docker 29.10.1` | CPU inference/tracking/video supported; CUDA GPU absent; `c2pa` Python library not installed |
| Netlify config & static build | Repo root & connected Netlify project list via MCP (`contributrack`, `procureai-platform`, `clipforge-free-studio`) | No `netlify.toml`, `_redirects`, `_headers`, `dist/`, or Work-mode Netlify project existed prior to this pass |

---

## 2. Pre-Edit Workflow Trace & Runtime Boundary Audit

The repository splits into three distinct runtime environments. Prior to these edits, they were unevenly connected:
1. **Public Static Site (`dist/` — currently absent):** Would serve static assets only (`demo-horse.jpg` + `demo-result.json`), with zero Python backend.
2. **Browser-Local File Review (`review.html` / `/review`):** Opens `.json`/`.jsonl` files in memory inside the browser without uploading footage.
3. **Local Processing Backend (`camera_system.app` on `127.0.0.1:8780`):** Runs YOLO11 + Kalman/IoU tracking + RelateAnything + ALPR, stores jobs in `outputs/workspace/` + SQLite `fieldnote.db`, serves SSE `/api/events`, and generates HTML/ZIP case exports.

| Traced Workflow Path | User Entry Point | Underlying Code / Fixtures | Runtime Location | Pre-Edit Status |
| --- | --- | --- | --- | --- |
| 1. Open public sample & navigate to review | Home (`#overview`) → Demo (`#demo`) | `workspace.html`, `workspace.js` (`loadDemo`), `demo-horse.jpg`, `demo-result.json`; `POST /api/demo-job` (`app.py`, `demo.py`) | Public image preview is static; 36-frame bag demo requires Local Backend (`POST /api/demo-job`) and lacks an `.mp4` video | **Sample only** (single-image horse only in static files; no playable sample video or static public site) |
| 2. Import supported evidence file & open associated video | `review.html` `Open results` (`#open`) | `review.html:227`, hosted player in `review.html`, `app.py:serve_media` (`/jobs/<id>/media`) | Evidence JSON/JSONL runs **Browser-Local**; associated `<video>` playback worked ONLY when served by Local Backend (no local video picker in `review.html` standalone mode) | **Implemented and unverified** (standalone `review.html` had no browser-local video attachment alongside `.json`/`.jsonl`) |
| 3. Process sample in local app & open review | Analyze Studio (`#analyze`) | `workspace.html`, `workspace.js`, `app.py` (`/api/jobs`, `/api/demo-job`, `/jobs/<id>/review`), `worker.py`, `video_cli.py`, `cli.py`, `plates.py` | **Local Backend** (`127.0.0.1:8780` or Docker) | **Verified working** (unit + HTTP E2E tests pass with stubs; real CPU/GPU inference requires installed model weights) |
| 4. Search findings, objects, relationships & jump to video time | Lead Search (`#search`) / Review events | `app.py` (`/api/search`), `report.py:search_evidence`, `review.html:renderEvents` | **Local Backend** only (`/api/search`); standalone review lacked inline search/filters | **Implemented with defects** (`report.py` drops raw relations when confirmed exist, drops objects/relations on combined structured+`q` queries, lacks tie-breaker) |
| 5. Link footage to case, prune footage, verify media hash & audit chain | Case Desk (`#cases`) / startup flags | `app.py` (`PATCH /api/jobs/<id>/metadata`, `Jobs.prune_storage`), `store.py` (`audit_log`, `verify_audit_chain`) | **Local Backend** (`fieldnote.db`) | **Blocked / broken** (`Jobs.prune_storage` did NOT protect `case_id`-linked jobs; media hash was only computed at ingest, never re-verified live) |
| 6. Add note, revisit review & export case-scoped report | Review (`#events` verdicts, bookmarks) / Case Desk report | `store.py` (`verdicts`, `bookmarks`), `app.py` (`/cases/<id>/report`, `/cases/<id>/export.zip`), `report.py` (`filter_case_audit_entries`, `render_case_report_html`) | **Local Backend** (`PUT /api/jobs/<id>/verdicts`, `POST /api/jobs/<id>/bookmarks`) | **Implemented with gaps** (no general case/finding notes table, no failure draft recovery/reopen flow, no interactive Report Preview, `filter_case_audit_entries` omits `entity`/`note`/`place`) |
| 7. Check embedded Content Credentials & review place with map pin + sourced picture | None prior to audit | None (`c2pa` package absent; no JUMBF parser; no Places table or UI) | N/A | **Planned / missing** (neither Content Credentials nor Place comparison existed in backend or frontend) |

---

## 3. Duplicate Route / Template Analysis

- `workspace.html` (`#demo`, `#multiframe`, `#search`, `#analyze`, `#cases`) and standalone `review.html` (`/jobs/<id>/review`) duplicated frame/overlay inspection across two separate HTML shells.
- Opening `/jobs/<id>/review` kicked reviewers out of the SPA workspace shell into `review.html` with a different navigation sidebar and no live search/origin/places/report preview panels.
- `workspace.js` always attempted to poll `/api/events`, `/api/system/status`, `/api/jobs`, `/api/cases`, and `/api/audit`, causing console/fetch failures if hosted statically on Netlify without a Python backend.
- **Decision:** Keep all legacy routes (`/`, `/dashboard`, `/multiframe`, `/cases`, `/search`, `/analyze`, `/history`, `/demo`, `/questions`, `/jobs/<id>/review`) and standalone `review.html` working for backward compatibility and existing tests, while uniting **Field Note Analyzer**'s 6 core workflow views (`Home`, `Open evidence`, `Review workspace`, `Video origin`, `Places`, `Report preview`) inside a single responsive workspace shell that operates cleanly in both **Public Static**, **Browser-Local**, and **Local Backend** modes.

---

## 4. Prioritized Audit Findings & Verification Methods

| ID | Priority | File / Code Reference | User Impact | Planned Fix & How to Verify |
| --- | --- | --- | --- | --- |
| `FNA-01` | **P0** | [app.py](../src/camera_system/app.py#L410-L456) (`Jobs.prune_storage`) | Running `--retention-days` or `--max-disk-mb` silently deletes footage linked to active investigation cases. | Filter out any job with truthy `case_id` (`not item.get("case_id")`), expose `POST /api/workspace/prune` returning protected count, and verify via pytest + live Flow 4. |
| `FNA-02` | **P0** | [app.py](../src/camera_system/app.py), [report.py](../src/camera_system/report.py) | Stored `source_sha256` was never re-computed from disk (`input.*`); corrupted or swapped media went undetected and could not display independently of audit chain validity. | Add `provenance.verify_media_hash()`, expose `GET /api/jobs/<id>/integrity`, check client-side SHA-256 via Web Crypto, and display independent cards so mismatch + valid audit chain show together. |
| `FNA-03` | **P0** | New `provenance.py` & `provenance.js` | Users could not inspect embedded C2PA/JUMBF Content Credentials, distinguishing absent (`origin unknown`), validation failure, and unverified/verified signatures. | Implement dependency-free binary JUMBF/C2PA inspection for MP4/MOV (`uuid`), JPEG (`APP11`), and PNG (`caBX`) + `sample-c2pa-invalid.jpg` fixture. Never infer real vs. AI from absent credentials. |
| `FNA-04` | **P0** | Repo root + `templates/` | No `netlify.toml`, no static build script, no playable public sample `.mp4`, and `workspace.js` assumed Python APIs exist. | Build `scripts/build_public_site.py`, `netlify.toml`, and `sample-clip.mp4` + `sample-evidence.jsonl`. Verify `dist/` runs independently via `http.server` with zero console errors or local leaks. |
| `FNA-05` | **P1** | [report.py](../src/camera_system/report.py#L97-L194) (`search_evidence`) | Object findings sharing a frame with relations/alerts disappeared when combining structured filters + query `q`, raw relations vanished when confirmed existed, and equal timestamps lacked deterministic ordering. | Merge raw + confirmed relations, evaluate `q` across objects/relations alongside structured filters, sort chronologically BEFORE `[:cap]` with tie-breaker `(wall_clock, timestamp_seconds, frame_index, job_id, match_kind, summary)`. Verify with unit regression + Flow 2. |
| `FNA-06` | **P1** | [store.py](../src/camera_system/store.py), [app.py](../src/camera_system/app.py), `analyzer.js` | Reviewers lacked scoped case/finding notes with `localStorage` draft backup, explicit save-failure retry, and browser-local video reopen recovery across page refresh. | Add `notes` SQLite table + API + `localStorage` draft store showing `Saving…` / `Saved` / `Failed (draft retained — Retry)` and video-reopen timestamp resume banner. Verify via Flow 3. |
| `FNA-07` | **P1** | [store.py](../src/camera_system/store.py), [app.py](../src/camera_system/app.py), `analyzer.js` | No place comparison workflow, map pin, sourced reference image, manual confirmation/unknown status, or offline/error text fallback existed. | Add `places` SQLite table + API + interactive Places panel with multiple candidates, still preview, map pin, auto text-fallback on map failure, confirmed vs. suggested vs. unknown states. Verify via Flow 5. |
| `FNA-08` | **P1** | [report.py](../src/camera_system/report.py#L15-L31), `analyzer.js` | No pre-export Report Preview existed; `filter_case_audit_entries` dropped `entity`/`note`/`place` entries; export failure did not preserve user selections for retry. | Extend `filter_case_audit_entries` & `render_case_report_html`, build Report Preview with checkboxes + active-case scoping + export retry retaining selections. Verify via pytest + Flow 6 (mobile + keyboard). |
| `FNA-09` | **P2** | [workspace.html](../src/camera_system/templates/workspace.html), [workspace.css](../src/camera_system/templates/workspace.css), [review.html](../src/camera_system/templates/review.html) | Visual UI suffered from heavy AI-slop aesthetics (neon lime glows, tracked-caps eyebrows, WebGL noise, emoji icons, multi-shell fragmentation). | Apply Hallmark + Unslop archival light-first design system with dark mode toggle, crisp SVG line icons, Hairline `loupe` figure on Home only, compact shared review workspace, and mobile sticky "Back to player" bar. |

---

## 5. Complete 24-Frame Design Reference Inventory

Design frames are counted independently of URL routes (`data-runtime` supports `public-static`, browser-local, and local backend seamlessly).

### Part A — 12 Core View Frames (6 Core Views × Desktop 1440×900 & Mobile 390×844)

| # | Frame Name | Size | Entry Action | Primary Action | Return Behavior | Retained State |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | `Home` (Desktop) | 1440×900 | Visit `/` or `/home` | Click **Open sample review** (loads public sample without sign-in) or **Open your evidence** | Navigating back returns to `/` | Theme preference, reduced-motion / FX preference, active case selection |
| 02 | `Home` (Mobile) | 390×844 | Visit `/` at narrow width | Tap **Open sample review** or **Open your evidence** (44px+ hit targets) | Browser Back returns to `/` | Theme preference, reduced-motion preference |
| 03 | `Open evidence` (Desktop) | 1440×900 | Click **Open your evidence** or `/open` | Drop/select `.json`/`.jsonl` + video file to open in browser, OR submit local analysis when backend is connected | Cancel / Back returns to prior view or Home | Selected file queue, per-file status badges, local case assignment |
| 04 | `Open evidence` (Mobile) | 390×844 | Tap **Open your evidence** on mobile | Tap file picker; pick browser-local review vs local analyze | Back button returns to Home or Review | Selected file names, form values, upload status |
| 05 | `Review workspace` (Desktop) | 1440×900 | Click **Open sample review**, search result, or job **Review** (`/review`) | Play/seek video, filter/search findings, select finding to seek timeline & highlight marker | Browser Back or top nav returns preserving review state | Video timestamp, play/pause, selected finding ID, active tab, filters, findings list scroll position |
| 06 | `Review workspace` (Mobile) | 390×844 | Open Review at 390px width | Stacked player above inspector; tap sticky **Back to player (`00:XX.X`)** after inspecting findings/notes | Returns smoothly to player at exact timestamp; Back exits view cleanly | Video timestamp, play/pause, selected finding ID, search query & type chips, list scroll |
| 07 | `Video origin` (Desktop) | 1440×900 | Switch inspector tab to **Origin** or visit `/origin` | Inspect Content Credentials outcome, expand signer/claims/edits, re-verify Media Hash & Audit Chain | Switching back to **Findings** keeps playback & filters | Video timestamp, selected finding, active filters, loaded fixture credentials |
| 08 | `Video origin` (Mobile) | 390×844 | Tap **Origin** tab on narrow screen | Scroll stacked Origin, Media Hash, and Audit Chain cards independently; tap sticky **Back to player** | Tab switch or sticky bar returns to player | Video timestamp, selected finding, filters |
| 09 | `Places` (Desktop) | 1440×900 | Switch inspector tab to **Places** or visit `/places` | Compare selected video still against candidate map pin & sourced picture; confirm candidate, enter manual location, or mark unknown | Switch back to **Findings** or **Report** | Candidate list, selected/confirmed place, reasoning draft, manual coordinates |
| 10 | `Places` (Mobile) | 390×844 | Tap **Places** tab on narrow screen | Compare stacked still & candidate cards; enter reviewer reasoning or toggle text fallback | Sticky **Back to player** or tab switch returns | Confirmed/unknown choice, reasoning draft, playback position |
| 11 | `Report preview` (Desktop) | 1440×900 | Switch inspector tab to **Report** or visit `/report` | Review active-case scope, check/uncheck findings, inspect notes/places/integrity, click Export HTML/JSON/ZIP | Switch tab or Back preserves selections & playback | Active case ID, checked finding IDs, pending export state, review notes |
| 12 | `Report preview` (Mobile) | 390×844 | Tap **Report** tab on narrow screen | Toggle finding checkboxes in vertical cards, export case-scoped report, retry if failed | Sticky **Back to player** or tab switch | Active case ID, checked finding IDs, draft notes |

### Part B — 12 Required State Frames

| # | State Frame | Entry Action | Primary Action | Return Behavior | Retained State |
| --- | --- | --- | --- | --- | --- |
| 13 | `Selected finding` | Click any finding row or timeline marker in Review | Seeks player to `timestamp_seconds`, pulses row & marker (or instant focus highlight in reduced-motion), updates inspector detail & video still | Selecting another row or browser Back restores previous selection & scroll | `selectedFindingId`, `currentTime`, `play/pause`, `searchQuery`, `findingsScrollTop` |
| 14 | `Note draft / save confirmation` | Type into Note composer (`Saving…` → `Saved` or `Failed — Retry`) | Save scoped note to active case & finding/timestamp, or click **Retry save** after simulated/network failure | Refreshing page or switching tabs keeps both persisted notes and unsaved `localStorage` draft | Draft text, case ID, finding/timestamp target, save status banner |
| 15 | `Processing` | Start local upload/analysis or stream capture | View determinate upload bar + live indeterminate stage/frame counter; click **Stop analysis** or **Cancel upload** | After completion, **Open review** jumps directly to `#review` | Active job ID, elapsed frames, cancel handler |
| 16 | `Rejected input` | Select unsupported extension (e.g. `.txt`), >512 MB file, or plate mode with image | Read clear per-file reason (`Choose MP4, MOV, AVI, MKV, WebM, JPG, PNG, JSON, or JSONL`) and replace file or switch mode | Clear rejected item without resetting other queued valid files | Valid queued files, form settings (`case`, `camera`, `tracker`) |
| 17 | `Unavailable preview` | Open saved `.jsonl` without paired video/thumbnails or before local video reopen | View canvas bounding-box schematic stage + banner explaining **Video file required to resume playback at `00:XX.X`** with **Attach / Reopen video** button | Attaching matching video immediately unlocks `<video>` and seeks to saved timestamp | Saved `currentTime`, findings, notes, places, search filters |
| 18 | `Zero search matches` | Enter search term or filter combination matching 0 frames | Read clear **0 matching findings** explanation + click single-action **Reset filters** button | Clicking **Reset filters** or editing query immediately restores chronological matches | Active search input focus, previous list scroll resets cleanly on reset |
| 19 | `Absent credentials` | Inspect sample clip or standard MP4/JPG lacking JUMBF/C2PA boxes in **Origin** | Read **No embedded Content Credentials (Origin unknown)** with explicit disclaimer that absence never implies real vs. AI-generated | Switch to other panels or click **Load tampered credentials fixture** to test failure state | Active media session, hash/audit checks, playback time |
| 20 | `Unverified / validation-failed credentials` | Inspect `sample-c2pa-invalid.jpg` or media with damaged JUMBF digest/untrusted signer | Expand Signer, Signed Claims, Recorded Edits, and concrete validation errors (`Payload SHA-256 mismatch`) while seeing Media Hash & Audit Chain separately | Return to current video's origin status with one click | Current video session, notes, places |
| 21 | `Future inconclusive AI-generation assessment` *(Design reference only)* | Shown only in design documentation / design-reference preview badge — **NOT shipped as an active model classifier** | Displays planned three-way calibration layout (`No automated AI-generation claim — detector absent / inconclusive`), keeping human provenance inspection primary | N/A (not an interactive shipping detector) | Spec reference only (see § 6) |
| 22 | `Multiple place candidates` | Open **Places** tab on public sample or job with 2+ candidates | Compare captured video still beside Candidate A & B (map pin + sourced reference photo + attribution link), enter reasoning, select **Confirm Candidate** | Switching tabs preserves draft reasoning & unconfirmed comparison until saved | Candidate list, active selection highlight, draft reasoning |
| 23 | `Unknown location` | Click **Leave location unknown** in Places panel | Record neutral `unknown` outcome with optional reasoning explaining insufficient visual corroboration; reflected cleanly in Report Preview | Can later switch to a confirmed candidate if new evidence arrives | `unknown` status, reviewer reasoning, case note continuity |
| 24 | `Reduced motion` | Enable OS `prefers-reduced-motion: reduce` or click **Motion: Reduced** toggle in header | Pauses Hairline `loupe` animation (shows clear static figure), disables CSS transitions/pulses, keeps immediate focus indicators & functional seeks | Toggling back or OS setting updates live cleanly | `fieldnote_fx` preference across sessions & refreshes |

---

## 6. Future Capabilities (Design Reference Only — Do Not Ship Fake Claims)

1. **Automated AI-generation / Manipulation Detection (Frame #21):**
   - **Audit result:** No AI-generation / deepfake classifier exists anywhere in `Work-mode`.
   - **Requirement before shipping:** Must use a separately validated, calibrated detector with explicit dataset evaluation, calibration curves, confidence intervals, and an mandatory **Inconclusive** outcome band for re-encoded/cropped footage. Absent Content Credentials must NEVER substitute for or bias this assessment.
2. **Automatic Geolocation / Visual Place Matching Suggestions:**
   - **Audit result:** Current codebase has no geolocation API calls or street-view matching pipeline.
   - **Requirement before shipping:** Must require explicit user opt-in before transmitting any private frame externally (keeping private footage local by default), label external suggestions `Suggested (unverified)`, preserve human confirmation/unknown outcomes, and validate retrieval accuracy on geotagged test clips before enabling automatic candidates.
