# Field Note Analyzer — End-to-End Verification (2026-12-11)

## 1. Automated Verification Summary

| Check | Command | Scope & Outcome |
| --- | --- | --- |
| Lint | `python -m ruff check src tests scripts` | Passed (`All checks passed!`) |
| JS syntax | `node --check` on `workspace.js`, `analyzer.js`, `provenance.js`, `hairline-figure.js` | Passed (Exit `0`, plus inline `review.html` syntax test in `pytest`) |
| Unit & HTTP regression suite | `python -m pytest -q` | **`181 passed, 4 skipped`** (4 skipped are opt-in `RUN_MODEL_TESTS=1` weight tests) |
| Public static build | `python scripts/build_public_site.py --output dist` | Passed (`14 files, 0 leaks`, CSP & byte-range `--serve` preview verified) |
| CPU Docker smoke test | `docker build --target cpu -t fieldnote-cpu-smoke .` + container HTTP checks | Passed (`video: true`, `cuda: false`, `auth_required: true`; `POST /api/demo-job` 201, `/jobs/<id>/review` 200, `/api/jobs/<id>/integrity` 200, `/assets/sample/sample-clip.mp4` 200) |
| GPU Docker smoke test | — | **Skipped** (`torch.cuda.is_available() == False` on host) |

## 2. Six End-to-End Browser Flows

Verified via headless Chromium across two live preview origins:
- **Public Static Preview:** `http://127.0.0.1:8791/` (`dist/`) — **0 console errors, 0 page errors**
- **Local Fieldnote QA Backend:** `http://127.0.0.1:8792/` (`outputs/qa_workspace`) — **0 console errors, 0 page errors**

| Flow | Environment | Observed Result & Evidence |
| --- | --- | --- |
| **1. Public sample** | `8791` (`1440x900`, clean `localStorage`) | Opened without sign-in; Home rendered `Field Note Analyzer`, Hairline loupe illustration, and 4 timeline preview rows. **Open sample review** loaded `sample-clip.mp4`; selecting `possible unattended bag` (`00:08.5`) sought playback to `8.5s` and updated `#fna-selected-detail`. Desktop Review header remained single-row (`58.8px`). |
| **2. Mixed-frame search & Back** | `8791` (`#tab-findings`) | Searching `bicycle` with `Limit 10` returned earliest mixed-frame matches (`00:00.5`..`00:02.5` of 48) rather than tail frames. `nonexistent_zz99` showed `#fna-zero-matches` and reset cleanly. With `Limit 25`, scrolling `#fna-findings-list` to `448.8px`, selecting a finding, switching to `#tab-places`, and calling browser Back restored query `"bicycle"`, limit `"25"`, selected finding, and exact `scrollTop = 448.8`. |
| **3. Interrupted review & recovery** | `8791` (`#tab-notes`, `#open`, `/notes`) | Seeked to `4.5s`, drafted note at `/notes`, switched tabs, and reloaded page -> stayed cleanly on `/notes`, retained draft text, and retained playback timestamp `00:04.5`. With `#fna-simulate-save-fail` checked, Save failed safely with `#fna-note-retry-btn` visible and draft text intact; unchecking and clicking Retry saved into `#fna-notes-list`. Uploading `sample-evidence.jsonl` alone opened partial-success canvas review; attaching `sample-clip.mp4` played local `blob:` video, and refreshing `/review` surfaced `#fna-reopen-banner` (`00:05.6`). |
| **4. Origin, independent integrity & pruning** | `8791` & `8792` | On `8791`, `sample-clip.mp4` reported `ABSENT · ORIGIN UNKNOWN` (no authenticity/AI inference); `#fna-load-invalid-c2pa-btn` inspected `sample-c2pa-invalid.jpg` and reported `VALIDATION FAILED` with signer, claim generator, signed claims, and digest mismatch error. On `8792`, tampered `CASE-ALPHA` job `ca5e0001...` reported `SHA-256 MISMATCH` (`input.mp4`) simultaneously with `Audit Chain VERIFIED (3 ENTRIES)`. Clicking `#prune-storage-btn` on `#history` pruned 1 unassigned job while protecting both case-linked jobs (`protected 2 case-linked job(s)`). |
| **5. Place comparison & map fallback** | `8791` (`#tab-places`) | Rendered video still canvas, Candidate A & B cards with coordinates, reasoning, reference images, SVG map pin, and clickable `<a target="_blank">` OpenStreetMap source links. `#fna-toggle-map-fail-btn` degraded cleanly to coordinate/text fallback with preserved external link; `#fna-place-confirm-btn` marked Candidate A confirmed and `#fna-place-unknown-btn` marked location unknown. |
| **6. Case-scoped report, mobile & keyboard** | `8791` & `8792` (`1440x900` & `390x844`) | `sample-case-courtyard` and `CASE-ALPHA` previews strictly excluded `sample-case-annex` / `BETA_ONLY_*`. With `#fna-simulate-export-fail` checked, export preserved unchecked finding selections and succeeded on `#fna-export-retry-btn`. At `390x844` mobile, `.app-sidebar` collapsed automatically, header scrolled cleanly (`position: static`), `#fna-mobile-sticky-bar` stuck unoccluded at `y: 0`, and zero horizontal overflow occurred (`375.2px <= 390px`). Keyboard-only `Tab`/`Enter` activated all five inspector tabs cleanly. |

## 3. Design Tool Setup Status

| Tool | Role & Verification | Status |
| --- | --- | --- |
| **Hallmark** (`Nutlope/hallmark`, MIT) | Design review & visual hierarchy workflow; 20 files installed at `~/.gemini/config/skills/hallmark/` | **Available globally** |
| **Unslop** (`heydamir/unslop`, CC BY 4.0) | Visual cleanup & anti-slop review; 9 files installed at `~/.gemini/config/skills/unslop/` | **Available globally** |
| **Hairline** (`@lucasmarkes/hairline` v0.5.1, MIT) | Single `loupe` homepage illustration at `src/camera_system/templates/hairline-figure.js` with static SVG `#home-hairline-fallback` | **Installed in Work-mode** |
| **Astryx** (`meta/astryx`, MIT) | Requires React 19+ & StyleX; design token & a11y patterns adopted without migrating vanilla frontend | **Reference only** |
| **21st MCP** (`21st-dev/magic-mcp`, ISC) | Catalog & setup docs verified (`https://21st.dev/api/mcp`); `API_KEY_21ST`/`TWENTYFIRST_API_KEY`/`MAGIC_MCP_API_KEY` not configured | **Blocked** (missing API key) |

## 4. Capability Classification

| Category | Capabilities |
| --- | --- |
| **Verified working (Public Static & Browser-Local)** | Zero-sign-in synthetic sample review, timeline/video seek synchronization, mixed-frame chronological search & reset, `localStorage` note draft/scroll/timestamp recovery with retry & video-reopen prompts, browser `Web Crypto` SHA-256 + binary C2PA/JUMBF parsing (`absent` / `validation_failed`), manual Places comparison + map fallback, active-case-scoped HTML/JSON preview & export retry, `390x844` responsive stacked review, keyboard navigation. |
| **Verified working (Local Processing Backend)** | Multi-user SQLite workspace (`fieldnote.db`), notes & places CRUD synced across case reassignments, independent `/api/jobs/<id>/integrity` (media SHA-256 + binary/optional-SDK C2PA + hash-chained audit ledger), case-linked pruning protection (`/api/workspace/prune`), HTML/ZIP single-case exports (`/cases/<id>/report`, `/cases/<id>/export.zip`), CPU Docker runtime (`video` + UI + integrity + demo), upload/demo/stream APIs & review routes. |
| **Planned / Not Claimed Verified Locally** | Automatic AI-generation detection (frame #21 design reference only; absent credentials leave origin unknown), automatic geolocation candidate lookup (manual reference + external verification workflow implemented), full C2PA X.509 certificate-chain trust verifier (optional `c2pa-python` hook present, not installed locally), live Netlify deploy / `git push` (deferred pending explicit authorization), GPU/CUDA Docker execution (`torch.cuda.is_available() == False` locally). |
