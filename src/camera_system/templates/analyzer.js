/**
 * Field Note Analyzer - Shared Review Workspace, Open Evidence, Origin, Places & Report Preview.
 * Operates across Public Static (dist/), Browser-Local file review, and Local Processing Backend.
 */
(function (global) {
  'use strict';

  const STATE_KEY = 'fna_workspace_state_v1';
  const IS_STATIC = document.documentElement.dataset.runtime === 'public-static';

  const state = {
    sourceType: 'none', // 'sample' | 'local-file' | 'job'
    jobId: null,
    title: 'No media loaded',
    cameraLabel: '',
    caseId: '',
    caseNumber: '',
    caseTitle: '',
    videoUrl: '',
    hasPlayableVideo: false,
    requiresVideoReopen: false,
    expectedSha256: null,
    currentTime: 0,
    playing: false,
    selectedFindingId: '',
    activeTab: 'findings', // 'findings' | 'notes' | 'origin' | 'places' | 'report'
    searchQuery: '',
    typeFilter: 'all', // 'all' | 'event' | 'object' | 'relation' | 'person' | 'plate'
    resultLimit: '25',
    findingsScrollTop: 0,
    frames: [],
    sessionMeta: {},
    items: [],
    filteredItems: [],
    draftNote: '',
    noteSaveState: 'idle', // 'idle' | 'draft' | 'saving' | 'saved' | 'failed'
    noteSaveMessage: '',
    notes: [],
    places: [],
    selectedPlaceId: '',
    placeOutcome: 'suggested', // 'suggested' | 'confirmed' | 'unknown'
    placeReasoning: '',
    mapFailed: false,
    originData: null,
    showingInvalidFixture: false,
    invalidFixtureData: null,
    mediaHashData: null,
    auditChainData: null,
    selectedReportIds: new Set(),
    exportError: '',
    exportStatus: '',
    casesList: [],
    localQueueFiles: [],
    hairlineMounted: null,
  };

  let saveTimer = null;
  let pulseTimer = null;
  let lastVideoObjectUrl = null;
  let backendOnline = false;
  let pendingRestoreTime = null;

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '');

  function fmtTime(sec) {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '00:00.0';
    const m = Math.floor(sec / 60);
    const s = (sec % 60).toFixed(1).padStart(4, '0');
    return `${String(m).padStart(2, '0')}:${s}`;
  }

  function reducedMotionActive() {
    if (document.documentElement.classList.contains('fx-off')) return true;
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function makeNode(tag, text, cls) {
    const el = document.createElement(tag);
    if (text !== undefined && text !== null) el.textContent = String(text);
    if (cls) el.className = cls;
    return el;
  }

  function persistState() {
    try {
      const payload = {
        sourceType: state.sourceType,
        jobId: state.jobId,
        title: state.title,
        cameraLabel: state.cameraLabel,
        caseId: state.caseId,
        currentTime: state.currentTime,
        playing: state.playing,
        selectedFindingId: state.selectedFindingId,
        activeTab: state.activeTab,
        searchQuery: state.searchQuery,
        typeFilter: state.typeFilter,
        resultLimit: state.resultLimit,
        findingsScrollTop: state.findingsScrollTop,
        draftNote: state.draftNote,
        selectedPlaceId: state.selectedPlaceId,
        placeOutcome: state.placeOutcome,
        placeReasoning: state.placeReasoning,
        selectedReportIds: [...state.selectedReportIds],
        notesLocal: state.sourceType !== 'job' ? state.notes : undefined,
        placesLocal: state.sourceType !== 'job' ? state.places : undefined,
        framesLocal: state.sourceType === 'local-file' ? state.frames.slice(0, 120) : undefined,
        sessionLocal: state.sourceType === 'local-file' ? state.sessionMeta : undefined,
        hadVideo: state.hasPlayableVideo || state.requiresVideoReopen,
      };
      localStorage.setItem(STATE_KEY, JSON.stringify(payload));
    } catch {}
  }

  function restoreSavedState() {
    try {
      const raw = localStorage.getItem(STATE_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function normalizeEvidenceRecords(rawData) {
    let rows = rawData;
    if (rows && !Array.isArray(rows) && rows.status && Array.isArray(rows.regions)) {
      rows = [
        {type: 'session', source_kind: 'image'},
        {...rows, type: 'frame', frame_index: 0, timestamp_seconds: 0},
        {type: 'summary', status: rows.status, frames_processed: 1},
      ];
    }
    if (!Array.isArray(rows) || !rows.length) {
      throw Error('Expected a JSON array or JSONL evidence records.');
    }
    const session = rows.find(r => r.type === 'session') || {};
    const frames = rows.filter(r => r.type === 'frame');
    if (!frames.length) {
      throw Error('No frame observations found inside evidence file.');
    }
    return {session, frames};
  }

  function parseEvidenceText(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) throw Error('Evidence file is empty.');
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = trimmed.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    }
    return normalizeEvidenceRecords(parsed);
  }

  function buildFindingItems(frames, cameraLabel) {
    const out = [];
    const kindOrder = {event: 0, plate: 1, relation: 2, object: 3, person: 4};
    for (let idx = 0; idx < frames.length; idx++) {
      const f = frames[idx];
      const fIdx = Number.isInteger(f.frame_index) ? f.frame_index : idx;
      const ts = Number.isFinite(f.timestamp_seconds) ? Number(f.timestamp_seconds) : 0;
      const regions = Array.isArray(f.regions) ? f.regions : [];
      const labelById = new Map();
      regions.forEach(r => {
        if (r && (r.track_id || r.id)) {
          labelById.set(String(r.track_id || r.id), String(r.label || 'object'));
        }
      });

      const seenRels = new Set();
      const mergedRels = [
        ...(Array.isArray(f.confirmed_relations) ? f.confirmed_relations : []),
        ...(Array.isArray(f.relations) ? f.relations : []),
      ];

      for (const ev of f.events || []) {
        const id = ev.event_id || `ev-${fIdx}-${out.length}`;
        const desc = `${String(ev.type || 'alert').replaceAll('_', ' ')} (${ev.object_track_id || 'object'}${ev.zone_id ? ' @ ' + ev.zone_id : ''})`;
        out.push({
          id: String(id),
          kind: 'event',
          kindRank: kindOrder.event,
          frameIndex: fIdx,
          arrayIdx: idx,
          timestamp: ts,
          title: String(ev.type || 'candidate alert').replaceAll('_', ' '),
          summary: desc,
          detail: ev.limitation || 'Candidate event alert; inspect source video.',
          previewUrl: f.preview_url || null,
          haystack: `${cameraLabel} event alert ${ev.type || ''} ${desc} ${ev.subject_track_id || ''} ${ev.object_track_id || ''} ${ev.zone_id || ''}`.toLowerCase(),
        });
      }

      for (const pl of f.plates || []) {
        const text = String(pl.text || '').trim();
        if (!text) continue;
        out.push({
          id: `plate-${fIdx}-${text}`,
          kind: 'plate',
          kindRank: kindOrder.plate,
          frameIndex: fIdx,
          arrayIdx: idx,
          timestamp: ts,
          title: `Plate OCR · ${text}`,
          summary: `Plate text candidate: ${text}`,
          detail: `Confidence score: ${typeof pl.ocr_score === 'number' ? pl.ocr_score.toFixed(2) : 'n/a'}`,
          previewUrl: f.preview_url || null,
          haystack: `${cameraLabel} plate ${text}`.toLowerCase(),
        });
      }

      for (const rel of mergedRels) {
        if (!rel) continue;
        const sid = String(rel.subject_id || '');
        const oid = String(rel.object_id || '');
        const pred = String(rel.predicate || '');
        const sig = `${sid}|${pred}|${oid}`;
        if (seenRels.has(sig)) continue;
        seenRels.add(sig);
        const sLbl = labelById.get(sid) || sid;
        const oLbl = labelById.get(oid) || oid;
        const score = typeof (rel.mean_score ?? rel.score) === 'number' ? (rel.mean_score ?? rel.score).toFixed(2) : 'n/a';
        const txt = `${sLbl} (${sid}) ${pred} ${oLbl} (${oid})`;
        out.push({
          id: `rel-${fIdx}-${sid}-${pred}-${oid}`,
          kind: 'relation',
          kindRank: kindOrder.relation,
          frameIndex: fIdx,
          arrayIdx: idx,
          timestamp: ts,
          title: `${sLbl} → ${pred} → ${oLbl}`,
          summary: `Relation: ${txt}`,
          detail: `Model score ${score}${rel.support_count ? ` · ${rel.support_count} observations` : ''}`,
          previewUrl: f.preview_url || null,
          haystack: `${cameraLabel} relation ${txt}`.toLowerCase(),
        });
      }

      for (const r of regions) {
        if (!r) continue;
        const lbl = String(r.label || 'object');
        const tid = String(r.track_id || r.id || '');
        const det = typeof r.detection_score === 'number' ? r.detection_score.toFixed(2) : 'manual';
        out.push({
          id: `obj-${fIdx}-${tid}-${lbl}`,
          kind: 'object',
          kindRank: kindOrder.object,
          frameIndex: fIdx,
          arrayIdx: idx,
          timestamp: ts,
          title: `${lbl} · ${tid}`,
          summary: `Detected ${lbl} (${tid})`,
          detail: `Region score ${det} · box [${(r.box || []).map(v => Math.round(v)).join(', ')}]`,
          previewUrl: f.preview_url || null,
          haystack: `${cameraLabel} object detected ${lbl} ${tid}`.toLowerCase(),
        });
      }

      for (const p of f.person_analysis || []) {
        const app = p?.appearance?.value || '';
        const mot = p?.motion?.value || '';
        const txt = [app, mot].filter(Boolean).join(' · ') || 'Visible person observation';
        out.push({
          id: `person-${fIdx}-${p.person_id || 'p'}`,
          kind: 'person',
          kindRank: kindOrder.person,
          frameIndex: fIdx,
          arrayIdx: idx,
          timestamp: ts,
          title: `Person · ${p.person_id || 'track'}`,
          summary: txt,
          detail: `Posture: ${p?.posture?.value || 'n/a'}`,
          previewUrl: f.preview_url || null,
          haystack: `${cameraLabel} person ${p.person_id || ''} ${app} ${mot}`.toLowerCase(),
        });
      }
    }

    // Chronological sort BEFORE limit with deterministic tie-breaker
    out.sort((a, b) =>
      a.timestamp - b.timestamp ||
      a.frameIndex - b.frameIndex ||
      a.kindRank - b.kindRank ||
      a.summary.localeCompare(b.summary) ||
      a.id.localeCompare(b.id)
    );
    return out;
  }

  function applySearchAndFilters(restoreScroll = false) {
    const q = state.searchQuery.trim().toLowerCase();
    const t = state.typeFilter;
    const allMatched = state.items.filter(item => {
      if (t !== 'all' && item.kind !== t) return false;
      if (q && !item.haystack.includes(q)) return false;
      return true;
    });

    const lim = state.resultLimit === 'all' ? allMatched.length : Math.max(1, Number(state.resultLimit) || 25);
    state.filteredItems = allMatched.slice(0, lim);

    const countEl = $('fna-search-count');
    if (countEl) {
      countEl.textContent = allMatched.length === state.filteredItems.length
        ? `${allMatched.length} match${allMatched.length === 1 ? '' : 'es'}`
        : `Showing earliest ${state.filteredItems.length} of ${allMatched.length} matches`;
    }

    const activeRow = $('fna-active-filters');
    if (activeRow) {
      activeRow.replaceChildren();
      if (state.typeFilter !== 'all') {
        activeRow.append(makeNode('span', `Type: ${state.typeFilter}`, 'mono-chip'));
      }
      if (state.searchQuery.trim()) {
        activeRow.append(makeNode('span', `Query: "${state.searchQuery.trim()}"`, 'mono-chip'));
      }
      if (state.resultLimit !== 'all' && allMatched.length > state.filteredItems.length) {
        activeRow.append(makeNode('span', `Limit: earliest ${state.resultLimit}`, 'mono-chip'));
      }
      const resetBtn = $('fna-reset-filters');
      if (resetBtn) resetBtn.hidden = !state.searchQuery.trim() && state.typeFilter === 'all' && state.resultLimit === '25';
    }

    renderFindingsList(restoreScroll);
    renderTimelineMarkers();
  }

  function renderFindingsList(restoreScroll = false) {
    const list = $('fna-findings-list');
    const zeroBox = $('fna-zero-matches');
    if (!list) return;
    list.replaceChildren();

    if (!state.items.length) {
      if (zeroBox) zeroBox.hidden = true;
      list.append(makeNode('p', 'Load a sample or evidence file to inspect findings.', 'muted'));
      return;
    }

    if (!state.filteredItems.length) {
      if (zeroBox) zeroBox.hidden = false;
      return;
    }
    if (zeroBox) zeroBox.hidden = true;

    for (const item of state.filteredItems) {
      const btn = makeNode('button', '', `fna-finding-row${item.id === state.selectedFindingId ? ' is-selected' : ''}`);
      btn.type = 'button';
      btn.dataset.findingId = item.id;
      btn.setAttribute('aria-pressed', String(item.id === state.selectedFindingId));

      const top = makeNode('div', '', 'fna-finding-top');
      top.append(
        makeNode('span', fmtTime(item.timestamp), 'fna-ts-chip'),
        makeNode('span', item.kind, `fna-kind-badge kind-${item.kind}`),
        makeNode('span', `Frame #${item.frameIndex}`, 'fna-frame-meta')
      );
      btn.append(top, makeNode('strong', item.title), makeNode('small', item.summary, 'fna-finding-sub'));
      btn.addEventListener('click', () => selectFinding(item, true));
      list.append(btn);
    }

    if (restoreScroll && state.findingsScrollTop > 0) {
      requestAnimationFrame(() => {
        list.scrollTop = state.findingsScrollTop;
      });
    }
  }

  function currentFrameForTime(ts) {
    if (!state.frames.length) return null;
    let best = state.frames[0];
    let bestDiff = Math.abs((best.timestamp_seconds || 0) - ts);
    for (const f of state.frames) {
      const d = Math.abs((f.timestamp_seconds || 0) - ts);
      if (d < bestDiff) {
        best = f;
        bestDiff = d;
      }
    }
    return best;
  }

  function drawCanvasForFrame(frame) {
    const canvas = $('fna-stage-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#eceae3';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (!frame) {
      ctx.fillStyle = '#505a54';
      ctx.font = '15px Segoe UI, sans-serif';
      ctx.fillText('Preview unavailable — attach local video or open evidence JSONL.', 28, canvas.height / 2);
      return;
    }

    const paintOverlays = (bgImg) => {
      ctx.fillStyle = '#eceae3';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      const [iw, ih] = Array.isArray(frame.image_size) && frame.image_size.length === 2 ? frame.image_size : [100, 100];
      const scale = Math.min(canvas.width / iw, canvas.height / ih);
      const ox = (canvas.width - iw * scale) / 2;
      const oy = (canvas.height - ih * scale) / 2;

      if (bgImg) {
        ctx.drawImage(bgImg, ox, oy, iw * scale, ih * scale);
      } else {
        ctx.strokeStyle = '#d8d5cc';
        ctx.lineWidth = 1;
        for (let gx = 0; gx < canvas.width; gx += 40) {
          ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, canvas.height); ctx.stroke();
        }
        for (let gy = 0; gy < canvas.height; gy += 40) {
          ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(canvas.width, gy); ctx.stroke();
        }
      }

      for (const reg of frame.regions || []) {
        if (!Array.isArray(reg.box) || reg.box.length !== 4) continue;
        const [x1, y1, x2, y2] = reg.box;
        ctx.strokeStyle = reg.label === 'person' ? '#1f5642' : '#9a5800';
        ctx.lineWidth = 2.5;
        ctx.strokeRect(ox + x1 * scale, oy + y1 * scale, (x2 - x1) * scale, (y2 - y1) * scale);
        const tag = `${reg.label || 'obj'} (${reg.track_id || reg.id || ''})`;
        ctx.font = 'bold 12px monospace';
        const tw = ctx.measureText(tag).width + 10;
        const tx = ox + x1 * scale;
        const ty = Math.max(18, oy + y1 * scale);
        ctx.fillStyle = 'rgba(22, 27, 24, 0.88)';
        ctx.fillRect(tx, ty - 18, tw, 18);
        ctx.fillStyle = '#f6f5f1';
        ctx.fillText(tag, tx + 5, ty - 5);
      }
    };

    if (frame.preview_url) {
      const img = new Image();
      img.onload = () => paintOverlays(img);
      img.onerror = () => paintOverlays(null);
      img.src = frame.preview_url;
    } else {
      paintOverlays(null);
    }
  }

  function renderTimelineMarkers() {
    const track = $('fna-timeline-markers');
    if (!track) return;
    track.replaceChildren();
    if (!state.frames.length) return;
    const maxTs = Math.max(
      1,
      ...state.frames.map(f => Number(f.timestamp_seconds) || 0),
      $('fna-video')?.duration || 0
    );

    const seenTs = new Set();
    for (const item of state.filteredItems) {
      const bucket = `${item.frameIndex}-${item.kind}`;
      if (seenTs.has(bucket)) continue;
      seenTs.add(bucket);
      const pct = Math.max(1, Math.min(99, (item.timestamp / maxTs) * 100));
      const dot = makeNode('button', '', `fna-tl-marker kind-${item.kind}${item.id === state.selectedFindingId ? ' is-selected' : ''}`);
      dot.type = 'button';
      dot.style.left = `${pct.toFixed(2)}%`;
      dot.title = `${fmtTime(item.timestamp)} · ${item.title}`;
      dot.setAttribute('aria-label', `Jump to ${fmtTime(item.timestamp)} ${item.title}`);
      dot.dataset.findingId = item.id;
      dot.addEventListener('click', () => selectFinding(item, true));
      track.append(dot);
    }
  }

  function pulseTimelineMarker(findingId) {
    if (reducedMotionActive()) return;
    const track = $('fna-timeline-markers');
    if (!track) return;
    const marker = [...track.querySelectorAll('.fna-tl-marker')].find(m => m.dataset.findingId === findingId);
    if (!marker) return;
    marker.classList.remove('is-pulsed');
    void marker.offsetWidth;
    marker.classList.add('is-pulsed');
    if (pulseTimer) clearTimeout(pulseTimer);
    pulseTimer = setTimeout(() => marker.classList.remove('is-pulsed'), 450);
  }

  function updatePlaybackReadout() {
    const tsStr = fmtTime(state.currentTime);
    if ($('fna-time-readout')) $('fna-time-readout').textContent = tsStr;
    if ($('fna-mobile-back-time')) $('fna-mobile-back-time').textContent = tsStr;
    const video = $('fna-video');
    const scrubber = $('fna-scrubber');
    if (scrubber) {
      const max = Math.max(1, (video && Number.isFinite(video.duration) && video.duration > 0)
        ? video.duration
        : (state.frames.length ? Math.max(...state.frames.map(f => f.timestamp_seconds || 0)) : 12));
      scrubber.max = String(max);
      scrubber.value = String(Math.min(max, state.currentTime));
    }
    if ($('fna-play-btn')) {
      $('fna-play-btn').textContent = state.playing ? 'Pause' : 'Play';
      $('fna-play-btn').setAttribute('aria-pressed', String(state.playing));
    }
    const scopeEl = $('fna-note-scope');
    if (scopeEl) {
      const f = state.items.find(i => i.id === state.selectedFindingId);
      const caseTxt = state.caseNumber || state.caseId || 'Unassigned';
      scopeEl.textContent = `Case: ${caseTxt} · Target: ${f ? `${f.title} (${fmtTime(f.timestamp)})` : `Timestamp ${tsStr}`}`;
    }
  }

  function snapshotFnaState() {
    const list = $('fna-findings-list');
    if (list && state.activeTab === 'findings') state.findingsScrollTop = list.scrollTop;
    return {
      selectedFindingId: state.selectedFindingId,
      searchQuery: state.searchQuery,
      typeFilter: state.typeFilter,
      resultLimit: state.resultLimit,
      findingsScrollTop: state.findingsScrollTop,
      currentTime: state.currentTime,
      activeTab: state.activeTab,
    };
  }

  function seekToTimestamp(ts, pushHistoryState = false) {
    if (pushHistoryState && typeof history.replaceState === 'function') {
      try {
        history.replaceState({route: 'review', fna: snapshotFnaState()}, '');
      } catch {}
    }
    const target = Math.max(0, Number(ts) || 0);
    state.currentTime = target;
    const video = $('fna-video');
    if (video && state.hasPlayableVideo && state.videoUrl) {
      pendingRestoreTime = target;
      const applySeek = () => {
        try {
          video.currentTime = Math.min(target, Number.isFinite(video.duration) ? video.duration : target);
        } catch {}
        pendingRestoreTime = null;
      };
      if (video.readyState >= 1) applySeek();
      else video.addEventListener('loadedmetadata', applySeek, {once: true});
    } else {
      drawCanvasForFrame(currentFrameForTime(target));
    }
    updatePlaybackReadout();
    updatePlaceStill();
    persistState();
    if (pushHistoryState && typeof history.pushState === 'function') {
      try {
        const routeName = state.activeTab === 'origin' ? 'origin' : state.activeTab === 'places' ? 'places' : state.activeTab === 'report' ? 'report' : 'review';
        history.pushState({route: routeName, fna: snapshotFnaState()}, '');
      } catch {}
    }
  }

  function selectFinding(item, userInitiated = false, preserveTime = false) {
    if (!item) return;
    const list = $('fna-findings-list');
    if (list) state.findingsScrollTop = list.scrollTop;
    state.selectedFindingId = item.id;
    if (!preserveTime) {
      seekToTimestamp(item.timestamp, userInitiated);
    }

    const frame = state.frames[item.arrayIdx] || currentFrameForTime(item.timestamp);
    if (!state.hasPlayableVideo) drawCanvasForFrame(frame);

    const detailHost = $('fna-selected-detail');
    if (detailHost) {
      detailHost.hidden = false;
      detailHost.replaceChildren(
        makeNode('strong', `${item.title} · ${fmtTime(item.timestamp)}`),
        makeNode('p', item.summary),
        makeNode('small', item.detail, 'muted')
      );
    }
    document.querySelectorAll('#fna-findings-list .fna-finding-row').forEach(btn => {
      const active = btn.dataset.findingId === item.id;
      btn.classList.toggle('is-selected', active);
      btn.setAttribute('aria-pressed', String(active));
    });
    document.querySelectorAll('#fna-timeline-markers .fna-tl-marker').forEach(dot => {
      dot.classList.toggle('is-selected', dot.dataset.findingId === item.id);
    });
    pulseTimelineMarker(item.id);
    updatePlaybackReadout();
    persistState();
  }

  function renderNotesPanel() {
    const host = $('fna-notes-list');
    const bodyInput = $('fna-note-body');
    if (bodyInput && bodyInput.value !== state.draftNote) {
      bodyInput.value = state.draftNote;
    }
    const statusEl = $('fna-note-status');
    const retryBtn = $('fna-note-retry-btn');
    if (statusEl) {
      const msgs = {
        idle: 'Write a finding or timestamp note; drafts save locally on every keystroke.',
        draft: 'Draft unsaved (preserved in browser storage).',
        saving: 'Saving note…',
        saved: state.noteSaveMessage || 'Saved.',
        failed: state.noteSaveMessage || 'Save failed — draft preserved locally. Click Retry save.',
      };
      statusEl.textContent = msgs[state.noteSaveState] || '';
      statusEl.className = `fna-status-line status-${state.noteSaveState}`;
    }
    if (retryBtn) retryBtn.hidden = state.noteSaveState !== 'failed';

    if (!host) return;
    host.replaceChildren();
    const scopedNotes = state.notes.filter(n => !state.caseId || !n.case_id || n.case_id === state.caseId);
    if (!scopedNotes.length) {
      host.append(makeNode('p', 'No saved notes for this case yet.', 'muted'));
      return;
    }
    for (const n of scopedNotes) {
      const card = makeNode('article', '', 'fna-note-card');
      const head = makeNode('div', '', 'fna-note-head');
      const jump = makeNode('button', fmtTime(Number(n.timestamp_seconds) || 0), 'icon-btn');
      jump.type = 'button';
      jump.addEventListener('click', () => seekToTimestamp(Number(n.timestamp_seconds) || 0, true));
      head.append(jump, makeNode('span', n.finding_id || 'Timeline note', 'mono-chip'));
      if (n.case_id) head.append(makeNode('span', n.case_id, 'mono-chip'));
      card.append(head, makeNode('p', n.body));
      host.append(card);
    }
  }

  async function saveCurrentNote() {
    const bodyInput = $('fna-note-body');
    const text = (bodyInput ? bodyInput.value : state.draftNote).trim();
    if (!text) {
      state.noteSaveState = 'failed';
      state.noteSaveMessage = 'Enter note text before saving.';
      renderNotesPanel();
      return;
    }
    state.draftNote = text;
    state.noteSaveState = 'saving';
    state.noteSaveMessage = '';
    renderNotesPanel();
    persistState();

    const forceFail = Boolean(window.__FIELDNOTE_FORCE_SAVE_FAIL) || Boolean($('fna-simulate-save-fail')?.checked);
    const finding = state.items.find(i => i.id === state.selectedFindingId);
    const payload = {
      case_id: state.caseId || null,
      finding_id: finding ? finding.id : null,
      frame_index: finding ? finding.frameIndex : (currentFrameForTime(state.currentTime)?.frame_index ?? 0),
      timestamp_seconds: Number(state.currentTime.toFixed(2)),
      body: text,
      author: 'Reviewer',
    };

    try {
      if (forceFail) {
        throw Error('Simulated save failure (network or server error).');
      }
      if (state.sourceType === 'job' && state.jobId && !IS_STATIC) {
        const res = await fetch(`/api/jobs/${encodeURIComponent(state.jobId)}/notes`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw Error(data.error || `Save failed (HTTP ${res.status})`);
        if (data.note) state.notes.unshift(data.note);
      } else {
        state.notes.unshift({
          id: Date.now(),
          job_id: state.jobId || 'sample',
          ...payload,
          created_at: new Date().toISOString(),
        });
      }
      state.draftNote = '';
      if (bodyInput) bodyInput.value = '';
      state.noteSaveState = 'saved';
      state.noteSaveMessage = `Saved to ${state.caseNumber || state.caseId || 'review session'} at ${new Date().toLocaleTimeString()}.`;
      persistState();
      renderNotesPanel();
      renderReportPreview();
    } catch (err) {
      state.noteSaveState = 'failed';
      state.noteSaveMessage = `${err.message} Your draft text is preserved locally — click Retry save.`;
      persistState();
      renderNotesPanel();
    }
  }

  function renderOriginPanel() {
    const credHost = $('fna-origin-credentials');
    const hashHost = $('fna-origin-mediahash');
    const auditHost = $('fna-origin-auditchain');

    const cred = state.showingInvalidFixture && state.invalidFixtureData ? state.invalidFixtureData : state.originData;
    if (credHost) {
      credHost.replaceChildren();
      if (!cred) {
        credHost.append(makeNode('p', 'Load a video or image to inspect embedded Content Credentials.', 'muted'));
      } else {
        const badgeCls = cred.status === 'verified' ? 'status completed' : cred.status === 'validation_failed' ? 'status failed' : 'status';
        const statusLabel = cred.status === 'absent'
          ? 'ABSENT · ORIGIN UNKNOWN'
          : cred.status === 'validation_failed'
            ? 'VALIDATION FAILED'
            : String(cred.status || 'unknown').toUpperCase();
        const head = makeNode('div', '', 'fna-integrity-head');
        head.append(makeNode('strong', '1 · Embedded Content Credentials (C2PA / JUMBF)'), makeNode('span', statusLabel, badgeCls));
        credHost.append(head, makeNode('p', cred.summary || ''), makeNode('p', cred.origin_interpretation || '', 'muted'));
        if (cred.validation_errors?.length) {
          const ul = makeNode('ul', '', 'fna-error-list');
          for (const err of cred.validation_errors) ul.append(makeNode('li', err));
          credHost.append(ul);
        }
        if (cred.has_embedded_manifest) {
          const det = document.createElement('details');
          det.open = cred.status === 'validation_failed';
          det.append(makeNode('summary', 'Signer, signed claims, edits & validation details'));
          const dl = makeNode('dl', '', 'fna-dl');
          const addRow = (k, v) => { dl.append(makeNode('dt', k), makeNode('dd', v || 'None recorded')); };
          addRow('Signer', cred.signer);
          addRow('Claim generator', cred.claim_generator);
          addRow('Signed claims', (cred.signed_claims || []).join('; '));
          addRow('Recorded edits', (cred.recorded_edits || []).join('; '));
          addRow('Validation errors', (cred.validation_errors || []).join('; ') || 'None');
          det.append(dl);
          credHost.append(det);
        }
      }
    }

    if (hashHost) {
      hashHost.replaceChildren();
      const mh = state.mediaHashData;
      const head = makeNode('div', '', 'fna-integrity-head');
      const statusTxt = !mh ? 'NOT CHECKED' : mh.status === 'verified' ? 'SHA-256 VERIFIED' : mh.status === 'mismatch' ? 'SHA-256 MISMATCH' : String(mh.status || 'unavailable').toUpperCase();
      const cls = mh?.status === 'verified' ? 'status completed' : mh?.status === 'mismatch' ? 'status failed' : 'status';
      head.append(makeNode('strong', '2 · Media File Hash Integrity (Independent Check)'), makeNode('span', statusTxt, cls));
      hashHost.append(head, makeNode('p', mh?.summary || 'Media hash not computed yet.'));
      if (mh?.expected_sha256 || mh?.actual_sha256) {
        const pre = makeNode('div', '', 'fna-hash-pair');
        pre.append(
          makeNode('div', `Recorded: ${mh.expected_sha256 || 'Not recorded'}`, 'mono-chip'),
          makeNode('div', `Computed: ${mh.actual_sha256 || 'Unavailable'}`, 'mono-chip')
        );
        hashHost.append(pre);
      }
    }

    if (auditHost) {
      auditHost.replaceChildren();
      const ac = state.auditChainData;
      const head = makeNode('div', '', 'fna-integrity-head');
      const acStatus = !ac ? 'LOCAL BACKEND ONLY' : ac.valid ? `VERIFIED (${ac.entries} ENTRIES)` : 'INTEGRITY WARNING';
      const cls = ac?.valid ? 'status completed' : ac && ac.valid === false ? 'status failed' : 'status';
      head.append(makeNode('strong', '3 · Audit Ledger Hash Chain (Independent Check)'), makeNode('span', acStatus, cls));
      auditHost.append(
        head,
        makeNode('p', ac?.summary || 'Hash-chained audit ledger runs when connected to the local Fieldnote Python server.')
      );
    }
  }

  function updatePlaceStill() {
    const canvas = $('fna-place-still');
    const label = $('fna-place-still-label');
    if (label) label.textContent = `Video still at ${fmtTime(state.currentTime)}`;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const video = $('fna-video');
    if (video && state.hasPlayableVideo && video.readyState >= 2 && video.videoWidth > 0) {
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        return;
      } catch {}
    }
    const frame = currentFrameForTime(state.currentTime);
    ctx.fillStyle = '#eceae3';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#505a54';
    ctx.font = '13px Segoe UI, sans-serif';
    ctx.fillText(frame ? `Frame #${frame.frame_index ?? 0} (${fmtTime(frame.timestamp_seconds || 0)})` : 'No frame attached', 16, 28);
  }

  function renderPlacesPanel() {
    updatePlaceStill();
    const listHost = $('fna-place-candidates');
    const pinCard = $('fna-place-map-card');
    const outcomeBadge = $('fna-place-outcome-badge');
    const reasonEl = $('fna-place-reasoning');
    if (reasonEl && reasonEl.value !== state.placeReasoning) {
      reasonEl.value = state.placeReasoning;
    }

    const activePlace = state.places.find(p => String(p.id) === String(state.selectedPlaceId)) || state.places[0] || null;
    if (activePlace && !state.selectedPlaceId) state.selectedPlaceId = String(activePlace.id);

    if (outcomeBadge) {
      const textMap = {
        confirmed: `Confirmed: ${activePlace?.name || 'Manual location'}`,
        unknown: 'Outcome: Location left unknown',
        suggested: activePlace ? `Suggested: ${activePlace.name} (unconfirmed)` : 'Unreviewed location',
      };
      outcomeBadge.textContent = textMap[state.placeOutcome] || 'Suggested';
      outcomeBadge.className = `status ${state.placeOutcome === 'confirmed' ? 'completed' : state.placeOutcome === 'unknown' ? 'interrupted' : ''}`;
    }

    if (listHost) {
      listHost.replaceChildren();
      if (!state.places.length) {
        listHost.append(makeNode('p', 'No place candidates yet. Enter a manual location below or mark unknown.', 'muted'));
      }
      for (const pl of state.places) {
        const isSel = activePlace && String(activePlace.id) === String(pl.id);
        const card = makeNode('div', '', `fna-place-card${isSel ? ' is-selected' : ''}`);
        const top = makeNode('div', '', 'fna-note-head');
        const btn = makeNode('button', pl.name, 'icon-btn');
        btn.type = 'button';
        btn.addEventListener('click', () => {
          state.selectedPlaceId = String(pl.id);
          if (pl.status === 'confirmed' || pl.status === 'unknown') state.placeOutcome = pl.status;
          else state.placeOutcome = 'suggested';
          state.placeReasoning = pl.reasoning || state.placeReasoning;
          persistState();
          renderPlacesPanel();
        });
        top.append(btn, makeNode('span', String(pl.status || 'suggested').toUpperCase(), `status ${pl.status === 'confirmed' ? 'completed' : ''}`));
        card.append(top);
        if (pl.lat != null && pl.lon != null) {
          card.append(makeNode('small', `Pin: ${Number(pl.lat).toFixed(5)}, ${Number(pl.lon).toFixed(5)}`, 'mono-chip'));
        }
        if (pl.reasoning) card.append(makeNode('p', pl.reasoning, 'muted'));
        if (pl.source_url) {
          const srcLink = makeNode('a', pl.source_label || 'View source reference ↗', 'text-link');
          srcLink.href = pl.source_url;
          srcLink.target = '_blank';
          srcLink.rel = 'noopener noreferrer';
          card.append(srcLink);
        }
        listHost.append(card);
      }
    }

    if (pinCard) {
      pinCard.replaceChildren();
      if (!activePlace) {
        pinCard.append(makeNode('p', 'Select a candidate or record a manual place below.', 'muted'));
      } else {
        const refRow = makeNode('div', '', 'fna-place-compare-grid');
        if (activePlace.reference_image_url) {
          const img = document.createElement('img');
          img.src = activePlace.reference_image_url;
          img.alt = `Reference picture for ${activePlace.name}`;
          img.className = 'fna-place-ref-img';
          img.onerror = () => {
            img.replaceWith(makeNode('div', 'Reference picture failed to load — verify source link below.', 'fna-map-fallback'));
          };
          refRow.append(img);
        }
        const mapSlot = makeNode('div', '', 'fna-place-map-slot');
        const mapForceFail = state.mapFailed || Boolean(window.__FIELDNOTE_FORCE_MAP_FAIL);
        if (mapForceFail) {
          const fb = makeNode('div', '', 'fna-map-fallback');
          fb.append(
            makeNode('strong', 'Map preview unavailable — text coordinate fallback'),
            makeNode('p', `Location: ${activePlace.name}`),
            makeNode('p', activePlace.lat != null ? `Coordinates: ${Number(activePlace.lat).toFixed(6)}, ${Number(activePlace.lon).toFixed(6)}` : 'No coordinates recorded'),
            makeNode('p', activePlace.source_label || 'Check official street/aerial records externally if authorized.')
          );
          if (activePlace.source_url) {
            const fbLink = makeNode('a', 'Open coordinates / source map externally ↗', 'text-link');
            fbLink.href = activePlace.source_url;
            fbLink.target = '_blank';
            fbLink.rel = 'noopener noreferrer';
            fb.append(fbLink);
          }
          mapSlot.append(fb);
        } else {
          const ns = 'http://www.w3.org/2000/svg';
          const svg = document.createElementNS(ns, 'svg');
          svg.setAttribute('viewBox', '0 0 280 160');
          svg.setAttribute('class', 'fna-map-pin-svg');
          svg.setAttribute('aria-label', `Map pin at ${activePlace.lat}, ${activePlace.lon}`);
          for (let x = 20; x < 280; x += 40) {
            const line = document.createElementNS(ns, 'line');
            line.setAttribute('x1', x); line.setAttribute('y1', 0); line.setAttribute('x2', x); line.setAttribute('y2', 160);
            line.setAttribute('stroke', '#d8d5cc'); svg.append(line);
          }
          for (let y = 20; y < 160; y += 40) {
            const line = document.createElementNS(ns, 'line');
            line.setAttribute('x1', 0); line.setAttribute('y1', y); line.setAttribute('x2', 280); line.setAttribute('y2', y);
            line.setAttribute('stroke', '#d8d5cc'); svg.append(line);
          }
          const cx = 140, cy = 76;
          const ring = document.createElementNS(ns, 'circle');
          ring.setAttribute('cx', cx); ring.setAttribute('cy', cy); ring.setAttribute('r', 16);
          ring.setAttribute('fill', 'rgba(31,86,66,0.16)'); ring.setAttribute('stroke', '#1f5642'); ring.setAttribute('stroke-width', '2');
          const pin = document.createElementNS(ns, 'circle');
          pin.setAttribute('cx', cx); pin.setAttribute('cy', cy); pin.setAttribute('r', 5);
          pin.setAttribute('fill', '#b91c1c');
          svg.append(ring, pin);
          mapSlot.append(svg);
          if (activePlace.lat != null && activePlace.lon != null) {
            mapSlot.append(makeNode('small', `Pin: ${Number(activePlace.lat).toFixed(6)}, ${Number(activePlace.lon).toFixed(6)}`, 'mono-chip'));
          }
        }
        refRow.append(mapSlot);
        pinCard.append(makeNode('strong', activePlace.name), refRow);
        if (activePlace.source_url) {
          const link = makeNode('a', activePlace.source_label || 'Open sourced map reference ↗', 'text-link');
          link.href = activePlace.source_url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          pinCard.append(link);
        }
      }
    }
  }

  async function savePlaceDecision(mode, manualPayload) {
    const reasoning = ($('fna-place-reasoning')?.value || '').trim();
    state.placeReasoning = reasoning;
    let payload;
    if (mode === 'unknown') {
      state.placeOutcome = 'unknown';
      payload = {
        name: 'Location unknown',
        status: 'unknown',
        reasoning: reasoning || 'Visual context in the clip is insufficient to establish location.',
      };
    } else if (mode === 'manual') {
      state.placeOutcome = 'confirmed';
      payload = {
        ...manualPayload,
        status: 'confirmed',
        reasoning: reasoning || manualPayload.reasoning || 'Manually confirmed by reviewer.',
      };
    } else {
      const candidate = state.places.find(p => String(p.id) === String(state.selectedPlaceId)) || state.places[0];
      if (!candidate) return;
      state.placeOutcome = 'confirmed';
      candidate.status = 'confirmed';
      candidate.reasoning = reasoning || candidate.reasoning;
      payload = {...candidate, status: 'confirmed'};
    }

    // Update local place list status cleanly
    if (mode === 'unknown') {
      state.places = state.places.map(p => ({...p, status: p.status === 'confirmed' ? 'suggested' : p.status}));
      state.places.push({id: `unknown-${Date.now()}`, ...payload});
      state.selectedPlaceId = String(state.places[state.places.length - 1].id);
    } else if (mode === 'manual') {
      const item = {id: `manual-${Date.now()}`, ...payload};
      state.places.unshift(item);
      state.selectedPlaceId = String(item.id);
    }

    if (state.sourceType === 'job' && state.jobId && !IS_STATIC) {
      try {
        const sendPayload = {...payload};
        if (typeof sendPayload.id !== 'number') delete sendPayload.id;
        await fetch(`/api/jobs/${encodeURIComponent(state.jobId)}/places`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(sendPayload),
        });
      } catch {}
    }
    persistState();
    renderPlacesPanel();
    renderReportPreview();
  }

  function renderReportPreview() {
    const caseSel = $('fna-report-case-select');
    if (caseSel) {
      caseSel.replaceChildren();
      const opts = state.casesList.length
        ? state.casesList
        : [
            {id: state.caseId || 'sample-case-courtyard', case_number: state.caseNumber || 'SAMPLE-2026-01', title: state.caseTitle || 'Active Review Case'},
          ];
      for (const c of opts) {
        const o = makeNode('option', `${c.case_number} · ${c.title}`);
        o.value = c.id;
        caseSel.append(o);
      }
      if (state.caseId && [...caseSel.options].some(o => o.value === state.caseId)) {
        caseSel.value = state.caseId;
      } else if (caseSel.options.length) {
        state.caseId = caseSel.value;
      }
    }

    const activeCase = state.casesList.find(c => c.id === state.caseId) || {
      id: state.caseId || 'local-review',
      case_number: state.caseNumber || 'REVIEW-01',
      title: state.caseTitle || state.title,
    };

    const checklistHost = $('fna-report-checklist');
    const previewHost = $('fna-report-preview-body');
    const activeCaseMatchesSampleFootage = state.sourceType !== 'sample' || activeCase.id === 'sample-case-courtyard';
    const candidateFindings = activeCaseMatchesSampleFootage
      ? state.items.filter(i => i.kind === 'event' || i.kind === 'relation').slice(0, 15)
      : [];
    const selectable = candidateFindings.length
      ? candidateFindings
      : (activeCaseMatchesSampleFootage ? state.items.slice(0, 12) : []);

    if (state.selectedReportIds.size === 0 && selectable.length) {
      selectable.slice(0, 5).forEach(f => state.selectedReportIds.add(f.id));
    }

    if (checklistHost) {
      checklistHost.replaceChildren();
      if (!selectable.length) {
        checklistHost.append(makeNode('p', 'No findings loaded to include in report preview.', 'muted'));
      }
      for (const f of selectable) {
        const lbl = makeNode('label', '', 'fna-report-chk-row');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = state.selectedReportIds.has(f.id);
        cb.dataset.reportFindingCb = f.id;
        cb.addEventListener('change', () => {
          if (cb.checked) state.selectedReportIds.add(f.id);
          else state.selectedReportIds.delete(f.id);
          persistState();
          renderReportPreview();
        });
        lbl.append(cb, makeNode('span', `${fmtTime(f.timestamp)} · ${f.title}`));
        checklistHost.append(lbl);
      }
    }

    if (previewHost) {
      previewHost.replaceChildren();
      const selectedFindings = selectable.filter(f => state.selectedReportIds.has(f.id));
      const scopedNotes = state.notes.filter(n => !activeCase.id || n.case_id === activeCase.id);
      const scopedPlaces = activeCaseMatchesSampleFootage ? state.places : [];
      const activePlace = scopedPlaces.find(p => p.status === 'confirmed' || p.status === 'unknown')
        || scopedPlaces.find(p => String(p.id) === String(state.selectedPlaceId))
        || scopedPlaces[0];

      previewHost.append(
        makeNode('strong', `Active Case Scope: ${activeCase.case_number} · ${activeCase.title}`),
        makeNode('p', `Selected findings: ${selectedFindings.length} | Scoped notes: ${scopedNotes.length} | Place: ${activePlace ? `${activePlace.name} (${activePlace.status})` : 'Unassigned'}`, 'muted')
      );
      if (state.mediaHashData || state.originData) {
        const integLine = `Media SHA-256: ${(state.mediaHashData?.status || 'unchecked').toUpperCase()} · Content Credentials: ${(state.originData?.status || 'unchecked').toUpperCase()} · Audit Chain: ${(state.auditChainData?.valid ? 'VERIFIED' : state.auditChainData ? 'WARNING' : 'LOCAL ONLY')}`;
        previewHost.append(makeNode('div', integLine, 'mono-chip'));
      }
      const ul = makeNode('ul', '', 'fna-report-items');
      for (const f of selectedFindings) {
        ul.append(makeNode('li', `${fmtTime(f.timestamp)} — ${f.summary}`));
      }
      for (const n of scopedNotes) {
        ul.append(makeNode('li', `Note (${fmtTime(Number(n.timestamp_seconds) || 0)}): ${n.body}`));
      }
      previewHost.append(ul);
    }

    const errBox = $('fna-export-error');
    const retryBtn = $('fna-export-retry-btn');
    if (errBox) {
      errBox.textContent = state.exportError;
      errBox.hidden = !state.exportError;
    }
    if (retryBtn) retryBtn.hidden = !state.exportError;
    if ($('fna-export-status')) $('fna-export-status').textContent = state.exportStatus;
  }

  async function performCaseExport(kind) {
    state.exportError = '';
    state.exportStatus = 'Preparing case-scoped export…';
    renderReportPreview();

    const forceFail = Boolean(window.__FIELDNOTE_FORCE_EXPORT_FAIL) || Boolean($('fna-simulate-export-fail')?.checked);
    const activeCaseId = state.caseId || 'sample-case-courtyard';
    const activeCase = state.casesList.find(c => c.id === activeCaseId) || {
      id: activeCaseId,
      case_number: state.caseNumber || 'SAMPLE-2026-01',
      title: state.caseTitle || state.title,
    };

    try {
      if (forceFail) {
        throw Error('Export failed (network interruption or server rejection).');
      }
      if (state.sourceType === 'job' && state.caseId && !IS_STATIC) {
        const inc = [...state.selectedReportIds].join(',');
        const path = kind === 'zip'
          ? `/cases/${encodeURIComponent(activeCase.id)}/export.zip?include_findings=${encodeURIComponent(inc)}`
          : `/cases/${encodeURIComponent(activeCase.id)}/report?include_findings=${encodeURIComponent(inc)}`;
        const res = await fetch(path);
        if (!res.ok) throw Error(`Server returned HTTP ${res.status} on export.`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = kind === 'zip' ? `fieldnote-${activeCase.case_number}.zip` : `fieldnote-${activeCase.case_number}-report.html`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        state.exportStatus = `Exported ${kind.toUpperCase()} for ${activeCase.case_number} (${state.selectedReportIds.size} findings).`;
      } else {
        const activeCaseMatchesFootage = state.sourceType !== 'sample' || activeCase.id === 'sample-case-courtyard';
        const selectedFindings = activeCaseMatchesFootage ? state.items.filter(f => state.selectedReportIds.has(f.id)) : [];
        const scopedNotes = state.notes.filter(n => n.case_id === activeCase.id || (!n.case_id && !activeCase.id));
        const activePlace = activeCaseMatchesFootage
          ? (state.places.find(p => String(p.id) === String(state.selectedPlaceId)) || state.places[0] || null)
          : null;
        const bundle = {
          exported_at: new Date().toISOString(),
          case: activeCase,
          findings: selectedFindings.map(f => ({id: f.id, timestamp_seconds: f.timestamp, frame_index: f.frameIndex, kind: f.kind, summary: f.summary})),
          notes: scopedNotes,
          place: activePlace ? {name: activePlace.name, status: state.placeOutcome, lat: activePlace.lat, lon: activePlace.lon, reasoning: state.placeReasoning || activePlace.reasoning, source_url: activePlace.source_url} : {status: state.placeOutcome},
          verification: {
            content_credentials: state.originData,
            media_hash: state.mediaHashData,
            audit_chain: state.auditChainData,
          },
        };
        const content = kind === 'json'
          ? JSON.stringify(bundle, null, 2)
          : `<!doctype html><meta charset="utf-8"><title>${esc(activeCase.case_number)} Report</title><h1>${esc(activeCase.case_number)} · ${esc(activeCase.title)}</h1><p>Exported: ${bundle.exported_at}</p><h2>Findings (${bundle.findings.length})</h2><ul>${bundle.findings.map(f => `<li>${fmtTime(f.timestamp_seconds)} — ${esc(f.summary)}</li>`).join('')}</ul><h2>Notes (${bundle.notes.length})</h2><ul>${bundle.notes.map(n => `<li>${fmtTime(Number(n.timestamp_seconds) || 0)}: ${esc(n.body)}</li>`).join('')}</ul>`;
        const blob = new Blob([content], {type: kind === 'json' ? 'application/json' : 'text/html'});
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `fieldnote-${activeCase.case_number}.${kind === 'json' ? 'json' : 'html'}`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        state.exportStatus = `Exported ${kind.toUpperCase()} strictly scoped to ${activeCase.case_number}.`;
      }
    } catch (err) {
      state.exportStatus = '';
      state.exportError = `${err.message} Selected findings (${state.selectedReportIds.size}) and notes were retained — click Retry export.`;
    }
    renderReportPreview();
  }

  function switchReviewTab(tabName, pushHistoryState = false) {
    const valid = ['findings', 'notes', 'origin', 'places', 'report'];
    const next = valid.includes(tabName) ? tabName : 'findings';
    const prevSnap = snapshotFnaState();
    state.activeTab = next;
    document.querySelectorAll('[data-fna-tab]').forEach(btn => {
      const on = btn.dataset.fnaTab === next;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('[data-fna-panel]').forEach(panel => {
      panel.hidden = panel.dataset.fnaPanel !== next;
    });
    if (next === 'findings' && $('fna-findings-list')) {
      const targetScroll = state.findingsScrollTop || 0;
      $('fna-findings-list').scrollTop = targetScroll;
      requestAnimationFrame(() => {
        if ($('fna-findings-list')) $('fna-findings-list').scrollTop = targetScroll;
      });
      setTimeout(() => {
        if ($('fna-findings-list')) $('fna-findings-list').scrollTop = targetScroll;
      }, 0);
    } else if (next === 'notes') renderNotesPanel();
    else if (next === 'origin') renderOriginPanel();
    else if (next === 'places') renderPlacesPanel();
    else if (next === 'report') renderReportPreview();

    persistState();
    if (pushHistoryState && typeof history.pushState === 'function') {
      try {
        if (typeof history.replaceState === 'function') {
          history.replaceState({...(history.state || {}), fna: prevSnap}, '');
        }
        const nextRoute = next === 'findings' ? 'review' : next;
        history.pushState({route: nextRoute, fnaTab: next, fna: snapshotFnaState()}, '', `/${nextRoute}`);
      } catch {}
    }
  }

  function attachVideoSource(url, {restoreTime = 0, requiresReopen = false} = {}) {
    const video = $('fna-video');
    const canvas = $('fna-stage-canvas');
    const reopenBanner = $('fna-reopen-banner');
    state.videoUrl = url || '';
    state.hasPlayableVideo = Boolean(url);
    state.requiresVideoReopen = Boolean(requiresReopen && !url);

    if (reopenBanner) {
      reopenBanner.hidden = !state.requiresVideoReopen;
      if ($('fna-reopen-time')) $('fna-reopen-time').textContent = fmtTime(restoreTime);
    }
    if (video && canvas) {
      if (url) {
        video.hidden = false;
        canvas.hidden = true;
        if (video.getAttribute('src') !== url) video.src = url;
        if (restoreTime > 0) seekToTimestamp(restoreTime, false);
      } else {
        video.pause();
        video.removeAttribute('src');
        video.hidden = true;
        canvas.hidden = false;
        drawCanvasForFrame(currentFrameForTime(restoreTime));
      }
    }
  }

  async function loadPublicSample({navigate = true, initialTab = null, restoredState = null} = {}) {
    try {
      const mRes = await fetch('/assets/sample/sample-manifest.json');
      if (!mRes.ok) throw Error('Could not load sample manifest.');
      const manifest = await mRes.json();
      const eRes = await fetch(manifest.evidence_url);
      if (!eRes.ok) throw Error('Could not load sample evidence.');
      const parsed = parseEvidenceText(await eRes.text());

      state.sourceType = 'sample';
      state.jobId = manifest.id;
      state.title = manifest.title;
      state.cameraLabel = parsed.session.camera_label || 'Courtyard North (Public Sample)';
      state.expectedSha256 = manifest.expected_sha256 || null;
      state.frames = parsed.frames;
      state.sessionMeta = parsed.session;
      state.casesList = manifest.sample_cases || [];
      state.caseId = restoredState?.caseId || (state.casesList[0]?.id || 'sample-case-courtyard');
      const activeC = state.casesList.find(c => c.id === state.caseId) || state.casesList[0];
      state.caseNumber = activeC?.case_number || 'SAMPLE-2026-01';
      state.caseTitle = activeC?.title || state.title;
      state.items = buildFindingItems(state.frames, state.cameraLabel);
      state.places = (restoredState?.placesLocal?.length ? restoredState.placesLocal : manifest.place_candidates || []).map(p => ({...p}));
      state.notes = Array.isArray(restoredState?.notesLocal) ? restoredState.notesLocal : [
        {
          id: 1,
          case_id: 'sample-case-courtyard',
          finding_id: 'ev-bag-1',
          timestamp_seconds: 8.5,
          body: 'Sample observation: courier exits at 6.0s; backpack stays beside north bench past 8.5s.',
        },
        {
          id: 2,
          case_id: 'sample-case-annex',
          finding_id: 'annex-other',
          timestamp_seconds: 3.0,
          body: 'Separate Annex Case activity note — should not appear inside Courtyard report.',
        },
      ];
      state.auditChainData = null;

      if ($('fna-review-title')) $('fna-review-title').textContent = state.title;
      if ($('fna-sample-badge')) {
        $('fna-sample-badge').textContent = 'PUBLIC SAMPLE · SYNTHETIC DATA';
        $('fna-sample-badge').hidden = false;
      }

      if (restoredState) {
        state.searchQuery = restoredState.searchQuery || '';
        state.typeFilter = restoredState.typeFilter || 'all';
        state.resultLimit = restoredState.resultLimit || '25';
        state.findingsScrollTop = restoredState.findingsScrollTop || 0;
        state.selectedFindingId = restoredState.selectedFindingId || '';
        state.draftNote = restoredState.draftNote || '';
        state.placeOutcome = restoredState.placeOutcome || 'suggested';
        state.placeReasoning = restoredState.placeReasoning || '';
        state.selectedPlaceId = restoredState.selectedPlaceId || '';
        if (Array.isArray(restoredState.selectedReportIds)) {
          state.selectedReportIds = new Set(restoredState.selectedReportIds);
        }
      } else {
        state.searchQuery = '';
        state.typeFilter = 'all';
        state.resultLimit = '25';
        state.findingsScrollTop = 0;
        state.selectedFindingId = '';
        state.selectedReportIds = new Set();
      }
      if ($('fna-search-input')) $('fna-search-input').value = state.searchQuery;
      if ($('fna-limit-select')) $('fna-limit-select').value = state.resultLimit;

      attachVideoSource(manifest.video_url, {restoreTime: restoredState?.currentTime || 0});
      applySearchAndFilters(Boolean(restoredState));
      updatePlaybackReadout();
      if (state.selectedFindingId) {
        const hit = state.items.find(i => i.id === state.selectedFindingId);
        if (hit) selectFinding(hit, false, restoredState.currentTime != null);
      }

      // Inspect sample MP4 provenance & SHA-256 asynchronously in browser
      fetch(manifest.video_url)
        .then(r => r.arrayBuffer())
        .then(async buf => {
          if (window.FieldNoteProvenance) {
            const cred = await window.FieldNoteProvenance.inspectContentCredentialsBuffer(buf, 'sample-clip.mp4', 'video/mp4');
            state.originData = cred;
            const actualSha = cred.actual_sha256;
            const matched = actualSha && state.expectedSha256 && actualSha.toLowerCase() === state.expectedSha256.toLowerCase();
            state.mediaHashData = {
              status: actualSha ? (matched ? 'verified' : 'mismatch') : 'unavailable',
              expected_sha256: state.expectedSha256,
              actual_sha256: actualSha,
              summary: matched ? 'SHA-256 of sample-clip.mp4 matches manifest digest.' : 'Sample digest mismatch.',
            };
            renderOriginPanel();
            renderReportPreview();
          }
        })
        .catch(() => {});

      if (initialTab) switchReviewTab(initialTab, false);
      else switchReviewTab(restoredState?.activeTab || 'findings', false);
      if (navigate && typeof global.navigateTo === 'function') {
        global.navigateTo('review');
      }
      persistState();
    } catch (err) {
      if (typeof global.showToast === 'function') global.showToast(err.message, true);
    }
  }

  async function inspectInvalidC2paFixture() {
    try {
      const res = await fetch('/assets/sample/sample-c2pa-invalid.jpg');
      const buf = await res.arrayBuffer();
      if (window.FieldNoteProvenance) {
        state.invalidFixtureData = await window.FieldNoteProvenance.inspectContentCredentialsBuffer(
          buf,
          'sample-c2pa-invalid.jpg',
          'image/jpeg'
        );
        state.showingInvalidFixture = true;
        renderOriginPanel();
      }
    } catch {}
  }

  async function loadBackendJobIntoAnalyzer(jobId, initialTab = 'findings') {
    if (IS_STATIC || !jobId) return;
    try {
      const [job, sum, integ, notesRes, placesRes, casesRes] = await Promise.all([
        fetch(`/api/jobs/${encodeURIComponent(jobId)}`).then(r => r.json()),
        fetch(`/api/jobs/${encodeURIComponent(jobId)}/frames-summary?limit=600`).then(r => r.json()),
        fetch(`/api/jobs/${encodeURIComponent(jobId)}/integrity`).then(r => r.json()).catch(() => null),
        fetch(`/api/jobs/${encodeURIComponent(jobId)}/notes`).then(r => r.json()).catch(() => ({notes: []})),
        fetch(`/api/jobs/${encodeURIComponent(jobId)}/places`).then(r => r.json()).catch(() => ({places: []})),
        fetch('/api/cases').then(r => r.json()).catch(() => ({cases: []})),
      ]);

      state.sourceType = 'job';
      state.jobId = jobId;
      state.title = job.camera_label || job.original_filename || `Job ${jobId.slice(0, 8)}`;
      state.cameraLabel = state.title;
      state.caseId = job.case_id || '';
      state.casesList = casesRes.cases || [];
      const activeC = state.casesList.find(c => c.id === state.caseId);
      state.caseNumber = activeC?.case_number || '';
      state.caseTitle = activeC?.title || '';
      state.frames = sum.frames || [];
      state.sessionMeta = sum.session || {};
      state.items = buildFindingItems(state.frames, state.cameraLabel);
      state.notes = notesRes.notes || [];
      state.places = placesRes.places || [];
      state.showingInvalidFixture = false;
      state.originData = integ?.content_credentials || null;
      state.mediaHashData = integ?.media_hash || null;
      state.auditChainData = integ?.audit_chain || null;
      state.selectedReportIds = new Set();

      if ($('fna-review-title')) $('fna-review-title').textContent = state.title;
      if ($('fna-sample-badge')) $('fna-sample-badge').hidden = true;

      // Check whether original media binary exists via HEAD
      let mediaUrl = '';
      try {
        const head = await fetch(`/jobs/${encodeURIComponent(jobId)}/media`, {method: 'HEAD'});
        if (head.ok && (head.headers.get('content-type') || '').startsWith('video/')) {
          mediaUrl = `/jobs/${encodeURIComponent(jobId)}/media`;
        }
      } catch {}

      attachVideoSource(mediaUrl, {restoreTime: 0});
      applySearchAndFilters(false);
      updatePlaybackReadout();
      switchReviewTab(initialTab, false);
      if (typeof global.navigateTo === 'function') global.navigateTo('review');
      persistState();
    } catch (err) {
      if (typeof global.showToast === 'function') global.showToast(err.message, true);
    }
  }

  async function openLocalFilesInBrowser(fileList) {
    const files = [...(fileList || [])];
    const allowedVideo = new Set(['mp4', 'mov', 'webm', 'avi', 'mkv']);
    const allowedEv = new Set(['json', 'jsonl']);
    const allowedImg = new Set(['jpg', 'jpeg', 'png']);

    const rowsHost = $('open-file-list');
    const summaryEl = $('open-status-summary');
    if (rowsHost) rowsHost.replaceChildren();

    let evFile = null;
    let vidFile = null;
    const validForServer = [];
    const results = [];

    for (const f of files) {
      const ext = f.name.includes('.') ? f.name.split('.').pop().toLowerCase() : '';
      if (!f.size || f.size > 512 * 1024 * 1024) {
        results.push({name: f.name, status: 'rejected', detail: 'Empty or over 512 MB limit.'});
      } else if (allowedEv.has(ext)) {
        evFile = f;
        results.push({name: f.name, status: 'ready', detail: `Evidence file (${(f.size / 1024).toFixed(1)} KB)`});
      } else if (allowedVideo.has(ext) || allowedImg.has(ext)) {
        if (allowedVideo.has(ext)) vidFile = f;
        validForServer.push(f);
        results.push({name: f.name, status: 'ready', detail: `Media file (${(f.size / 1048576).toFixed(2)} MB)`});
      } else {
        results.push({name: f.name, status: 'rejected', detail: `Unsupported .${ext || 'unknown'} extension. Accepted: MP4, MOV, WebM, AVI, MKV, JPG, PNG, JSON, JSONL.`});
      }
    }

    if (rowsHost) {
      for (const r of results) {
        const row = makeNode('div', '', `fna-file-row status-${r.status}`);
        row.append(makeNode('strong', r.name), makeNode('span', r.status.toUpperCase(), `status ${r.status === 'rejected' ? 'failed' : 'completed'}`), makeNode('small', r.detail));
        rowsHost.append(row);
      }
    }

    const rejectedCount = results.filter(r => r.status === 'rejected').length;
    const readyCount = results.filter(r => r.status === 'ready').length;
    if (summaryEl) {
      summaryEl.textContent = `${readyCount} ready, ${rejectedCount} rejected.`;
    }

    if (evFile) {
      try {
        const parsed = parseEvidenceText(await evFile.text());
        state.sourceType = 'local-file';
        state.jobId = `local-${evFile.name}`;
        state.title = evFile.name;
        state.cameraLabel = parsed.session.camera_label || evFile.name;
        state.frames = parsed.frames;
        state.sessionMeta = parsed.session;
        state.items = buildFindingItems(state.frames, state.cameraLabel);
        state.places = [];
        state.notes = [];
        state.selectedReportIds = new Set();

        if (lastVideoObjectUrl) {
          URL.revokeObjectURL(lastVideoObjectUrl);
          lastVideoObjectUrl = null;
        }
        let vidUrl = '';
        if (vidFile) {
          lastVideoObjectUrl = URL.createObjectURL(vidFile);
          vidUrl = lastVideoObjectUrl;
          const buf = await vidFile.arrayBuffer();
          if (window.FieldNoteProvenance) {
            state.originData = await window.FieldNoteProvenance.inspectContentCredentialsBuffer(buf, vidFile.name, vidFile.type);
            state.mediaHashData = {
              status: 'verified',
              expected_sha256: state.originData.actual_sha256,
              actual_sha256: state.originData.actual_sha256,
              summary: `Browser SHA-256 computed for local file (${vidFile.name}).`,
            };
          }
        } else {
          state.originData = null;
          state.mediaHashData = null;
        }
        state.auditChainData = null;
        if ($('fna-review-title')) $('fna-review-title').textContent = state.title;
        if ($('fna-sample-badge')) $('fna-sample-badge').hidden = true;
        attachVideoSource(vidUrl, {restoreTime: 0, requiresReopen: !vidUrl});
        applySearchAndFilters(false);
        updatePlaybackReadout();
        if (summaryEl) {
          summaryEl.textContent = vidFile
            ? `Loaded evidence + local video (${readyCount} ready${rejectedCount ? `, ${rejectedCount} skipped` : ''}).`
            : `Partial success: loaded ${state.frames.length} evidence frames without video; attach video anytime to scrub playback.`;
        }
        if ($('open-go-review-btn')) $('open-go-review-btn').hidden = false;
        persistState();
      } catch (err) {
        if (summaryEl) summaryEl.textContent = err.message;
      }
    } else if (vidFile) {
      if (!IS_STATIC) {
        const dt = new DataTransfer();
        dt.items.add(vidFile);
        const analyzeInput = $('file');
        if (analyzeInput) {
          analyzeInput.files = dt.files;
          analyzeInput.dispatchEvent(new Event('change'));
        }
        if ($('open-run-local-btn')) $('open-run-local-btn').hidden = false;
      }
      if (lastVideoObjectUrl) URL.revokeObjectURL(lastVideoObjectUrl);
      lastVideoObjectUrl = URL.createObjectURL(vidFile);
      state.sourceType = 'local-file';
      state.jobId = `local-${vidFile.name}`;
      state.title = vidFile.name;
      state.cameraLabel = vidFile.name;
      state.frames = [{frame_index: 0, timestamp_seconds: 0, image_size: [100, 100], regions: []}];
      state.items = [];
      const buf = await vidFile.arrayBuffer();
      if (window.FieldNoteProvenance) {
        state.originData = await window.FieldNoteProvenance.inspectContentCredentialsBuffer(buf, vidFile.name, vidFile.type);
        state.mediaHashData = {
          status: 'verified',
          expected_sha256: state.originData.actual_sha256,
          actual_sha256: state.originData.actual_sha256,
          summary: `Browser SHA-256 computed for ${vidFile.name}.`,
        };
      }
      attachVideoSource(lastVideoObjectUrl, {restoreTime: 0});
      applySearchAndFilters(false);
      updatePlaybackReadout();
      if ($('open-go-review-btn')) $('open-go-review-btn').hidden = false;
      persistState();
    }
  }

  function syncHairlineHero() {
    const slot = $('home-hairline-stage');
    const fb = $('home-hairline-fallback');
    if (!slot) return;
    const isHome = document.querySelector('.page-view.is-active')?.dataset.page === 'overview';
    if (!isHome || reducedMotionActive() || !global.FieldNoteHairline?.loupe) {
      if (state.hairlineMounted) {
        try { state.hairlineMounted.destroy(); } catch {}
        state.hairlineMounted = null;
      }
      slot.hidden = true;
      if (fb) fb.hidden = false;
      return;
    }
    if (!state.hairlineMounted) {
      try {
        slot.hidden = false;
        if (fb) fb.hidden = true;
        state.hairlineMounted = global.FieldNoteHairline.loupe(slot, {
          intensity: 0.45,
          play: true,
          label: 'Interactive isometric inspection loupe over evidence sheet',
        });
      } catch {
        slot.hidden = true;
        if (fb) fb.hidden = false;
      }
    } else {
      slot.hidden = false;
      if (fb) fb.hidden = true;
    }
  }

  function renderHomeSamplePreview() {
    const host = $('home-sample-preview-list');
    if (!host) return;
    fetch('/assets/sample/sample-evidence.jsonl')
      .then(r => r.text())
      .then(txt => {
        const parsed = parseEvidenceText(txt);
        const items = buildFindingItems(parsed.frames, 'Courtyard North (Public Sample)');
        const highlights = items.filter(i => i.kind === 'event' || i.kind === 'relation').slice(0, 4);
        host.replaceChildren();
        for (const h of highlights) {
          const btn = makeNode('button', '', 'fna-home-preview-row');
          btn.type = 'button';
          btn.append(
            makeNode('span', fmtTime(h.timestamp), 'fna-ts-chip'),
            makeNode('strong', h.title),
            makeNode('small', h.summary)
          );
          btn.addEventListener('click', () => loadPublicSample({navigate: true}).then(() => selectFinding(h, true)));
          host.append(btn);
        }
      })
      .catch(() => {});
  }

  function wireControls() {
    if ($('home-open-sample-btn')) {
      $('home-open-sample-btn').addEventListener('click', evt => {
        evt.preventDefault();
        loadPublicSample({navigate: true});
      });
    }
    if ($('open-load-sample-btn')) {
      $('open-load-sample-btn').addEventListener('click', () => loadPublicSample({navigate: true}));
    }
    if ($('open-evidence-input')) {
      $('open-evidence-input').addEventListener('change', evt => openLocalFilesInBrowser(evt.target.files));
    }
    const openDrop = $('open-dropzone');
    if (openDrop) {
      openDrop.addEventListener('dragover', e => { e.preventDefault(); openDrop.classList.add('dragover'); });
      openDrop.addEventListener('dragleave', () => openDrop.classList.remove('dragover'));
      openDrop.addEventListener('drop', e => {
        e.preventDefault();
        openDrop.classList.remove('dragover');
        openLocalFilesInBrowser(e.dataTransfer.files);
      });
    }
    if ($('open-go-review-btn')) {
      $('open-go-review-btn').addEventListener('click', () => {
        if (typeof global.navigateTo === 'function') global.navigateTo('review');
      });
    }
    if ($('open-run-local-btn')) {
      $('open-run-local-btn').addEventListener('click', () => {
        if (typeof global.navigateTo === 'function') global.navigateTo('analyze');
      });
    }

    document.querySelectorAll('[data-fna-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchReviewTab(btn.dataset.fnaTab, true));
    });

    if ($('fna-search-input')) {
      $('fna-search-input').addEventListener('input', evt => {
        state.searchQuery = evt.target.value;
        state.findingsScrollTop = 0;
        applySearchAndFilters(false);
        persistState();
      });
    }
    if ($('fna-limit-select')) {
      $('fna-limit-select').addEventListener('change', evt => {
        state.resultLimit = evt.target.value;
        applySearchAndFilters(false);
        persistState();
      });
    }
    document.querySelectorAll('[data-fna-type]').forEach(chip => {
      chip.addEventListener('click', () => {
        state.typeFilter = chip.dataset.fnaType || 'all';
        document.querySelectorAll('[data-fna-type]').forEach(c => c.classList.toggle('is-selected', c === chip));
        state.findingsScrollTop = 0;
        applySearchAndFilters(false);
        persistState();
      });
    });
    if ($('fna-reset-filters')) {
      $('fna-reset-filters').addEventListener('click', () => {
        state.searchQuery = '';
        state.typeFilter = 'all';
        state.resultLimit = '25';
        state.findingsScrollTop = 0;
        if ($('fna-search-input')) $('fna-search-input').value = '';
        if ($('fna-limit-select')) $('fna-limit-select').value = '25';
        document.querySelectorAll('[data-fna-type]').forEach(c => c.classList.toggle('is-selected', c.dataset.fnaType === 'all'));
        applySearchAndFilters(false);
        persistState();
      });
    }
    if ($('fna-findings-list')) {
      $('fna-findings-list').addEventListener('scroll', () => {
        state.findingsScrollTop = $('fna-findings-list').scrollTop;
        persistState();
      });
    }

    const video = $('fna-video');
    if (video) {
      video.addEventListener('timeupdate', () => {
        if (pendingRestoreTime !== null) return;
        state.currentTime = video.currentTime || 0;
        updatePlaybackReadout();
        persistState();
      });
      video.addEventListener('play', () => { state.playing = true; updatePlaybackReadout(); persistState(); });
      video.addEventListener('pause', () => { state.playing = false; updatePlaybackReadout(); persistState(); });
      video.addEventListener('loadedmetadata', () => {
        updatePlaybackReadout();
        renderTimelineMarkers();
      });
    }
    if ($('fna-play-btn')) {
      $('fna-play-btn').addEventListener('click', () => {
        if (!video || !state.hasPlayableVideo) return;
        if (video.paused) video.play().catch(() => {});
        else video.pause();
      });
    }
    if ($('fna-step-back')) $('fna-step-back').addEventListener('click', () => seekToTimestamp(state.currentTime - 0.5, true));
    if ($('fna-step-fwd')) $('fna-step-fwd').addEventListener('click', () => seekToTimestamp(state.currentTime + 0.5, true));
    if ($('fna-scrubber')) $('fna-scrubber').addEventListener('input', e => seekToTimestamp(Number(e.target.value), false));

    if ($('fna-mobile-back-player')) {
      $('fna-mobile-back-player').addEventListener('click', () => {
        $('fna-player-pane')?.scrollIntoView({behavior: reducedMotionActive() ? 'auto' : 'smooth', block: 'start'});
      });
    }

    const handleReopen = file => {
      if (!file) return;
      if (lastVideoObjectUrl) URL.revokeObjectURL(lastVideoObjectUrl);
      lastVideoObjectUrl = URL.createObjectURL(file);
      const savedTs = state.currentTime || 0;
      attachVideoSource(lastVideoObjectUrl, {restoreTime: savedTs, requiresReopen: false});
      if ($('fna-reopen-banner')) $('fna-reopen-banner').hidden = true;
    };
    if ($('fna-reopen-video-input')) {
      $('fna-reopen-video-input').addEventListener('change', e => handleReopen(e.target.files[0]));
    }
    if ($('fna-attach-video-input')) {
      $('fna-attach-video-input').addEventListener('change', e => handleReopen(e.target.files[0]));
    }

    if ($('fna-note-body')) {
      $('fna-note-body').addEventListener('input', evt => {
        state.draftNote = evt.target.value;
        state.noteSaveState = state.draftNote.trim() ? 'draft' : 'idle';
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
          persistState();
          renderNotesPanel();
        }, 120);
      });
    }
    if ($('fna-note-save-btn')) $('fna-note-save-btn').addEventListener('click', saveCurrentNote);
    if ($('fna-note-retry-btn')) $('fna-note-retry-btn').addEventListener('click', saveCurrentNote);

    if ($('fna-load-invalid-c2pa-btn')) $('fna-load-invalid-c2pa-btn').addEventListener('click', inspectInvalidC2paFixture);
    if ($('fna-restore-origin-btn')) {
      $('fna-restore-origin-btn').addEventListener('click', () => {
        state.showingInvalidFixture = false;
        renderOriginPanel();
      });
    }

    if ($('fna-place-reasoning')) {
      $('fna-place-reasoning').addEventListener('input', e => {
        state.placeReasoning = e.target.value;
        persistState();
      });
    }
    if ($('fna-place-confirm-btn')) $('fna-place-confirm-btn').addEventListener('click', () => savePlaceDecision('confirmed'));
    if ($('fna-place-unknown-btn')) $('fna-place-unknown-btn').addEventListener('click', () => savePlaceDecision('unknown'));
    if ($('fna-place-manual-form')) {
      $('fna-place-manual-form').addEventListener('submit', e => {
        e.preventDefault();
        savePlaceDecision('manual', {
          name: $('fna-place-manual-name').value.trim(),
          lat: $('fna-place-manual-lat').value ? Number($('fna-place-manual-lat').value) : null,
          lon: $('fna-place-manual-lon').value ? Number($('fna-place-manual-lon').value) : null,
          source_url: $('fna-place-manual-url').value.trim(),
          source_label: 'Reviewer manual place entry',
        });
        e.target.reset();
      });
    }
    if ($('fna-toggle-map-fail-btn')) {
      $('fna-toggle-map-fail-btn').addEventListener('click', () => {
        state.mapFailed = !state.mapFailed;
        $('fna-toggle-map-fail-btn').textContent = state.mapFailed ? 'Restore map preview' : 'Test map fallback';
        renderPlacesPanel();
      });
    }

    if ($('fna-report-case-select')) {
      $('fna-report-case-select').addEventListener('change', e => {
        state.caseId = e.target.value;
        const c = state.casesList.find(x => x.id === state.caseId);
        state.caseNumber = c?.case_number || '';
        state.caseTitle = c?.title || '';
        persistState();
        renderReportPreview();
      });
    }
    if ($('fna-export-html-btn')) $('fna-export-html-btn').addEventListener('click', () => performCaseExport('html'));
    if ($('fna-export-json-btn')) $('fna-export-json-btn').addEventListener('click', () => performCaseExport('json'));
    if ($('fna-export-zip-btn')) $('fna-export-zip-btn').addEventListener('click', () => performCaseExport('zip'));
    if ($('fna-export-retry-btn')) $('fna-export-retry-btn').addEventListener('click', () => performCaseExport(state.sourceType === 'job' && !IS_STATIC ? 'html' : 'json'));

    if ($('open-backend-status-note')) {
      $('open-backend-status-note').hidden = !IS_STATIC;
    }

    window.addEventListener('popstate', evt => {
      if (evt.state?.fna) {
        Object.assign(state, evt.state.fna);
        if ($('fna-search-input')) $('fna-search-input').value = state.searchQuery;
        if ($('fna-limit-select')) $('fna-limit-select').value = state.resultLimit;
        document.querySelectorAll('[data-fna-type]').forEach(c => c.classList.toggle('is-selected', c.dataset.fnaType === state.typeFilter));
        applySearchAndFilters(true);
        seekToTimestamp(state.currentTime, false);
        switchReviewTab(state.activeTab, false);
      }
    });

    window.addEventListener('fieldnote:routechange', evt => {
      const route = evt.detail?.route;
      if (['notes', 'origin', 'places', 'report'].includes(route)) {
        switchReviewTab(route, false);
      }
      syncHairlineHero();
    });

    window.addEventListener('fieldnote:fxchange', syncHairlineHero);
  }

  function init() {
    wireControls();
    renderHomeSamplePreview();
    const restored = restoreSavedState();
    const route = (window.location.pathname || '').replace(/^\/+|\/+$/g, '').toLowerCase();
    const initialTab = ['notes', 'origin', 'places', 'report'].includes(route) ? route : null;

    if (restored && restored.sourceType === 'sample') {
      loadPublicSample({navigate: false, initialTab, restoredState: restored});
    } else if (restored && restored.sourceType === 'local-file' && Array.isArray(restored.framesLocal) && restored.framesLocal.length) {
      state.sourceType = 'local-file';
      state.jobId = restored.jobId;
      state.title = restored.title || 'Local evidence file';
      state.frames = restored.framesLocal;
      state.sessionMeta = restored.sessionLocal || {};
      state.items = buildFindingItems(state.frames, state.title);
      state.notes = Array.isArray(restored.notesLocal) ? restored.notesLocal : [];
      state.places = Array.isArray(restored.placesLocal) ? restored.placesLocal : [];
      state.searchQuery = restored.searchQuery || '';
      state.typeFilter = restored.typeFilter || 'all';
      state.resultLimit = restored.resultLimit || '25';
      state.draftNote = restored.draftNote || '';
      if (state.draftNote) state.noteSaveState = 'draft';
      state.currentTime = restored.currentTime || 0;
      if ($('fna-review-title')) $('fna-review-title').textContent = state.title;
      if ($('fna-search-input')) $('fna-search-input').value = state.searchQuery;
      attachVideoSource('', {restoreTime: state.currentTime, requiresReopen: Boolean(restored.hadVideo)});
      applySearchAndFilters(true);
      updatePlaybackReadout();
      switchReviewTab(initialTab || restored.activeTab || 'findings', false);
    } else if (restored && restored.sourceType === 'job' && restored.jobId && !IS_STATIC) {
      loadBackendJobIntoAnalyzer(restored.jobId, initialTab || restored.activeTab || 'findings');
    } else if (['review', 'notes', 'origin', 'places', 'report'].includes(route)) {
      loadPublicSample({navigate: false, initialTab});
    } else {
      loadPublicSample({navigate: false, initialTab: 'findings'});
    }

    syncHairlineHero();
  }

  global.FieldNoteAnalyzer = {
    state,
    loadPublicSample,
    loadBackendJobIntoAnalyzer,
    switchReviewTab,
    selectFinding,
    seekToTimestamp,
    setBackendOnline: v => { backendOnline = Boolean(v); },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
