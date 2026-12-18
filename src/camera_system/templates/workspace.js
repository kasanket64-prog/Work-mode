'use strict';
const el = id => document.getElementById(id);
const node = (tag, value, className = '') => {
  const element = document.createElement(tag);
  element.textContent = value;
  element.className = className;
  return element;
};

let uploading = false, activeJob = false, online = false, refreshing = false;
let eventSource = null;
let latestJobs = [];
let knownCases = [];
let selectedCaseId = null;
let demoDataCache = null;
let demoRawJsonCache = null;
let demoFetchPromise = null;
let latestAuditData = null;
let activeUploadXhr = null;
let toastTimer = null;
let cmdFocusReturn = null;
const frameSummariesCache = new Map();
const cards = new Map();

const statusNames = {
  processing: 'Analyzing',
  cancelling: 'Stopping',
  completed: 'Ready to review',
  failed: 'Needs attention',
  cancelled: 'Stopped',
  interrupted: 'Interrupted',
};

const IS_PUBLIC_STATIC = document.documentElement.dataset.runtime === 'public-static';
const ROUTE_ALIASES = {home: 'overview', workspace: 'history', docs: 'questions', features: 'overview'};
const ROUTE_LABELS = {
  overview: 'Home',
  open: 'Open evidence',
  review: 'Review workspace',
  notes: 'Review notes',
  origin: 'Video origin',
  places: 'Places',
  report: 'Report preview',
  dashboard: 'Command dashboard',
  multiframe: 'Multi-frame wall',
  cases: 'Case desk',
  search: 'Lead search',
  analyze: 'Analyze studio',
  history: 'Workspace queue',
  demo: 'Scene demo',
  questions: 'Docs & CLI',
};
const VALID_ROUTES = new Set([
  'overview',
  'home',
  'open',
  'review',
  'notes',
  'origin',
  'places',
  'report',
  'dashboard',
  'multiframe',
  'cases',
  'search',
  'demo',
  'analyze',
  'history',
  'workspace',
  'questions',
  'docs',
]);

let mfLayout = '2x2';
let mfMasterIndex = 0;
let mfPlaying = false;
let mfPlayTimer = null;
let mfSheetPage = 0;
let mfBuiltSignature = '';
const mfSlotState = Array.from({length: 6}, () => ({sourceId: '', frameIdx: 0, offset: 0}));
const dashMatrixOffsets = [0, 3, 6, 9];
let dashMatrixPlaying = true;
let dashMatrixTimer = null;
let dashBuiltSignature = '';
let heroMode = 'live';
let heroLiveIdx = 0;
let heroLiveTimer = null;
let splitDockOpen = false;
let splitDockOffset = 0;

const reducedMotionQuery = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
let fxEnabled = !(reducedMotionQuery && reducedMotionQuery.matches);
try {
  const storedFx = localStorage.getItem('fieldnote_fx');
  if (storedFx === '0') fxEnabled = false;
  else if (storedFx === '1' && !(reducedMotionQuery && reducedMotionQuery.matches)) fxEnabled = true;
} catch {}

function normalizeRoute(raw) {
  const clean = String(raw || '').replace(/^[#/]+/, '').split('/')[0].toLowerCase();
  const mapped = ROUTE_ALIASES[clean] || clean;
  return VALID_ROUTES.has(mapped) ? mapped : 'overview';
}

function navigateTo(route, pushHistory = true) {
  const target = normalizeRoute(route);
  const pageSectionId = ['notes', 'origin', 'places', 'report'].includes(target) ? 'review' : target;
  document.querySelectorAll('.page-view').forEach(section => {
    section.classList.toggle('is-active', section.dataset.page === pageSectionId);
  });
  document.querySelectorAll('.app-nav a[data-nav], .sidebar-nav a[data-nav]').forEach(link => {
    const navTarget = normalizeRoute(link.dataset.nav);
    const active = navTarget === target || (pageSectionId === 'review' && navTarget === 'review');
    link.classList.toggle('is-active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (el('app-shell')) el('app-shell').classList.toggle('mode-showcase', pageSectionId === 'overview');
  if (el('active-route-crumb')) el('active-route-crumb').textContent = ROUTE_LABELS[target] || target;
  if (pushHistory) {
    const nextPath = target === 'overview' ? '/' : '/' + target;
    if (window.location.pathname !== nextPath || window.location.hash) {
      history.pushState({route: target}, '', nextPath);
    }
  }
  window.scrollTo({top: 0, behavior: 'auto'});
  const activeSection = document.querySelector(`.page-view[data-page="${pageSectionId}"]`);
  if (activeSection) MotionFX.staggerReveal(activeSection);
  window.dispatchEvent(new CustomEvent('fieldnote:routechange', {detail: {route: target, page: pageSectionId}}));
  if (pageSectionId === 'cases' && !IS_PUBLIC_STATIC) {
    loadCases();
    loadAudit();
  } else if (pageSectionId === 'dashboard') {
    loadDashboard();
    syncDashMatrixCycle();
  } else if (pageSectionId === 'multiframe') {
    loadMultiFrameWall();
  } else if (pageSectionId === 'overview') {
    syncHeroShowcase();
  }
  if (pageSectionId !== 'overview' && heroLiveTimer) {clearInterval(heroLiveTimer); heroLiveTimer = null;}
  if (pageSectionId !== 'multiframe' && mfPlaying) toggleMfPlay(false);
  if (pageSectionId !== 'dashboard' && dashMatrixTimer) {clearInterval(dashMatrixTimer); dashMatrixTimer = null;}
}

/* Fieldnote MotionFX: GSAP + ScrollTrigger + Spring Physics */
const MotionFX = {
  animateCounter(element, target, suffix = '') {
    if (!element) return;
    const numeric = Number(target) || 0;
    const prev = Number(element.dataset.countVal ?? numeric);
    element.dataset.countVal = String(numeric);
    if (!fxEnabled || prev === numeric) {
      element.textContent = `${numeric}${suffix}`;
      return;
    }
    if (typeof window.gsap !== 'undefined') {
      const state = {val: prev};
      window.gsap.to(state, {
        val: numeric,
        duration: 0.65,
        ease: 'power3.out',
        onUpdate: () => {
          element.textContent = `${Math.round(state.val)}${suffix}`;
        },
      });
      return;
    }
    const start = performance.now();
    const duration = 620;
    const step = now => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 5);
      const current = Math.round(prev + (numeric - prev) * eased);
      element.textContent = `${current}${suffix}`;
      if (t < 1) requestAnimationFrame(step);
      else element.textContent = `${numeric}${suffix}`;
    };
    requestAnimationFrame(step);
  },

  staggerReveal(container) {
    if (!container) return;
    const items = container.querySelectorAll('.kpi-card, .quick-tile, .feature-card, .dash-frame, .mf-viewport, .home-stat-pill, .pipeline-flow .pipe-node');
    if (!items.length) return;
    if (fxEnabled && typeof window.gsap !== 'undefined') {
      window.gsap.fromTo(
        items,
        {opacity: 0, y: 16, scale: 0.985},
        {opacity: 1, y: 0, scale: 1, duration: 0.45, stagger: 0.04, ease: 'power3.out', clearProps: 'transform,opacity'},
      );
      return;
    }
    items.forEach((item, idx) => {
      item.classList.remove('fx-revealed');
      if (!fxEnabled) {
        item.style.animationDelay = '';
        return;
      }
      item.style.animationDelay = `${Math.min(idx, 10) * 45}ms`;
      void item.offsetWidth;
      item.classList.add('fx-revealed');
    });
  },

  initObserversAndParallax() {
    if (typeof window.gsap !== 'undefined' && typeof window.ScrollTrigger !== 'undefined') {
      try {
        window.gsap.registerPlugin(window.ScrollTrigger);
      } catch {}
    }
    let rafPending = false;
    let lastEvent = null;
    document.addEventListener('pointermove', evt => {
      if (!fxEnabled) return;
      lastEvent = evt;
      if (rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        const e = lastEvent;
        if (!e || !e.target || typeof e.target.closest !== 'function') return;
        const tiltEl = e.target.closest('[data-tilt], .panel-card, .mf-viewport');
        if (tiltEl) {
          const rect = tiltEl.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            const x = ((e.clientX - rect.left) / rect.width) * 100;
            const y = ((e.clientY - rect.top) / rect.height) * 100;
            tiltEl.style.setProperty('--spot-x', `${x.toFixed(1)}%`);
            tiltEl.style.setProperty('--spot-y', `${y.toFixed(1)}%`);
            if (tiltEl.hasAttribute('data-tilt')) {
              const rx = -(((y - 50) / 50) * 3.5);
              const ry = ((x - 50) / 50) * 4.5;
              tiltEl.style.setProperty('--tilt-x', `${rx.toFixed(2)}deg`);
              tiltEl.style.setProperty('--tilt-y', `${ry.toFixed(2)}deg`);
            }
          }
        }
        const mag = e.target.closest('.magnetic');
        if (mag) {
          const rect = mag.getBoundingClientRect();
          const dx = ((e.clientX - (rect.left + rect.width / 2)) / Math.max(1, rect.width)) * 6;
          const dy = ((e.clientY - (rect.top + rect.height / 2)) / Math.max(1, rect.height)) * 4;
          mag.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
        }
      });
    }, {passive: true});

    document.addEventListener('pointerout', evt => {
      if (!evt.target || typeof evt.target.closest !== 'function') return;
      const tiltEl = evt.target.closest('[data-tilt]');
      if (tiltEl && !tiltEl.contains(evt.relatedTarget)) {
        tiltEl.style.setProperty('--tilt-x', '0deg');
        tiltEl.style.setProperty('--tilt-y', '0deg');
      }
      const mag = evt.target.closest('.magnetic');
      if (mag && !mag.contains(evt.relatedTarget)) {
        mag.style.transform = '';
      }
    });

    if (typeof IntersectionObserver !== 'undefined') {
      const io = new IntersectionObserver(entries => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            entry.target.classList.add('in-view');
            io.unobserve(entry.target);
          }
        }
      }, {threshold: 0.12});
      document.querySelectorAll('.bento-section .feature-card, .quick-grid .quick-tile').forEach(elItem => io.observe(elItem));
    }
  },
};

/* Self-contained 3D Perspective Engine (Three.js/WebGL-inspired Canvas Renderer) */
const topologySceneState = {
  nodes: [
    {id: 'person-0', label: 'person', kind: 'person', x: -1.1, y: 0.35, z: -0.4},
    {id: 'horse-0', label: 'horse', kind: 'object', x: 0.9, y: -0.1, z: 0.35},
    {id: 'bag-0', label: 'backpack', kind: 'object', x: -0.35, y: -0.45, z: 1.0},
    {id: 'car-0', label: 'vehicle', kind: 'vehicle', x: 1.15, y: 0.5, z: -0.8},
    {id: 'zone-0', label: 'zone-entry', kind: 'zone', x: 0.0, y: 0.85, z: 0.1},
  ],
  edges: [
    {from: 0, to: 1, label: 'riding'},
    {from: 0, to: 2, label: 'holding'},
    {from: 3, to: 4, label: 'entering'},
    {from: 0, to: 4, label: 'near'},
  ],
  rotY: 0.5,
  rotX: 0.28,
  autoOrbit: true,
};

function updateTopologyFromFrames(frames) {
  if (!Array.isArray(frames) || !frames.length) return;
  const labelCounts = new Map();
  const edgePairs = new Map();
  for (const f of frames.slice(0, 12)) {
    const idToLabel = new Map();
    for (const r of f.regions || []) {
      const lbl = (r.label || 'object').toLowerCase();
      labelCounts.set(lbl, (labelCounts.get(lbl) || 0) + 1);
      idToLabel.set(r.track_id || r.id, lbl);
    }
    const rels = (f.confirmed_relations && f.confirmed_relations.length) ? f.confirmed_relations : (f.relations || []);
    for (const rel of rels.slice(0, 8)) {
      const sLbl = idToLabel.get(rel.subject_id) || rel.subject_id;
      const oLbl = idToLabel.get(rel.object_id) || rel.object_id;
      const key = `${sLbl}|${rel.predicate}|${oLbl}`;
      if (!edgePairs.has(key)) edgePairs.set(key, {s: sLbl, p: rel.predicate, o: oLbl});
    }
  }
  const topLabels = [...labelCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(e => e[0]);
  if (!topLabels.length) {
    topologySceneState.nodes = [];
    topologySceneState.edges = [];
    if (el('dash-3d-stats')) el('dash-3d-stats').textContent = 'No entity clusters detected in sampled frames';
    return;
  }
  if (topLabels.length === 1) {
    const lbl = topLabels[0];
    topologySceneState.nodes = [{
      id: `${lbl}-0`,
      label: lbl,
      kind: lbl === 'person' ? 'person' : (['car', 'truck', 'bus', 'motorcycle'].includes(lbl) ? 'vehicle' : 'object'),
      x: 0,
      y: 0.15,
      z: 0,
      count: labelCounts.get(lbl),
    }];
    topologySceneState.edges = [];
    if (el('dash-3d-stats')) el('dash-3d-stats').textContent = `1 entity cluster (${lbl}) · 0 relational edges`;
    return;
  }
  const radius = 1.35;
  const builtNodes = topLabels.map((lbl, idx) => {
    const angle = (idx / topLabels.length) * Math.PI * 2;
    const elev = Math.sin(idx * 1.7) * 0.55;
    return {
      id: `${lbl}-${idx}`,
      label: lbl,
      kind: lbl === 'person' ? 'person' : (['car', 'truck', 'bus', 'motorcycle'].includes(lbl) ? 'vehicle' : 'object'),
      x: Math.cos(angle) * radius,
      y: elev,
      z: Math.sin(angle) * radius,
      count: labelCounts.get(lbl),
    };
  });
  const nodeIndex = new Map(builtNodes.map((n, i) => [n.label, i]));
  const builtEdges = [];
  for (const edge of edgePairs.values()) {
    const fi = nodeIndex.get(edge.s);
    const ti = nodeIndex.get(edge.o);
    if (fi !== undefined && ti !== undefined && fi !== ti) {
      builtEdges.push({from: fi, to: ti, label: edge.p});
    }
    if (builtEdges.length >= 8) break;
  }
  if (!builtEdges.length) {
    for (let i = 0; i < builtNodes.length - 1; i++) builtEdges.push({from: i, to: i + 1, label: 'near'});
  }
  topologySceneState.nodes = builtNodes;
  topologySceneState.edges = builtEdges;
  if (el('dash-3d-stats')) {
    el('dash-3d-stats').textContent = `${builtNodes.length} entity clusters · ${builtEdges.length} relational edges`;
  }
}

function init3DSceneCanvas(canvasId, interactive = false) {
  const canvas = el(canvasId);
  if (!canvas) return;

  let dragging = false, lastX = 0, lastY = 0;
  if (interactive) {
    canvas.addEventListener('pointerdown', evt => {
      dragging = true;
      lastX = evt.clientX;
      lastY = evt.clientY;
      canvas.setPointerCapture?.(evt.pointerId);
    });
    canvas.addEventListener('pointermove', evt => {
      if (!dragging) return;
      topologySceneState.rotY += (evt.clientX - lastX) * 0.008;
      topologySceneState.rotX = Math.max(-1.1, Math.min(1.1, topologySceneState.rotX + (evt.clientY - lastY) * 0.008));
      lastX = evt.clientX;
      lastY = evt.clientY;
    });
    const stopDrag = () => {dragging = false;};
    canvas.addEventListener('pointerup', stopDrag);
    canvas.addEventListener('pointercancel', stopDrag);
  }

  // Prefer genuine Three.js WebGL when available; fall back cleanly to 2D canvas projection.
  if (typeof window.THREE !== 'undefined') {
    try {
      const THREE = window.THREE;
      const renderer = new THREE.WebGLRenderer({canvas, alpha: true, antialias: true});
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(48, 1.6, 0.1, 100);
      camera.position.set(0, 1.0, 4.4);
      camera.lookAt(0, 0, 0);

      let labelLayer = null;
      if (interactive && canvas.parentElement) {
        labelLayer = canvas.parentElement.querySelector('.scene3d-labels');
        if (!labelLayer) {
          labelLayer = node('div', '', 'scene3d-labels');
          canvas.parentElement.append(labelLayer);
        }
      }

      const group = new THREE.Group();
      scene.add(group);

      let activeGrid = null;
      const rebuildGrid = isLight => {
        if (activeGrid) {
          group.remove(activeGrid);
          activeGrid.geometry?.dispose?.();
          if (Array.isArray(activeGrid.material)) activeGrid.material.forEach(m => m?.dispose?.());
          else activeGrid.material?.dispose?.();
        }
        activeGrid = new THREE.GridHelper(5.4, 14, isLight ? 0x24573e : 0x38bdf8, isLight ? 0xcfd8cb : 0x1b2432);
        activeGrid.position.y = -1.05;
        group.add(activeGrid);
      };
      let currentTheme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
      rebuildGrid(currentTheme === 'light');

      const wireGeo = new THREE.EdgesGeometry(new THREE.BoxGeometry(2.8, 1.9, 2.8));
      const wireMat = new THREE.LineBasicMaterial({color: currentTheme === 'light' ? 0x157a5e : 0x38bdf8, transparent: true, opacity: 0.2});
      group.add(new THREE.LineSegments(wireGeo, wireMat));

      const starCount = interactive ? 260 : 180;
      const starPositions = new Float32Array(starCount * 3);
      for (let i = 0; i < starCount; i++) {
        starPositions[i * 3] = Math.sin(i * 12.9898) * 3.6;
        starPositions[i * 3 + 1] = Math.cos(i * 78.233) * 1.9;
        starPositions[i * 3 + 2] = Math.sin(i * 39.346) * 3.6;
      }
      const starGeo = new THREE.BufferGeometry();
      starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
      const starMat = new THREE.PointsMaterial({color: currentTheme === 'light' ? 0x24573e : 0xd4ff47, size: 0.045, transparent: true, opacity: 0.45});
      const stars = new THREE.Points(starGeo, starMat);
      group.add(stars);

      const graphGroup = new THREE.Group();
      group.add(graphGroup);
      let syncedSignature = '';
      const pulsePackets = [];
      const projectedBadges = [];

      const disposeObject = obj => {
        obj.geometry?.dispose?.();
        if (Array.isArray(obj.material)) obj.material.forEach(m => m?.dispose?.());
        else obj.material?.dispose?.();
      };

      const rebuildGraph = () => {
        const isLight = document.documentElement.getAttribute('data-theme') === 'light';
        const themeKey = isLight ? 'light' : 'dark';
        if (themeKey !== currentTheme) {
          currentTheme = themeKey;
          rebuildGrid(isLight);
          wireMat.color.setHex(isLight ? 0x157a5e : 0x38bdf8);
          starMat.color.setHex(isLight ? 0x24573e : 0xd4ff47);
          syncedSignature = '';
        }
        const sig = themeKey + '|' + topologySceneState.nodes.map(n => `${n.label}:${n.count}`).join(',') + '|' + topologySceneState.edges.map(e => `${e.from}-${e.to}:${e.label}`).join(',');
        if (sig === syncedSignature) return;
        syncedSignature = sig;
        while (graphGroup.children.length) {
          const child = graphGroup.children[0];
          graphGroup.remove(child);
          disposeObject(child);
        }
        pulsePackets.length = 0;
        projectedBadges.length = 0;
        if (labelLayer) labelLayer.replaceChildren();

        const personHex = isLight ? 0x24573e : 0xd4ff47;
        const objHex = isLight ? 0x157a5e : 0x38bdf8;
        const edgeHex = isLight ? 0x24573e : 0xd4ff47;

        for (const n of topologySceneState.nodes) {
          const color = n.kind === 'person' ? personHex : objHex;
          const sphere = new THREE.Mesh(
            new THREE.SphereGeometry(interactive ? 0.13 : 0.09, 18, 18),
            new THREE.MeshBasicMaterial({color}),
          );
          sphere.position.set(n.x, n.y, n.z);
          graphGroup.add(sphere);

          const ring = new THREE.Mesh(
            new THREE.RingGeometry(0.16, 0.19, 24),
            new THREE.MeshBasicMaterial({color, side: THREE.DoubleSide, transparent: true, opacity: 0.5}),
          );
          ring.position.set(n.x, n.y, n.z);
          ring.rotation.x = Math.PI / 2;
          graphGroup.add(ring);

          if (labelLayer) {
            const badge = node('span', `${n.label.toUpperCase()}${n.count ? ' (' + n.count + ')' : ''}`, 'scene3d-badge');
            labelLayer.append(badge);
            projectedBadges.push({badge, pos: new THREE.Vector3(n.x, n.y + 0.18, n.z)});
          }
        }

        for (let idx = 0; idx < topologySceneState.edges.length; idx++) {
          const edge = topologySceneState.edges[idx];
          const a = topologySceneState.nodes[edge.from];
          const b = topologySceneState.nodes[edge.to];
          if (!a || !b) continue;
          const lineGeo = new THREE.BufferGeometry().setFromPoints([
            new THREE.Vector3(a.x, a.y, a.z),
            new THREE.Vector3(b.x, b.y, b.z),
          ]);
          graphGroup.add(
            new THREE.Line(lineGeo, new THREE.LineBasicMaterial({color: edgeHex, transparent: true, opacity: 0.55})),
          );
          const packet = new THREE.Mesh(
            new THREE.SphereGeometry(0.045, 10, 10),
            new THREE.MeshBasicMaterial({color: isLight ? 0x17261f : 0xffffff}),
          );
          graphGroup.add(packet);
          pulsePackets.push({mesh: packet, a, b, phase: idx * 0.23});
          if (labelLayer && edge.label) {
            const eBadge = node('span', edge.label, 'scene3d-badge edge');
            labelLayer.append(eBadge);
            projectedBadges.push({
              badge: eBadge,
              pos: new THREE.Vector3((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2),
            });
          }
        }
      };

      const resizeThree = () => {
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        renderer.setSize(rect.width, rect.height, false);
        camera.aspect = rect.width / rect.height;
        camera.updateProjectionMatrix();
      };
      if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resizeThree).observe(canvas);
      resizeThree();
      window.addEventListener('fieldnote:themechange', () => {syncedSignature = '';});

      const projVec = new THREE.Vector3();
      const animateThree = now => {
        requestAnimationFrame(animateThree);
        if (!canvas.offsetParent) return;
        rebuildGraph();
        const t = now * 0.001;
        if (fxEnabled && (!interactive || (topologySceneState.autoOrbit && !dragging))) {
          topologySceneState.rotY += interactive ? 0.0035 : 0.0018;
        }
        group.rotation.y = topologySceneState.rotY;
        group.rotation.x = interactive ? topologySceneState.rotX : 0.2;
        for (const p of pulsePackets) {
          const u = fxEnabled ? ((t * 0.45 + p.phase) % 1) : 0.5;
          p.mesh.position.set(
            p.a.x + (p.b.x - p.a.x) * u,
            p.a.y + (p.b.y - p.a.y) * u,
            p.a.z + (p.b.z - p.a.z) * u,
          );
        }
        renderer.render(scene, camera);
        if (labelLayer && projectedBadges.length) {
          const w = canvas.clientWidth;
          const h = canvas.clientHeight;
          if (w > 0 && h > 0) {
            group.updateMatrixWorld(true);
            for (const item of projectedBadges) {
              projVec.copy(item.pos).applyMatrix4(group.matrixWorld).project(camera);
              const visible = projVec.z >= -1 && projVec.z <= 1;
              item.badge.style.display = visible ? '' : 'none';
              if (visible) {
                item.badge.style.left = `${(projVec.x * 0.5 + 0.5) * w}px`;
                item.badge.style.top = `${(-projVec.y * 0.5 + 0.5) * h}px`;
              }
            }
          }
        }
      };
      requestAnimationFrame(animateThree);
      return;
    } catch {
      // Fall through cleanly to 2D canvas projection
    }
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  let width = 0, height = 0, dpr = 1;
  let localRotY = 0.4, localRotX = 0.24;

  const particles = Array.from({length: interactive ? 48 : 38}, (_, i) => ({
    x: (Math.sin(i * 12.9898) * 2.2),
    y: (Math.cos(i * 78.233) * 1.2),
    z: (Math.sin(i * 39.346) * 2.2),
    size: 1 + (i % 3) * 0.7,
  }));

  function resize() {
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = rect.width;
    height = rect.height;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resize).observe(canvas);
  resize();

  function project(x, y, z, rx, ry, cx, cy, scale) {
    const cy1 = Math.cos(ry), sy1 = Math.sin(ry);
    const x1 = x * cy1 - z * sy1;
    const z1 = x * sy1 + z * cy1;
    const cx1 = Math.cos(rx), sx1 = Math.sin(rx);
    const y2 = y * cx1 - z1 * sx1;
    const z2 = y * sx1 + z1 * cx1;
    const fov = 3.8;
    const factor = fov / Math.max(0.6, fov + z2);
    return {x: cx + x1 * scale * factor, y: cy + y2 * scale * factor, z: z2, factor};
  }

  function drawFrame(now) {
    requestAnimationFrame(drawFrame);
    if (!canvas.offsetParent) return;
    if (width <= 0 || height <= 0) {
      resize();
      if (width <= 0) return;
    }
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    ctx.clearRect(0, 0, width, height);

    const t = now * 0.001;
    const rx = interactive ? topologySceneState.rotX : localRotX;
    let ry = interactive ? topologySceneState.rotY : localRotY;
    if (fxEnabled && (!interactive || (topologySceneState.autoOrbit && !dragging))) {
      ry += (interactive ? 0.004 : 0.0022);
      if (interactive) topologySceneState.rotY = ry;
      else localRotY = ry;
    }

    const cx = width * 0.5;
    const cy = height * 0.52;
    const scale = Math.min(width, height) * (interactive ? 0.27 : 0.24);

    const gridColor = isLight ? 'rgba(36, 87, 62, 0.14)' : 'rgba(76, 224, 179, 0.12)';
    const lime = isLight ? '#24573e' : '#c8f560';
    const teal = isLight ? '#157a5e' : '#4ce0b3';
    const ink = isLight ? '#17261f' : '#f3f7f1';

    // 3D Floor Wire Grid
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    for (let g = -2; g <= 2; g += 0.5) {
      const a = project(-2, 0.95, g, rx, ry, cx, cy, scale);
      const b = project(2, 0.95, g, rx, ry, cx, cy, scale);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      const c = project(g, 0.95, -2, rx, ry, cx, cy, scale);
      const d = project(g, 0.95, 2, rx, ry, cx, cy, scale);
      ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(d.x, d.y); ctx.stroke();
    }

    // Floating 3D telemetry dust particles
    for (const p of particles) {
      const driftY = fxEnabled ? Math.sin(t + p.x) * 0.1 : 0;
      const proj = project(p.x, p.y + driftY, p.z, rx, ry, cx, cy, scale);
      ctx.fillStyle = isLight ? 'rgba(21,122,94,0.22)' : 'rgba(200,245,96,0.22)';
      ctx.beginPath();
      ctx.arc(proj.x, proj.y, p.size * proj.factor, 0, Math.PI * 2);
      ctx.fill();
    }

    const nodes = topologySceneState.nodes;
    const projectedNodes = nodes.map((n, idx) => {
      const bob = fxEnabled ? Math.sin(t * 1.4 + idx) * 0.05 : 0;
      return {...n, idx, ...project(n.x, n.y + bob, n.z, rx, ry, cx, cy, scale)};
    });

    // Draw 3D relational edges with moving signal pulse
    for (const edge of topologySceneState.edges) {
      const a = projectedNodes[edge.from];
      const b = projectedNodes[edge.to];
      if (!a || !b) continue;
      ctx.strokeStyle = isLight ? 'rgba(36, 87, 62, 0.5)' : 'rgba(200, 245, 96, 0.45)';
      ctx.lineWidth = interactive ? 1.6 : 1.2;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();

      if (fxEnabled) {
        const pulse = (t * 0.45 + edge.from * 0.27) % 1;
        const px = a.x + (b.x - a.x) * pulse;
        const py = a.y + (b.y - a.y) * pulse;
        ctx.fillStyle = teal;
        ctx.beginPath();
        ctx.arc(px, py, 3, 0, Math.PI * 2);
        ctx.fill();
      }
      if (interactive && edge.label) {
        ctx.font = '600 10px ui-monospace, monospace';
        ctx.fillStyle = teal;
        ctx.fillText(edge.label, (a.x + b.x) / 2 + 4, (a.y + b.y) / 2 - 4);
      }
    }

    // Z-sorted 3D nodes
    projectedNodes.sort((a, b) => b.z - a.z);
    for (const p of projectedNodes) {
      const r = (interactive ? 10 : 7) * p.factor;
      ctx.fillStyle = p.kind === 'person' ? lime : teal;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = isLight ? '#ffffff' : '#0a0f0d';
      ctx.lineWidth = 2;
      ctx.stroke();
      if (interactive) {
        ctx.font = '700 11px ui-monospace, monospace';
        ctx.fillStyle = ink;
        ctx.fillText(p.label.toUpperCase() + (p.count ? ` (${p.count})` : ''), p.x + r + 5, p.y + 4);
      }
    }
  }
  requestAnimationFrame(drawFrame);
}

function uploadError(file, mode) {
  if (!file || !file.size) return 'Choose a video or image that is not empty.';
  if (file.size > 512 * 1024 * 1024) return 'This file is too large. Choose a file up to 512 MB.';
  const dot = file.name.lastIndexOf('.');
  const extension = dot > 0 ? file.name.slice(dot + 1).toLowerCase() : '';
  if (!['mp4', 'avi', 'mov', 'mkv', 'webm', 'jpg', 'jpeg', 'png'].includes(extension)) return 'Choose an MP4, MOV, AVI, MKV, WebM, JPG or PNG file.';
  if (mode === 'plates' && ['jpg', 'jpeg', 'png'].includes(extension)) return 'Plate reading needs a video. Choose a video or switch to scene analysis.';
  return '';
}
function message(value, error = false) {
  el('message').textContent = value;
  el('message').classList.toggle('error', error);
}
function updateStart() {
  el('start').disabled = uploading || activeJob || !online;
}
function setUploadStep(step) {
  ['step-1', 'step-2', 'step-3'].forEach((id, idx) => {
    const item = el(id);
    if (item) item.classList.toggle('selected', idx + 1 === step);
  });
}
function showToast(text, isError = false) {
  const banner = el('toast-banner');
  if (!banner) return;
  banner.textContent = text;
  banner.classList.toggle('is-error', Boolean(isError));
  banner.hidden = !text;
  if (toastTimer) clearTimeout(toastTimer);
  if (text) {
    toastTimer = setTimeout(() => {banner.hidden = true;}, 4500);
  }
}
async function jsonRequest(url, options) {
  const response = await fetch(url, options);
  const ctype = response.headers.get('content-type') || '';
  let result = null;
  if (ctype.includes('application/json')) {
    result = await response.json().catch(() => null);
  } else {
    const txt = await response.text().catch(() => '');
    if (txt) {
      try {result = JSON.parse(txt);} catch {result = {error: txt.slice(0, 200)};}
    }
  }
  if (!response.ok) {
    if ((response.status === 401 || response.status === 403) && result && String(result.error || '').toLowerCase().includes('token')) {
      showToast('Workspace session locked or token required. Redirecting to unlock…', true);
      setTimeout(() => {window.location.href = '/login';}, 900);
    }
    throw Error((result && (result.error || result.message)) || `HTTP ${response.status} error`);
  }
  return result ?? {};
}
async function loadSystemStatus() {
  const strip = el('system-status');
  try {
    const info = await jsonRequest('/api/system/status');
    const lockBtn = el('auth-logout-btn');
    if (lockBtn) {
      lockBtn.hidden = !info.auth_required;
      if (!lockBtn.dataset.bound) {
        lockBtn.dataset.bound = '1';
        lockBtn.addEventListener('click', async () => {
          try {
            await jsonRequest('/api/auth/logout', {method: 'POST'});
            window.location.href = '/login';
          } catch (err) {showToast(err.message, true);}
        });
      }
    }
    const caps = info.capabilities || {};
    const mb = ((info.workspace_bytes || 0) / 1048576).toFixed(1);
    if (strip) {
      strip.replaceChildren();
      const items = [
        ['Detection', Boolean(caps.detection)],
        ['Relations', Boolean(caps.inference)],
        ['Video', Boolean(caps.video)],
        ['Plates', Boolean(caps.plates)],
        ['CUDA', Boolean(caps.cuda)],
        ['Warm worker', Boolean(info.warm_worker)],
      ];
      for (const [label, ready] of items) {
        strip.append(node('span', `${ready ? '●' : '○'} ${label}`, `status-pill${ready ? ' ready' : ''}`));
      }
      strip.append(node('span', `Storage: ${mb} MB · ${info.job_count || 0} saved`, 'status-pill'));
    }
    if (el('kpi-storage')) el('kpi-storage').textContent = `${mb} MB`;
    const readyModules = [caps.detection, caps.inference, caps.video, caps.plates].filter(Boolean).length;
    const summaryText = `${info.warm_worker ? 'Warm worker' : 'Subprocess'} · ${readyModules}/4 AI engines`;
    if (el('overview-runtime')) el('overview-runtime').textContent = summaryText;
    if (el('sidebar-runtime-pill')) el('sidebar-runtime-pill').textContent = summaryText;
  } catch {
    if (strip) strip.textContent = 'Local runtime status unavailable.';
    if (el('overview-runtime')) el('overview-runtime').textContent = 'Runtime offline';
    if (el('sidebar-runtime-pill')) el('sidebar-runtime-pill').textContent = 'Server offline';
  }
}

async function fetchDemoRawJson() {
  if (demoRawJsonCache) return demoRawJsonCache;
  if (!demoFetchPromise) {
    demoFetchPromise = jsonRequest('/assets/demo-result.json')
      .then(data => {
        demoRawJsonCache = data;
        return data;
      })
      .catch(err => {
        demoFetchPromise = null;
        throw err;
      });
  }
  return demoFetchPromise;
}

async function ensureDemoCache() {
  if (demoDataCache) return demoDataCache;
  try {
    const data = await fetchDemoRawJson();
    demoDataCache = {
      job_id: '__demo__',
      camera_label: 'Kolkata Demo · Image 001',
      session: {source_kind: 'image'},
      frame_count: 1,
      frames: [
        {
          frame_index: 0,
          frame_id: 'demo-001',
          timestamp_seconds: null,
          image_size: data.image_size,
          preview_url: '/assets/demo-horse.jpg',
          regions: data.regions,
          relations: data.relations,
          confirmed_relations: [],
          events: [],
        },
      ],
    };
    frameSummariesCache.set('__demo__', demoDataCache);
    return demoDataCache;
  } catch {
    return {job_id: '__demo__', frame_count: 0, frames: [], session: {}};
  }
}

async function ensureJobSummary(jobId) {
  if (!jobId) return ensureDemoCache();
  if (jobId === '__demo__') return ensureDemoCache();
  if (frameSummariesCache.has(jobId)) return frameSummariesCache.get(jobId);
  try {
    const data = await jsonRequest(`/api/jobs/${encodeURIComponent(jobId)}/frames-summary?limit=600`);
    frameSummariesCache.set(jobId, data);
    return data;
  } catch {
    return {job_id: jobId, frame_count: 0, frames: [], session: {}};
  }
}

function renderFrameOverlaySvg(frame, showBoxes = true) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'mf-svg-overlay');
  const [w, h] = Array.isArray(frame?.image_size) && frame.image_size.length === 2 ? frame.image_size : [1280, 720];
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  if (!showBoxes || !frame) return svg;

  const centers = new Map();
  for (const reg of frame.regions || []) {
    if (!Array.isArray(reg.box) || reg.box.length !== 4) continue;
    const [x1, y1, x2, y2] = reg.box;
    const id = reg.track_id || reg.id;
    centers.set(id, [(x1 + x2) / 2, (y1 + y2) / 2]);
    centers.set(reg.id, [(x1 + x2) / 2, (y1 + y2) / 2]);

    const stroke = reg.label === 'person' ? '#c8f560' : '#4ce0b3';
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', String(x1));
    rect.setAttribute('y', String(y1));
    rect.setAttribute('width', String(Math.max(1, x2 - x1)));
    rect.setAttribute('height', String(Math.max(1, y2 - y1)));
    rect.setAttribute('stroke', stroke);
    rect.setAttribute('stroke-width', String(Math.max(2, w * 0.003)));
    rect.setAttribute('fill', reg.label === 'person' ? 'rgba(200,245,96,0.08)' : 'rgba(76,224,179,0.08)');
    svg.append(rect);

    const txt = document.createElementNS(ns, 'text');
    txt.setAttribute('x', String(x1 + 4));
    txt.setAttribute('y', String(Math.max(18, y1 - 5)));
    txt.setAttribute('fill', stroke);
    txt.setAttribute('font-size', String(Math.max(14, Math.round(w * 0.015))));
    txt.setAttribute('font-weight', '700');
    txt.setAttribute('font-family', 'ui-monospace, monospace');
    txt.textContent = `${reg.label || 'obj'}${reg.track_id ? ' · ' + reg.track_id : ''}`;
    svg.append(txt);
  }

  const rels = (frame.confirmed_relations && frame.confirmed_relations.length)
    ? frame.confirmed_relations
    : (frame.relations || []).slice(0, 6);
  for (const rel of rels) {
    const a = centers.get(rel.subject_id);
    const b = centers.get(rel.object_id);
    if (!a || !b) continue;
    const mx = (a[0] + b[0]) / 2;
    const my = Math.min(a[1], b[1]) - h * 0.06;
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', `M ${a[0].toFixed(1)} ${a[1].toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${b[0].toFixed(1)} ${b[1].toFixed(1)}`);
    path.setAttribute('class', 'mf-rel-arc');
    path.setAttribute('stroke-width', String(Math.max(1.5, w * 0.0022)));
    svg.append(path);
  }
  return svg;
}

function buildViewportVisual(frame, showBoxes = true, showHud = true) {
  const stage = node('div', '', 'mf-stage');
  if (frame?.preview_url) {
    const img = document.createElement('img');
    img.src = frame.preview_url;
    img.alt = frame.frame_id || `Frame ${frame.frame_index ?? 0}`;
    stage.append(img);
  } else {
    stage.append(node('div', 'NO PREVIEW IMAGE', 'search-thumb-empty'));
  }
  stage.append(renderFrameOverlaySvg(frame, showBoxes));
  if (showHud) {
    for (const pos of ['tl', 'tr', 'bl', 'br']) stage.append(node('i', '', `reticle ${pos}`));
    const hud = node(
      'span',
      `#${frame?.frame_index ?? 0} · ${Number.isFinite(frame?.timestamp_seconds) ? frame.timestamp_seconds.toFixed(2) + 's' : 'IMG'} · ${(frame?.regions || []).length} det`,
      'mf-hud-badge',
    );
    stage.append(hud);
  }
  return stage;
}

async function loadDemo() {
  try {
    const data = await fetchDemoRawJson();
    const [width, height] = data.image_size;
    const boxes = new Map();
    const centers = new Map();
    el('demo-boxes').replaceChildren();
    for (const region of data.regions) {
      const [x1, y1, x2, y2] = region.box;
      const box = node('div', '', 'region');
      Object.assign(box.style, {
        left: `${x1 / width * 100}%`,
        top: `${y1 / height * 100}%`,
        width: `${(x2 - x1) / width * 100}%`,
        height: `${(y2 - y1) / height * 100}%`,
      });
      box.append(node('span', region.label));
      el('demo-boxes').append(box);
      boxes.set(region.id, box);
      centers.set(region.id, [((x1 + x2) / 2) / width * 100, ((y1 + y2) / 2) / height * 100]);
    }
    const relationship = data.relations[0];
    const svg = el('demo-svg');
    if (svg && relationship && centers.has(relationship.subject_id) && centers.has(relationship.object_id)) {
      const ns = 'http://www.w3.org/2000/svg';
      const [sx, sy] = centers.get(relationship.subject_id);
      const [ox, oy] = centers.get(relationship.object_id);
      const path = document.createElementNS(ns, 'path');
      const mx = (sx + ox) / 2;
      const my = Math.min(sy, oy) - 10;
      path.setAttribute('d', `M ${sx.toFixed(2)} ${sy.toFixed(2)} Q ${mx.toFixed(2)} ${my.toFixed(2)} ${ox.toFixed(2)} ${oy.toFixed(2)}`);
      path.setAttribute('class', 'rel-line');
      const c1 = document.createElementNS(ns, 'circle');
      c1.setAttribute('cx', sx.toFixed(2)); c1.setAttribute('cy', sy.toFixed(2)); c1.setAttribute('r', '1.4'); c1.setAttribute('class', 'rel-node');
      const c2 = document.createElementNS(ns, 'circle');
      c2.setAttribute('cx', ox.toFixed(2)); c2.setAttribute('cy', oy.toFixed(2)); c2.setAttribute('r', '1.4'); c2.setAttribute('class', 'rel-node');
      svg.replaceChildren(path, c1, c2);
    }
    if (relationship && typeof relationship.score === 'number') {
      const pct = Math.max(0, Math.min(100, relationship.score * 100));
      if (el('demo-score-pct')) el('demo-score-pct').textContent = relationship.score.toFixed(3);
      if (el('demo-score-bar')) el('demo-score-bar').style.width = `${pct.toFixed(1)}%`;
    }
    const labels = new Map(data.regions.map(r => [r.id, r.label]));
    const notes = data.regions.map((r, i) => ({
      title: r.label[0].toUpperCase() + r.label.slice(1),
      subtitle: 'Manually marked region',
      icon: String(i + 1).padStart(2, '0'),
      ids: [r.id],
      description: `The ${r.label} region was supplied manually for this example. The relationship model uses this part of the image to understand the scene.`,
    }));
    notes.push({
      title: `${labels.get(relationship.subject_id)} ${relationship.predicate} ${labels.get(relationship.object_id)}`,
      subtitle: 'Predicted relationship',
      icon: '↗',
      ids: [relationship.subject_id, relationship.object_id],
      description: 'The model connects these two regions with “' + relationship.predicate + '”. A relationship adds context beyond identifying individual objects.',
    });
    el('demo-findings').replaceChildren();
    const buttons = [];
    function select(index) {
      buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
      boxes.forEach((box, id) => {
        box.classList.toggle('dim', !notes[index].ids.includes(id));
        box.classList.toggle('active', notes[index].ids.includes(id));
      });
      if (svg) svg.hidden = notes[index].ids.length < 2;
      el('demo-description').textContent = notes[index].description;
      el('show-boxes').checked = true;
      el('demo-boxes').hidden = false;
    }
    notes.forEach((note, index) => {
      const button = node('button', '', 'finding');
      button.type = 'button';
      const label = node('span', '');
      label.append(node('strong', note.title), node('small', note.subtitle));
      button.append(node('span', note.icon, 'finding-icon'), label, node('span', '↗', 'arrow'));
      button.onclick = () => select(index);
      buttons.push(button);
      el('demo-findings').append(button);
    });
    select(notes.length - 1);
    el('demo-score').textContent = `Relationship score: ${relationship.score.toFixed(3)}. This is not an accuracy percentage. The original result also includes a lower-scoring reverse relationship.`;
  } catch {
    el('demo-findings').replaceChildren(node('p', 'The saved example could not load. Refresh the page to try again.', 'error'));
  }
}
el('show-boxes').addEventListener('change', () => {
  const show = el('show-boxes').checked;
  el('demo-boxes').hidden = !show;
  if (el('demo-svg')) el('demo-svg').style.display = show ? '' : 'none';
});

function syncCaseSelects() {
  for (const selId of ['case-select', 'search-case', 'stream-case-select']) {
    const sel = el(selId);
    if (!sel) continue;
    const prev = sel.value;
    const defaultLabel = selId === 'search-case' ? 'All Cases & Unassigned Clips' : 'Unassigned standalone clip';
    sel.replaceChildren(node('option', defaultLabel));
    sel.firstChild.value = '';
    for (const c of knownCases) {
      const opt = node('option', `${c.case_number} · ${c.title}`);
      opt.value = c.id;
      sel.append(opt);
    }
    if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
  }
  syncCaseAssignSelect();
}

function syncCaseAssignSelect() {
  const assignSel = el('case-assign-select');
  if (!assignSel) return;
  const prev = assignSel.value;
  assignSel.replaceChildren();
  const placeholder = node('option', 'Choose an ingested clip to assign…');
  placeholder.value = '';
  assignSel.append(placeholder);
  for (const j of latestJobs) {
    if (j.case_id === selectedCaseId) continue;
    const label = `${j.camera_label || j.original_filename || j.id.slice(0, 8)} (${j.status}${j.case_id ? ' · reassigned' : ''})`;
    const opt = node('option', label);
    opt.value = j.id;
    assignSel.append(opt);
  }
  if ([...assignSel.options].some(o => o.value === prev)) assignSel.value = prev;
}

function jobCard(job) {
  const card = node('article', '', 'job');
  card.dataset.jobId = job.id;
  const heading = node('div', '', 'job-heading');
  const title = node('div', '');
  title.append(node('span', statusNames[job.status] || job.status, 'status ' + job.status), node('strong', job.mode === 'scene' ? 'Scene analysis' : 'Plate reading'));
  if (job.evaluation_count > 0) {
    title.append(document.createTextNode(' '), node('span', `${job.evaluation_count} evaluation${job.evaluation_count === 1 ? '' : 's'}`, 'eval-badge'));
  }
  const date = node('time', new Date(job.created).toLocaleString());
  date.dateTime = job.created;
  heading.append(title, date);
  card.append(heading);
  if (job.camera_label || job.source_sha256 || job.case_id) {
    const custody = node('div', '', 'custody-strip');
    if (job.camera_label) custody.append(node('span', `Cam: ${job.camera_label}`, 'mono-chip'));
    if (job.source_sha256) {
      const shaChip = node('span', `SHA-256: ${job.source_sha256.slice(0, 12)}…`, 'mono-chip');
      shaChip.title = job.source_sha256;
      const copySha = node('button', 'Copy SHA', 'icon-btn');
      copySha.type = 'button';
      copySha.onclick = async () => {
        try {
          await navigator.clipboard.writeText(job.source_sha256);
          showToast('SHA-256 hash copied to clipboard.');
        } catch {
          showToast(`SHA-256: ${job.source_sha256}`);
        }
      };
      custody.append(shaChip, copySha);
    }
    if (job.case_id) {
      const foundCase = knownCases.find(c => c.id === job.case_id);
      custody.append(node('span', `Case: ${foundCase ? foundCase.case_number : job.case_id}`, 'mono-chip'));
    }
    card.append(custody);
  }
  if (job.status === 'processing' || job.status === 'cancelling') {
    const steps = node('div', '', 'processing-steps');
    steps.append(node('span', '✓ Upload ready'), node('span', job.status === 'cancelling' ? 'Stopping analysis…' : job.frames_processed ? '● Understanding your footage' : '● Preparing models', 'current'), node('span', '○ Review findings'));
    card.append(steps);
  }
  const metaParts = [`${job.frames_processed || 0} sampled frames processed`, `${(job.bytes / 1048576).toFixed(1)} MB`];
  if (job.stride) metaParts.push(`stride ${job.stride}`);
  if (job.reasoning_profile && job.reasoning_profile !== 'default') metaParts.push(job.reasoning_profile);
  card.append(node('p', metaParts.join(' · ')));
  if (job.status === 'processing' && !job.frames_processed) card.append(node('p', 'The first run can take longer while models load. Keep this window and the local server running.'));
  const actions = node('div', '', 'job-actions');
  if (job.status === 'completed') {
    const openAnalyzer = node('button', 'Open in Analyzer', 'button small dark');
    openAnalyzer.type = 'button';
    openAnalyzer.onclick = () => {
      if (window.FieldNoteAnalyzer) {
        window.FieldNoteAnalyzer.loadBackendJobIntoAnalyzer(job.id);
      } else {
        window.location.href = '/jobs/' + job.id + '/review';
      }
    };
    const review = node('a', 'Detailed frame review', 'button-ghost');
    review.href = '/jobs/' + job.id + '/review';
    const wallBtn = node('button', 'Multi-Frame', '');
    wallBtn.type = 'button';
    wallBtn.onclick = () => {
      mfSlotState[0].sourceId = job.id;
      mfSlotState[0].frameIdx = 0;
      mfSlotState[0].offset = 0;
      navigateTo('multiframe');
    };
    const download = node('a', 'Download JSONL');
    download.href = '/jobs/' + job.id + '/result';
    download.download = 'fieldnote-' + job.id + '.jsonl';
    actions.append(openAnalyzer, review, wallBtn, download);
  }
  if (job.status === 'processing') {
    const cancel = node('button', 'Stop analysis');
    cancel.type = 'button';
    cancel.onclick = async () => {
      cancel.disabled = true;
      try {
        await jsonRequest('/api/jobs/' + job.id + '/cancel', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
        showToast('Stop signal sent to analysis worker.');
        await refresh();
      } catch (error) {message(error.message, true); showToast(error.message, true); cancel.disabled = false;}
    };
    actions.append(cancel);
  }
  if (['failed', 'cancelled', 'interrupted'].includes(job.status)) {
    const retry = node('button', 'Retry saved upload');
    retry.type = 'button';
    retry.dataset.retry = 'true';
    retry.onclick = async () => {
      retry.disabled = true;
      try {
        await jsonRequest('/api/jobs/' + job.id + '/retry', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
        message('A new analysis has started. Your previous run is preserved.');
        showToast('Retry started; previous run preserved.');
        await refresh();
      } catch (error) {message(error.message, true); showToast(error.message, true); retry.disabled = false;}
    };
    actions.append(retry);
  }
  if (!['processing', 'cancelling'].includes(job.status)) {
    const remove = node('button', 'Delete', 'danger-btn');
    remove.type = 'button';
    let armed = false;
    let resetTimer = null;
    remove.onclick = async () => {
      if (!armed) {
        armed = true;
        remove.textContent = 'Confirm delete';
        remove.classList.add('confirming');
        resetTimer = setTimeout(() => {
          armed = false;
          remove.textContent = 'Delete';
          remove.classList.remove('confirming');
        }, 4000);
        return;
      }
      clearTimeout(resetTimer);
      remove.disabled = true;
      try {
        await jsonRequest('/api/jobs/' + job.id, {method: 'DELETE'});
        message('Analysis removed from your local workspace.');
        showToast('Analysis deleted from local workspace.');
        await Promise.all([refresh(), loadSystemStatus(), loadCases()]);
      } catch (error) {
        message(error.message, true);
        showToast(error.message, true);
        remove.disabled = false;
      }
    };
    actions.append(remove);
  }
  card.append(actions);
  if (!['processing', 'cancelling'].includes(job.status)) {
    const assignRow = node('div', '', 'job-assign-row');
    const camInput = document.createElement('input');
    camInput.type = 'text';
    camInput.maxLength = 100;
    camInput.placeholder = 'Camera label…';
    camInput.value = job.camera_label || '';
    camInput.setAttribute('aria-label', 'Edit camera label');
    const camSaveBtn = node('button', 'Save label', 'icon-btn');
    camSaveBtn.type = 'button';
    camSaveBtn.onclick = async () => {
      camSaveBtn.disabled = true;
      try {
        await jsonRequest(`/api/jobs/${job.id}/metadata`, {
          method: 'PATCH',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({camera_label: camInput.value.trim()}),
        });
        showToast('Camera label updated.');
        await Promise.all([refresh(), loadCases()]);
      } catch (error) {
        message(error.message, true);
        showToast(error.message, true);
      } finally {
        camSaveBtn.disabled = false;
      }
    };
    assignRow.append(camInput, camSaveBtn);
    if (knownCases.length) {
      const assignSelect = document.createElement('select');
      assignSelect.setAttribute('aria-label', 'Assign analysis to case');
      const un = node('option', 'Case: Unassigned'); un.value = '';
      assignSelect.append(un);
      for (const c of knownCases) {
        const opt = node('option', `${c.case_number} · ${c.title}`);
        opt.value = c.id;
        assignSelect.append(opt);
      }
      assignSelect.value = job.case_id || '';
      assignSelect.onchange = async () => {
        try {
          await jsonRequest(`/api/jobs/${job.id}/metadata`, {
            method: 'PATCH',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({case_id: assignSelect.value || null}),
          });
          showToast(assignSelect.value ? 'Clip assigned to case.' : 'Clip unassigned from case.');
          await Promise.all([refresh(), loadCases()]);
        } catch (error) {
          message(error.message, true);
          showToast(error.message, true);
        }
      };
      assignRow.append(assignSelect);
    }
    card.append(assignRow);
  }
  if (job.error) card.append(node('p', job.error, 'error'));
  const details = node('details', '');
  details.append(node('summary', 'Coverage & processing details'), node('p', job.coverage || 'Coverage has not been recorded yet.'), node('p', `Sample limit: ${job.limit}. Images use a single result. Completion does not guarantee the whole recording was analyzed.`));
  if (Number.isFinite(job.last_timestamp_seconds)) details.append(node('p', `Last sampled moment: ${job.last_timestamp_seconds.toFixed(2)} seconds`));
  if (job.retry_of) details.append(node('p', 'Retry of analysis ' + job.retry_of));
  if (job.has_log) {
    const log = node('a', 'Open processing log ↗');
    log.href = '/jobs/' + job.id + '/log'; log.target = '_blank'; log.rel = 'noopener';
    details.append(log);
  }
  card.append(details);
  if (job.status === 'completed' && job.mode === 'scene') addEvaluation(card, job);
  return card;
}

function matchesJob(job, query, filter) {
  const statuses = {active: ['processing', 'cancelling'], attention: ['failed', 'cancelled', 'interrupted']};
  if (filter !== 'all' && !(statuses[filter] || [filter]).includes(job.status)) return false;
  const title = job.mode === 'scene' ? 'Scene analysis' : 'Plate reading';
  return `${title} ${job.camera_label || ''} ${job.id} ${job.created} ${new Date(job.created).toLocaleString()}`.toLowerCase().includes(query.trim().toLowerCase());
}
function applyFilters() {
  let visible = 0;
  const currentFilter = el('job-filter').value;
  document.querySelectorAll('#history .filter-chip').forEach(btn => {
    btn.classList.toggle('is-selected', btn.dataset.filter === currentFilter);
  });
  for (const {card, job} of cards.values()) {
    card.hidden = !matchesJob(job, el('job-search').value, currentFilter);
    if (!card.hidden) visible++;
  }
  el('filter-count').textContent = cards.size ? `${visible} of ${cards.size} analyses` : '';
  el('no-matches').hidden = !cards.size || visible > 0;
}
el('job-search').addEventListener('input', applyFilters);
el('job-filter').addEventListener('change', applyFilters);
document.querySelectorAll('#history .filter-chip').forEach(chip => {
  chip.addEventListener('click', () => {
    el('job-filter').value = chip.dataset.filter;
    applyFilters();
  });
});

function applyJobs(jobs) {
  latestJobs = Array.isArray(jobs) ? jobs : [];
  online = true;
  const wasActive = activeJob;
  activeJob = latestJobs.some(j => ['processing', 'cancelling'].includes(j.status));
  const readyCount = latestJobs.filter(j => j.status === 'completed').length;
  const activeCount = latestJobs.filter(j => ['processing', 'cancelling'].includes(j.status)).length;
  const totalFrames = latestJobs.reduce((acc, j) => acc + (j.frames_processed || 0), 0);

  if (el('nav-job-count')) el('nav-job-count').textContent = String(latestJobs.length);
  if (el('sb-job-count')) el('sb-job-count').textContent = String(latestJobs.length);
  MotionFX.animateCounter(el('home-stat-jobs'), latestJobs.length);
  MotionFX.animateCounter(el('home-stat-frames'), totalFrames);
  MotionFX.animateCounter(el('kpi-total'), latestJobs.length);
  MotionFX.animateCounter(el('kpi-ready'), readyCount);
  MotionFX.animateCounter(el('kpi-active'), activeCount);

  if (el('nav-live-dot')) {
    el('nav-live-dot').classList.add('online');
    const txt = el('nav-live-dot').querySelector('span');
    if (txt) txt.textContent = activeJob ? 'Running' : 'Live SSE';
  }
  el('connection').textContent = activeJob ? 'Analysis in progress' : (eventSource && eventSource.readyState === 1 ? 'Live workspace connected' : 'Local workspace connected');
  el('connection').className = 'connection online';

  const liveIds = new Set(latestJobs.map(j => j.id));
  for (const [id, entry] of cards) if (!liveIds.has(id)) {entry.card.remove(); cards.delete(id);}
  const empty = el('jobs').querySelector('.empty-state');
  if (empty && latestJobs.length) empty.remove();
  let previous = null;
  const casesKey = knownCases.map(c => c.id).join(',');
  for (const job of latestJobs) {
    const signature = JSON.stringify(job) + '|' + casesKey;
    let entry = cards.get(job.id);
    if (!entry || entry.signature !== signature) {
      const card = jobCard(job);
      if (entry) entry.card.replaceWith(card);
      else el('jobs').insertBefore(card, previous ? previous.nextSibling : el('jobs').firstChild);
      entry = {card, job, signature};
      cards.set(job.id, entry);
    }
    const next = previous ? previous.nextSibling : el('jobs').firstChild;
    if (next !== entry.card) el('jobs').insertBefore(entry.card, next);
    previous = entry.card;
  }
  el('jobs').querySelectorAll('[data-retry]').forEach(button => {button.disabled = activeJob || uploading;});
  if (!latestJobs.length && (!empty || !empty.dataset.ready)) {
    el('jobs').replaceChildren();
    const blank = node('div', '', 'empty-state');
    blank.dataset.ready = 'true';
    const link = node('a', 'Start your first analysis ↗');
    link.href = '#analyze';
    link.dataset.go = 'analyze';
    blank.append(node('strong', 'Your next discovery starts here.'), node('span', 'Upload a recording in Analyze Studio and your findings will appear here.'), document.createElement('br'), link);
    el('jobs').append(blank);
  }
  applyFilters();
  const announcement = latestJobs.length ? `${latestJobs.length} analyses. ${activeJob ? 'One is running.' : 'No analysis is running.'}` : 'Your workspace is ready for its first upload.';
  if (el('job-announcement').textContent !== announcement) el('job-announcement').textContent = announcement;
  if (wasActive && !activeJob) {
    frameSummariesCache.clear();
    loadSystemStatus();
    if (el('file')?.files?.length) setUploadStep(3);
  }
  updateStart();
  syncCaseAssignSelect();
  const activePage = document.querySelector('.page-view.is-active')?.dataset.page;
  if (activePage === 'overview') syncHeroShowcase();
  if (activePage === 'dashboard') loadDashboard();
  if (activePage === 'multiframe') loadMultiFrameWall();
  if (splitDockOpen) refreshSplitDock();
}

async function refresh() {
  if (IS_PUBLIC_STATIC || refreshing) return;
  refreshing = true;
  try {
    const jobs = await jsonRequest('/api/jobs');
    applyJobs(jobs);
    if (window.FieldNoteAnalyzer?.setBackendOnline) window.FieldNoteAnalyzer.setBackendOnline(true);
  } catch {
    online = false;
    if (window.FieldNoteAnalyzer?.setBackendOnline) window.FieldNoteAnalyzer.setBackendOnline(false);
    el('connection').textContent = 'Disconnected · reconnecting automatically';
    el('connection').className = 'connection error';
    if (el('nav-live-dot')) el('nav-live-dot').classList.remove('online');
    updateStart();
  } finally {refreshing = false;}
}

function connectEvents() {
  if (IS_PUBLIC_STATIC || typeof EventSource === 'undefined') return;
  try {
    eventSource = new EventSource('/api/events');
    eventSource.addEventListener('jobs', event => {
      try {
        applyJobs(JSON.parse(event.data));
      } catch {}
    });
    eventSource.onerror = () => {
      if (eventSource) {eventSource.close(); eventSource = null;}
    };
  } catch {
    eventSource = null;
  }
}

/* Dashboard & Multi-Frame Wall Logic */
function availableCompletedSources() {
  const completed = latestJobs.filter(j => j.status === 'completed');
  const list = completed.map(j => ({
    id: j.id,
    label: `${j.camera_label || j.original_filename || j.id.slice(0, 8)} (${j.frames_processed || 0}f)`,
    job: j,
  }));
  list.push({id: '__demo__', label: 'Kolkata Demo Scene Graph (1f)', job: null});
  return list;
}

function updateStageInPlace(stageEl, frame, showBoxes = true, showHud = true) {
  if (!stageEl) return;
  const fresh = buildViewportVisual(frame, showBoxes, showHud);
  stageEl.replaceWith(fresh);
  return fresh;
}

function updateDashboardMatrixViewports() {
  const matrixHost = el('dash-camera-matrix');
  if (!matrixHost) return;
  const sources = availableCompletedSources();
  const cardsList = matrixHost.querySelectorAll('.dash-vp-card');
  let firstValidFrames = [];
  for (let slot = 0; slot < cardsList.length; slot++) {
    const card = cardsList[slot];
    const src = sources[slot % sources.length];
    const sum = frameSummariesCache.get(src.id) || demoDataCache;
    const frames = sum?.frames || [];
    if (slot === 0) firstValidFrames = frames;
    if (!frames.length) continue;
    const idx = ((dashMatrixOffsets[slot] % frames.length) + frames.length) % frames.length;
    const frame = frames[idx];
    const curStage = card.querySelector('.mf-stage');
    if (curStage) updateStageInPlace(curStage, frame, true, true);
    const link = card.querySelector('.dash-vp-foot a.text-link');
    if (link) {
      link.href = src.id === '__demo__' ? '#demo' : `/jobs/${src.id}/review#frame=${frame.frame_index ?? 0}`;
    }
  }
  const histHost = el('dash-timeline-chart');
  if (histHost && firstValidFrames.length) {
    const activeIdx = ((dashMatrixOffsets[0] % firstValidFrames.length) + firstValidFrames.length) % firstValidFrames.length;
    if (el('dash-hist-meta')) {
      el('dash-hist-meta').textContent = `${firstValidFrames.length} sampled frames · active #${firstValidFrames[activeIdx]?.frame_index ?? activeIdx}`;
    }
    const bars = histHost.querySelectorAll('.hist-bar');
    bars.forEach((bar, bIdx) => bar.classList.toggle('is-active', bIdx === activeIdx));
  }
}

async function loadDashboard() {
  const readyJobs = latestJobs.filter(j => j.status === 'completed');
  const totalFrames = latestJobs.reduce((acc, j) => acc + (j.frames_processed || 0), 0);
  const totalBookmarks = knownCases.reduce((acc, c) => acc + (c.bookmark_count || 0), 0);

  MotionFX.animateCounter(el('dash-kpi-total'), latestJobs.length);
  MotionFX.animateCounter(el('dash-kpi-frames'), totalFrames);
  MotionFX.animateCounter(el('dash-kpi-ready'), readyJobs.length);
  MotionFX.animateCounter(el('dash-kpi-cases'), knownCases.length);
  MotionFX.animateCounter(el('dash-kpi-bookmarks'), totalBookmarks);
  if (el('dash-kpi-audit')) {
    el('dash-kpi-audit').textContent = latestAuditData
      ? (latestAuditData.chain_valid ? `✓ Verified (${latestAuditData.chain_count})` : '⚠ Warning')
      : 'Checking…';
  }

  // Frame B: 2x2 Camera Matrix
  const matrixHost = el('dash-camera-matrix');
  if (matrixHost) {
    const sources = availableCompletedSources();
    const summaries = await Promise.all(sources.slice(0, 4).map(s => ensureJobSummary(s.id)));
    const firstValid = summaries.find(s => s.frames && s.frames.length) || await ensureDemoCache();
    if (firstValid?.frames?.length) updateTopologyFromFrames(firstValid.frames);

    const sig = sources.slice(0, 4).map(s => s.id).join(',') + '|' + (firstValid?.frames?.length || 0);
    if (sig !== dashBuiltSignature || !matrixHost.querySelector('.dash-vp-card')) {
      dashBuiltSignature = sig;
      matrixHost.replaceChildren();
      for (let slot = 0; slot < 4; slot++) {
        const src = sources[slot % sources.length];
        const sum = summaries[slot % summaries.length] || firstValid;
        const frames = sum?.frames || [];
        if (!frames.length) continue;
        const idx = ((dashMatrixOffsets[slot] % frames.length) + frames.length) % frames.length;
        const frame = frames[idx];

        const card = node('div', '', 'dash-vp-card');
        const head = node('div', '', 'dash-vp-head');
        head.append(node('strong', src.label), node('span', `CAM 0${slot + 1}`, 'mono-chip'));
        card.append(head, buildViewportVisual(frame, true, true));

        const foot = node('div', '', 'dash-vp-foot');
        const prev = node('button', '‹', 'icon-btn');
        prev.type = 'button';
        prev.title = 'Previous frame';
        prev.onclick = () => {
          const curFrames = (frameSummariesCache.get(src.id) || firstValid)?.frames || [];
          if (!curFrames.length) return;
          dashMatrixOffsets[slot] = (dashMatrixOffsets[slot] - 1 + curFrames.length) % curFrames.length;
          updateDashboardMatrixViewports();
        };
        const next = node('button', '›', 'icon-btn');
        next.type = 'button';
        next.title = 'Next frame';
        next.onclick = () => {
          const curFrames = (frameSummariesCache.get(src.id) || firstValid)?.frames || [];
          if (!curFrames.length) return;
          dashMatrixOffsets[slot] = (dashMatrixOffsets[slot] + 1) % curFrames.length;
          updateDashboardMatrixViewports();
        };

        const act = node('a', src.id === '__demo__' ? 'Open Demo ↗' : 'Review ↗', 'text-link');
        act.href = src.id === '__demo__' ? '#demo' : `/jobs/${src.id}/review#frame=${frame.frame_index ?? 0}`;
        if (src.id === '__demo__') act.dataset.go = 'demo';

        const navGroup = node('div', '', 'page-actions');
        navGroup.append(prev, next);
        foot.append(navGroup, act);
        card.append(foot);
        matrixHost.append(card);
      }

      // Interactive Frame Detection & Event Density Histogram
      const histHost = el('dash-timeline-chart');
      if (histHost && firstValid?.frames?.length) {
        histHost.replaceChildren();
        const maxDet = Math.max(1, ...firstValid.frames.map(f => (f.regions || []).length));
        const activeIdx = dashMatrixOffsets[0] % firstValid.frames.length;
        if (el('dash-hist-meta')) {
          el('dash-hist-meta').textContent = `${firstValid.frames.length} sampled frames · active #${firstValid.frames[activeIdx]?.frame_index ?? activeIdx}`;
        }
        firstValid.frames.slice(0, 60).forEach((f, idx) => {
          const dets = (f.regions || []).length;
          const pct = Math.max(12, Math.round((dets / maxDet) * 100));
          const hasEvent = (f.events || []).length > 0;
          const bar = document.createElement('button');
          bar.type = 'button';
          bar.className = `hist-bar${idx === activeIdx ? ' is-active' : ''}${hasEvent ? ' has-event' : ''}`;
          bar.style.height = `${pct}%`;
          bar.title = `Frame #${f.frame_index ?? idx} · ${dets} detections · ${(f.relations || []).length} edges${hasEvent ? ' · EVENT' : ''}`;
          bar.onclick = () => {
            dashMatrixOffsets[0] = idx;
            dashMatrixOffsets[1] = (idx + 3) % firstValid.frames.length;
            dashMatrixOffsets[2] = (idx + 6) % firstValid.frames.length;
            dashMatrixOffsets[3] = (idx + 9) % firstValid.frames.length;
            updateDashboardMatrixViewports();
          };
          histHost.append(bar);
        });
      }
    } else {
      updateDashboardMatrixViewports();
    }
  }

  // Frame C: Recent Analyses Feed
  const jobsFeed = el('dash-jobs-feed');
  if (jobsFeed) {
    jobsFeed.replaceChildren();
    if (!latestJobs.length) {
      jobsFeed.append(node('p', 'No footage uploaded yet. Use Analyze Studio to ingest clips.', 'muted'));
    }
    for (const j of latestJobs.slice(0, 6)) {
      const row = node('div', '', 'dash-job-row');
      const left = node('div', '');
      left.append(
        node('span', statusNames[j.status] || j.status, 'status ' + j.status),
        node('strong', j.camera_label || j.original_filename || j.id.slice(0, 10)),
        node('small', ` · ${j.frames_processed || 0}f · ${(j.bytes / 1048576).toFixed(1)} MB`),
      );
      const right = node('div', '', 'page-actions');
      if (j.status === 'completed') {
        const rev = node('a', 'Review ↗', 'icon-btn');
        rev.href = `/jobs/${j.id}/review`;
        const mf = node('button', 'Matrix', 'icon-btn');
        mf.type = 'button';
        mf.onclick = () => {mfSlotState[0].sourceId = j.id; mfSlotState[0].offset = 0; navigateTo('multiframe');};
        right.append(rev, mf);
      } else if (['failed', 'cancelled', 'interrupted'].includes(j.status)) {
        const ret = node('button', 'Retry', 'icon-btn');
        ret.type = 'button';
        ret.onclick = async () => {
          ret.disabled = true;
          try {
            await jsonRequest(`/api/jobs/${j.id}/retry`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{}'});
            showToast('Retry queued.');
            await refresh();
          } catch (err) {showToast(err.message, true); ret.disabled = false;}
        };
        right.append(ret);
      }
      row.append(left, right);
      jobsFeed.append(row);
    }
  }

  // Frame D: Cases, Bookmarks & Audit
  if (el('dash-cases-feed')) {
    el('dash-cases-feed').replaceChildren();
    if (!knownCases.length) el('dash-cases-feed').append(node('p', 'No open case files.', 'muted'));
    for (const c of knownCases.slice(0, 4)) {
      const r = node('button', '', 'audit-row row-click');
      r.type = 'button';
      r.append(node('strong', `${c.case_number} · ${c.title}`), node('span', `${c.job_count || 0} clips · ${c.bookmark_count || 0} pins`));
      r.onclick = () => {
        selectedCaseId = c.id;
        navigateTo('cases');
      };
      el('dash-cases-feed').append(r);
    }
  }
  if (el('dash-bookmarks-feed')) {
    el('dash-bookmarks-feed').replaceChildren();
    const bmCases = knownCases.filter(c => (c.bookmark_count || 0) > 0).slice(0, 3);
    if (!bmCases.length) {
      el('dash-bookmarks-feed').append(node('p', 'No pinned evidence moments yet.', 'muted'));
    } else {
      const caseDetails = await Promise.all(bmCases.map(c => jsonRequest(`/api/cases/${encodeURIComponent(c.id)}`).catch(() => null)));
      const flatBms = caseDetails.flatMap(d => d?.bookmarks || []).slice(0, 5);
      for (const bm of flatBms) {
        const r = node('a', '', 'audit-row row-click');
        r.href = `/jobs/${bm.job_id}/review#frame=${bm.frame_index}`;
        r.append(node('span', `${bm.tag.toUpperCase()} #${bm.frame_index}: ${bm.caption}`), node('span', bm.wall_clock || `t=${bm.timestamp_seconds.toFixed(1)}s`));
        el('dash-bookmarks-feed').append(r);
      }
    }
  }
  if (el('dash-audit-feed')) {
    el('dash-audit-feed').replaceChildren();
    const entries = latestAuditData?.entries || [];
    if (!entries.length) el('dash-audit-feed').append(node('p', 'No audit events recorded.', 'muted'));
    for (const entry of entries.slice(0, 7)) {
      const r = node('div', '', 'audit-row');
      r.append(node('span', `${entry.action} (${entry.target_type})`), node('span', `${entry.entry_hash.slice(0, 10)}…`));
      el('dash-audit-feed').append(r);
    }
  }
}

function updateMultiFrameViewports() {
  const grid = el('multiframe-grid');
  if (!grid || mfLayout === 'sheet') return;
  const showBoxes = el('mf-boxes-chk')?.checked ?? true;
  const showHud = el('mf-hud-chk')?.checked ?? true;
  const synced = el('mf-sync-chk')?.checked ?? true;
  const slots = grid.querySelectorAll('.mf-viewport');
  let maxFrames = 1;
  slots.forEach((vp, i) => {
    const state = mfSlotState[i];
    const sum = frameSummariesCache.get(state.sourceId) || demoDataCache;
    const frames = sum?.frames || [];
    maxFrames = Math.max(maxFrames, frames.length || 1);
    const targetIdx = frames.length ? (synced ? (mfMasterIndex + state.offset) % frames.length : state.frameIdx % frames.length) : 0;
    const clampedIdx = (targetIdx + frames.length) % Math.max(1, frames.length);
    const frame = frames[clampedIdx];
    const stage = vp.querySelector('.mf-stage');
    if (stage) updateStageInPlace(stage, frame, showBoxes, showHud);
    const slider = vp.querySelector('input[type="range"]');
    if (slider) {
      slider.max = String(Math.max(0, frames.length - 1));
      slider.value = String(clampedIdx);
    }
    const stat = vp.querySelector('.mf-vp-foot .muted');
    if (stat) {
      const relsCount = (frame?.confirmed_relations?.length || frame?.relations?.length || 0);
      stat.textContent = `${(frame?.regions || []).length} objects · ${relsCount} edges`;
    }
    const link = vp.querySelector('.mf-vp-foot a.button');
    if (link) {
      link.href = state.sourceId === '__demo__' ? '#demo' : `/jobs/${state.sourceId}/review#frame=${frame?.frame_index ?? 0}`;
      if (state.sourceId === '__demo__') link.dataset.go = 'demo';
      else delete link.dataset.go;
    }
  });
  const scrub = el('mf-master-scrub');
  if (scrub) {
    scrub.max = String(Math.max(0, maxFrames - 1));
    scrub.value = String(Math.min(mfMasterIndex, maxFrames - 1));
  }
  if (el('mf-master-readout')) {
    el('mf-master-readout').textContent = `Frame ${Math.min(mfMasterIndex + 1, maxFrames)} / ${maxFrames}`;
  }
}

async function loadMultiFrameWall() {
  const grid = el('multiframe-grid');
  if (!grid) return;
  const sources = availableCompletedSources();
  const slotCount = mfLayout === '1x1' ? 1 : (mfLayout === '2x1' ? 2 : (mfLayout === '3x2' ? 6 : 4));

  for (let i = 0; i < 6; i++) {
    if (!mfSlotState[i].sourceId || !sources.some(s => s.id === mfSlotState[i].sourceId)) {
      mfSlotState[i].sourceId = sources[Math.min(i, sources.length - 1)].id;
    }
  }

  const showBoxes = el('mf-boxes-chk')?.checked ?? true;
  const showHud = el('mf-hud-chk')?.checked ?? true;
  const synced = el('mf-sync-chk')?.checked ?? true;

  document.querySelectorAll('[data-mf-layout]').forEach(btn => {
    btn.classList.toggle('is-selected', btn.dataset.mfLayout === mfLayout);
  });
  grid.className = `multiframe-grid layout-${mfLayout}`;
  if (el('mf-sheet-controls')) el('mf-sheet-controls').hidden = mfLayout !== 'sheet';

  const uniqueIds = [...new Set(mfSlotState.slice(0, slotCount).map(s => s.sourceId))];
  await Promise.all(uniqueIds.map(id => ensureJobSummary(id)));

  const sheetClipSel = el('mf-sheet-clip');
  if (mfLayout === 'sheet' && sheetClipSel) {
    const prevClip = sheetClipSel.value;
    sheetClipSel.replaceChildren();
    for (const s of sources) {
      const opt = node('option', s.label);
      opt.value = s.id;
      sheetClipSel.append(opt);
    }
    const chosenId = sources.some(s => s.id === mfSlotState[0].sourceId) ? mfSlotState[0].sourceId : (prevClip && sources.some(s => s.id === prevClip) ? prevClip : sources[0].id);
    sheetClipSel.value = chosenId;
    mfSlotState[0].sourceId = chosenId;
    await ensureJobSummary(chosenId);
  }

  const primarySum = frameSummariesCache.get(mfSlotState[0].sourceId) || await ensureDemoCache();
  const maxFrames = Math.max(1, ...(uniqueIds.map(id => (frameSummariesCache.get(id)?.frames?.length || 1))));
  const scrub = el('mf-master-scrub');
  if (scrub) {
    scrub.max = String(Math.max(0, maxFrames - 1));
    scrub.value = String(Math.min(mfMasterIndex, maxFrames - 1));
  }
  if (el('mf-master-readout')) {
    el('mf-master-readout').textContent = `Frame ${Math.min(mfMasterIndex + 1, maxFrames)} / ${maxFrames}`;
  }

  if (mfLayout === 'sheet') {
    mfBuiltSignature = '';
    grid.replaceChildren();
    const allFrames = primarySum?.frames || [];
    const pageSize = 24;
    const totalPages = Math.max(1, Math.ceil(allFrames.length / pageSize));
    mfSheetPage = Math.max(0, Math.min(mfSheetPage, totalPages - 1));
    const startIdx = mfSheetPage * pageSize;
    const frames = allFrames.slice(startIdx, startIdx + pageSize);
    if (el('mf-sheet-info')) el('mf-sheet-info').textContent = `Page ${mfSheetPage + 1} / ${totalPages} (${allFrames.length}f)`;
    if (el('mf-sheet-prev')) el('mf-sheet-prev').disabled = mfSheetPage === 0;
    if (el('mf-sheet-next')) el('mf-sheet-next').disabled = mfSheetPage >= totalPages - 1;
    for (let idx = 0; idx < frames.length; idx++) {
      const f = frames[idx];
      const absIdx = startIdx + idx;
      const tile = node('article', '', `mf-viewport sheet-tile${absIdx === mfMasterIndex ? ' is-focused' : ''}`);
      const head = node('div', '', 'mf-vp-bar');
      head.append(node('strong', `Frame #${f.frame_index ?? absIdx}`), node('span', `${Number.isFinite(f.timestamp_seconds) ? f.timestamp_seconds.toFixed(2) + 's' : 'IMG'} · ${(f.regions || []).length} det`, 'mono-chip'));
      tile.append(head, buildViewportVisual(f, showBoxes, showHud));
      if ((f.events || []).length) {
        tile.append(node('div', `⚠ ${(f.events || []).length} candidate event(s)`, 'sheet-event-flag'));
      }
      const foot = node('div', '', 'mf-vp-foot');
      const inspectLink = node('a', mfSlotState[0].sourceId === '__demo__' ? 'Open Demo ↗' : 'Review Frame ↗', 'text-link');
      inspectLink.href = mfSlotState[0].sourceId === '__demo__' ? '#demo' : `/jobs/${mfSlotState[0].sourceId}/review#frame=${f.frame_index ?? 0}`;
      if (mfSlotState[0].sourceId === '__demo__') inspectLink.dataset.go = 'demo';
      foot.append(node('span', `${(f.relations || []).length} relations`, 'muted'), inspectLink);
      tile.append(foot);
      grid.append(tile);
    }
    return;
  }

  const nextSig = `${mfLayout}|${sources.map(s => s.id).join(',')}|${mfSlotState.slice(0, slotCount).map(s => s.sourceId).join(',')}|${showBoxes}|${showHud}`;
  if (nextSig === mfBuiltSignature && grid.querySelectorAll('.mf-viewport').length === slotCount) {
    updateMultiFrameViewports();
    return;
  }
  mfBuiltSignature = nextSig;
  grid.replaceChildren();

  for (let i = 0; i < slotCount; i++) {
    const state = mfSlotState[i];
    const sum = frameSummariesCache.get(state.sourceId) || await ensureDemoCache();
    const frames = sum?.frames || [];
    const targetIdx = frames.length ? (synced ? (mfMasterIndex + state.offset) % frames.length : state.frameIdx % frames.length) : 0;
    const frame = frames[targetIdx];

    const vp = node('article', '', 'mf-viewport');
    const bar = node('div', '', 'mf-vp-bar');
    const select = document.createElement('select');
    select.setAttribute('aria-label', `Recording for viewport ${i + 1}`);
    for (const s of sources) {
      const opt = node('option', s.label);
      opt.value = s.id;
      select.append(opt);
    }
    select.value = state.sourceId;
    select.onchange = () => {
      state.sourceId = select.value;
      state.frameIdx = 0;
      state.offset = 0;
      loadMultiFrameWall();
    };
    bar.append(node('span', `CAM ${i + 1}`, 'mono-chip'), select);
    vp.append(bar, buildViewportVisual(frame, showBoxes, showHud));

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = String(Math.max(0, frames.length - 1));
    slider.value = String(targetIdx);
    slider.setAttribute('aria-label', `Scrub frame in viewport ${i + 1}`);
    slider.oninput = () => {
      state.frameIdx = Number(slider.value);
      state.offset = Number(slider.value);
      if (el('mf-sync-chk')) el('mf-sync-chk').checked = false;
      updateMultiFrameViewports();
    };
    vp.append(slider);

    const foot = node('div', '', 'mf-vp-foot');
    const relsCount = (frame?.confirmed_relations?.length || frame?.relations?.length || 0);
    foot.append(node('span', `${(frame?.regions || []).length} objects · ${relsCount} edges`, 'muted'));
    const reviewLink = node('a', state.sourceId === '__demo__' ? 'Open Demo ↗' : 'Open in Review ↗', 'button small dark');
    reviewLink.href = state.sourceId === '__demo__' ? '#demo' : `/jobs/${state.sourceId}/review#frame=${frame?.frame_index ?? 0}`;
    if (state.sourceId === '__demo__') reviewLink.dataset.go = 'demo';
    foot.append(reviewLink);
    vp.append(foot);
    grid.append(vp);
  }
}

function toggleMfPlay(forceState) {
  mfPlaying = typeof forceState === 'boolean' ? forceState : !mfPlaying;
  if (el('mf-play-btn')) el('mf-play-btn').textContent = mfPlaying ? '⏸ Pause Sync' : '▶ Play Sync';
  if (mfPlayTimer) {clearInterval(mfPlayTimer); mfPlayTimer = null;}
  if (mfPlaying) {
    const speed = Math.max(0.25, Number(el('mf-speed-select')?.value || 1));
    const intervalMs = Math.max(150, Math.round(900 / speed));
    mfPlayTimer = setInterval(() => {
      const scrub = el('mf-master-scrub');
      const maxVal = Number(scrub?.max || 0);
      mfMasterIndex = maxVal > 0 ? (mfMasterIndex + 1) % (maxVal + 1) : 0;
      if (mfLayout === 'sheet') loadMultiFrameWall();
      else updateMultiFrameViewports();
    }, intervalMs);
  }
}

async function refreshSplitDock() {
  if (!splitDockOpen) return;
  const host = el('split-dock-monitor');
  const auditHost = el('split-dock-audit');
  if (host) {
    const sources = availableCompletedSources();
    const src = sources[0];
    const sum = await ensureJobSummary(src.id);
    const frames = sum?.frames || [];
    if (!frames.length) {
      host.replaceChildren(node('p', 'No completed frames available yet.', 'muted'));
    } else {
      const f = frames[splitDockOffset % frames.length];
      host.replaceChildren();
      const head = node('div', '', 'dossier-top');
      head.append(node('strong', src.label), node('span', `Frame ${splitDockOffset % frames.length + 1}/${frames.length}`, 'mono-chip'));
      const ctrls = node('div', '', 'page-actions');
      ctrls.style.marginTop = '8px';
      const pBtn = node('button', '‹ Prev', 'icon-btn');
      pBtn.type = 'button';
      pBtn.onclick = () => {splitDockOffset = (splitDockOffset - 1 + frames.length) % frames.length; refreshSplitDock();};
      const nBtn = node('button', 'Next ›', 'icon-btn');
      nBtn.type = 'button';
      nBtn.onclick = () => {splitDockOffset = (splitDockOffset + 1) % frames.length; refreshSplitDock();};
      const openLink = node('a', src.id === '__demo__' ? 'Demo ↗' : 'Review ↗', 'button small dark');
      openLink.href = src.id === '__demo__' ? '#demo' : `/jobs/${src.id}/review#frame=${f.frame_index ?? 0}`;
      if (src.id === '__demo__') openLink.dataset.go = 'demo';
      ctrls.append(pBtn, nBtn, openLink);
      host.append(head, buildViewportVisual(f, true, true), ctrls);
    }
  }
  if (auditHost) {
    auditHost.replaceChildren();
    for (const entry of (latestAuditData?.entries || []).slice(0, 4)) {
      const r = node('div', '', 'audit-row');
      r.append(node('span', entry.action), node('span', entry.entry_hash.slice(0, 8)));
      auditHost.append(r);
    }
  }
}

/* Detective Cases Command Center, Audit Chain & Cross-Clip Search */
async function loadAudit() {
  const pill = el('audit-badge');
  const txt = el('audit-verify-text');
  const list = el('audit-log-list');
  if (IS_PUBLIC_STATIC) {
    if (pill) pill.textContent = 'Local backend only';
    if (el('home-stat-audit')) el('home-stat-audit').textContent = 'Static mode';
    if (txt) txt.textContent = 'Hash-chained SQLite audit log requires running the local Fieldnote Python server.';
    return;
  }
  try {
    const data = await jsonRequest('/api/audit?limit=40');
    latestAuditData = data;
    if (el('home-stat-audit')) {
      el('home-stat-audit').textContent = data.chain_valid ? `✓ Verified (${data.chain_count})` : '⚠ Warning';
    }
    if (el('dash-kpi-audit')) {
      el('dash-kpi-audit').textContent = data.chain_valid ? `✓ Verified (${data.chain_count})` : '⚠ Warning';
    }
    if (pill) {
      pill.className = `audit-pill ${data.chain_valid ? 'verified' : 'tampered'}`;
      pill.textContent = data.chain_valid
        ? `✓ Audit Chain Verified (${data.chain_count} entries)`
        : `⚠ Audit Integrity Warning (${data.chain_count} entries)`;
    }
    if (txt) {
      txt.textContent = data.chain_valid
        ? `SHA-256 chain verified intact across ${data.chain_count} logged custody events.`
        : 'Tamper check detected a hash mismatch in audit_log.';
    }
    if (list) {
      list.replaceChildren();
      if (!data.entries.length) list.append(node('p', 'No custody events logged yet.', 'muted'));
      for (const item of data.entries.slice(0, 18)) {
        const row = node('div', '', 'audit-row');
        row.append(
          node('span', `${new Date(item.timestamp).toLocaleString()} · ${item.action}`),
          node('span', `${item.target_type}:${item.target_id.slice(0, 14)} · ${item.entry_hash.slice(0, 12)}…`),
        );
        list.append(row);
      }
    }
    if (splitDockOpen) refreshSplitDock();
  } catch {
    if (pill) pill.textContent = 'Audit chain unavailable';
    if (el('home-stat-audit')) el('home-stat-audit').textContent = 'Offline';
  }
}

let editingEntityId = null;

async function populateEntityTrackPicker(jobs) {
  const picker = el('entity-track-picker');
  if (!picker) return;
  picker.replaceChildren();
  const placeholder = node('option', 'Select observed track from assigned clips…');
  placeholder.value = '';
  picker.append(placeholder);
  const completed = (jobs || []).filter(j => j.status === 'completed').slice(0, 8);
  const summaries = await Promise.all(completed.map(j => ensureJobSummary(j.id)));
  for (let i = 0; i < completed.length; i++) {
    const j = completed[i];
    const sum = summaries[i];
    const camName = j.camera_label || j.original_filename || j.id.slice(0, 8);
    const seenTracks = new Map();
    for (const f of sum?.frames || []) {
      for (const r of f.regions || []) {
        const tid = r.track_id || r.id;
        if (!tid || seenTracks.has(tid)) continue;
        seenTracks.set(tid, r.label || 'object');
      }
    }
    for (const [tid, lbl] of seenTracks) {
      const opt = node('option', `${camName} · ${tid} (${lbl})`);
      opt.value = `${j.id}:${tid}`;
      picker.append(opt);
    }
  }
}

async function loadCaseDetail(caseId) {
  if (!caseId) return;
  const empty = el('case-empty');
  const panel = el('case-detail-panel');
  try {
    const data = await jsonRequest(`/api/cases/${encodeURIComponent(caseId)}`);
    const c = data.case;
    if (empty) empty.hidden = true;
    if (panel) panel.hidden = false;
    el('detail-case-num').textContent = c.case_number;
    el('detail-case-title').textContent = c.title;
    el('detail-case-investigator').textContent = `Investigator: ${c.investigator || 'Unassigned'} · Updated ${new Date(c.updated_at).toLocaleString()}`;
    el('detail-case-notes').textContent = c.notes || 'No investigator notes.';
    el('detail-case-status').value = c.status;
    el('case-report-link').href = `/cases/${encodeURIComponent(c.id)}/report`;
    if (el('case-zip-link')) el('case-zip-link').href = `/cases/${encodeURIComponent(c.id)}/export.zip`;
    if (el('edit-case-number')) el('edit-case-number').value = c.case_number || '';
    if (el('edit-case-title')) el('edit-case-title').value = c.title || '';
    if (el('edit-case-investigator')) el('edit-case-investigator').value = c.investigator || '';
    if (el('edit-case-notes')) el('edit-case-notes').value = c.notes || '';
    syncCaseAssignSelect();

    const mediaHost = el('case-media-list');
    mediaHost.replaceChildren();
    if (!data.jobs.length) {
      mediaHost.append(node('p', 'No media assigned to this case yet. Assign clips in Workspace or upload via Analyze.', 'muted'));
    }
    for (const j of data.jobs) {
      const card = node('div', '', 'dossier-card');
      const top = node('div', '', 'dossier-top');
      top.append(
        node('strong', `${j.camera_label || j.original_filename || j.id.slice(0, 8)} (${j.mode})`),
        node('span', j.status, `status ${j.status}`),
      );
      const shaRow = node('div', '', 'custody-strip');
      const shaText = j.source_sha256 ? `SHA-256: ${j.source_sha256}` : 'SHA-256: not recorded';
      shaRow.append(node('span', shaText, 'mono-chip'));
      if (j.source_sha256) {
        const copySha = node('button', 'Copy SHA', 'icon-btn');
        copySha.type = 'button';
        copySha.onclick = async () => {
          try {
            await navigator.clipboard.writeText(j.source_sha256);
            showToast('Raw SHA-256 copied to clipboard.');
          } catch {showToast(shaText);}
        };
        shaRow.append(copySha);
      }

      const calRow = node('div', '', 'calibration-row');
      const camIn = document.createElement('input');
      camIn.type = 'text';
      camIn.maxLength = 100;
      camIn.placeholder = 'Camera label';
      camIn.value = j.camera_label || '';
      const startIn = document.createElement('input');
      startIn.type = 'text';
      startIn.placeholder = 'Recorded start UTC ISO (e.g. 2026-11-22T14:30:00Z)';
      startIn.value = j.recorded_start_iso || '';
      const offIn = document.createElement('input');
      offIn.type = 'number';
      offIn.step = '0.1';
      offIn.placeholder = 'Offset (s)';
      offIn.value = String(j.clock_offset_seconds ?? 0);
      const saveCal = node('button', 'Save Calibration');
      saveCal.type = 'button';
      saveCal.onclick = async () => {
        const recStart = startIn.value.trim();
        if (recStart && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(recStart)) {
          showToast('Recorded start must be a valid UTC ISO timestamp (e.g. 2026-11-22T14:30:00Z).', true);
          return;
        }
        saveCal.disabled = true;
        try {
          await jsonRequest(`/api/jobs/${j.id}/metadata`, {
            method: 'PATCH',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              camera_label: camIn.value.trim(),
              recorded_start_iso: recStart || null,
              clock_offset_seconds: Number(offIn.value || 0),
            }),
          });
          showToast('Camera label & DVR calibration saved.');
          await Promise.all([loadCaseDetail(caseId), loadAudit(), refresh()]);
        } catch (err) {
          showToast(err.message, true);
        } finally {
          saveCal.disabled = false;
        }
      };
      calRow.append(startIn, offIn, saveCal);
      const labelRow = node('div', '', 'page-actions');
      labelRow.append(node('span', 'Cam Label:', 'muted'), camIn);
      const btns = node('div', '', 'page-actions');
      if (j.status === 'completed') {
        const rev = node('a', 'Forensic Review ↗', 'button small dark');
        rev.href = `/jobs/${j.id}/review`;
        btns.append(rev);
      }
      const unlink = node('button', 'Unassign', 'icon-btn');
      unlink.type = 'button';
      unlink.onclick = async () => {
        unlink.disabled = true;
        try {
          await jsonRequest(`/api/jobs/${j.id}/metadata`, {
            method: 'PATCH',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({case_id: null}),
          });
          showToast('Clip unassigned from case.');
          await Promise.all([loadCases(), refresh(), loadAudit()]);
        } catch (err) {
          showToast(err.message, true);
          unlink.disabled = false;
        }
      };
      btns.append(unlink);
      card.append(top, shaRow, labelRow, calRow, btns);
      mediaHost.append(card);
    }

    const bmHost = el('case-bookmarks-list');
    bmHost.replaceChildren();
    if (!data.bookmarks.length) {
      bmHost.append(node('p', 'No pinned bookmarks yet. Open any recording in Forensic Review and pin key frames.', 'muted'));
    }
    for (const bm of data.bookmarks) {
      const card = node('div', '', 'dossier-card');
      const top = node('div', '', 'dossier-top');
      top.append(
        node('span', `${bm.tag.toUpperCase()} · frame #${bm.frame_index}`, 'status'),
        node('span', bm.wall_clock || `t=${bm.timestamp_seconds.toFixed(2)}s`, 'mono-chip'),
      );
      const capStrong = node('strong', bm.caption);
      const editRow = node('div', '', 'calibration-row');
      editRow.hidden = true;
      const capIn = document.createElement('input');
      capIn.type = 'text';
      capIn.maxLength = 300;
      capIn.value = bm.caption || '';
      const tagSel = document.createElement('select');
      for (const t of ['observation', 'arrival', 'handoff', 'vehicle', 'departure', 'suspect_lead']) {
        const o = node('option', t.replace('_', ' ').toUpperCase());
        o.value = t;
        tagSel.append(o);
      }
      tagSel.value = bm.tag || 'observation';
      const saveBm = node('button', 'Save', 'button small dark');
      saveBm.type = 'button';
      saveBm.onclick = async () => {
        saveBm.disabled = true;
        try {
          await jsonRequest(`/api/bookmarks/${bm.id}`, {
            method: 'PATCH',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({caption: capIn.value.trim(), tag: tagSel.value}),
          });
          showToast('Bookmark updated.');
          await Promise.all([loadCaseDetail(caseId), loadAudit()]);
        } catch (err) {
          showToast(err.message, true);
        } finally {
          saveBm.disabled = false;
        }
      };
      editRow.append(capIn, tagSel, saveBm);

      const act = node('div', '', 'page-actions');
      const jump = node('a', 'Inspect Frame ↗', 'button small dark');
      jump.href = `/jobs/${bm.job_id}/review#frame=${bm.frame_index}`;
      const editBtn = node('button', 'Edit', 'icon-btn');
      editBtn.type = 'button';
      editBtn.onclick = () => {editRow.hidden = !editRow.hidden;};
      const del = node('button', 'Remove', 'danger-btn icon-btn');
      del.type = 'button';
      del.onclick = async () => {
        del.disabled = true;
        try {
          await jsonRequest(`/api/bookmarks/${bm.id}`, {method: 'DELETE'});
          showToast('Bookmark removed.');
          await Promise.all([loadCaseDetail(caseId), loadCases(), loadAudit()]);
        } catch (err) {
          showToast(err.message, true);
          del.disabled = false;
        }
      };
      act.append(jump, editBtn, del);
      card.append(top, capStrong, editRow, act);
      bmHost.append(card);
    }

    const entHost = el('case-entities-list');
    entHost.replaceChildren();
    if (!data.entities.length) {
      entHost.append(node('p', 'No manually linked subject or vehicle dossiers yet.', 'muted'));
    }
    for (const ent of data.entities) {
      const card = node('div', '', 'dossier-card');
      const top = node('div', '', 'dossier-top');
      top.append(node('strong', ent.label), node('span', ent.kind.toUpperCase(), 'status'));
      const trackLinksRow = node('div', '', 'custody-strip');
      if (ent.linked_tracks.length) {
        for (const t of ent.linked_tracks) {
          const link = node('a', `${t.job_id.slice(0, 8)}:${t.track_id} ↗`, 'mono-chip');
          link.href = `/jobs/${t.job_id}/review`;
          trackLinksRow.append(link);
        }
      } else {
        trackLinksRow.append(node('span', 'Linked tracks: None', 'mono-chip'));
      }
      const act = node('div', '', 'page-actions');
      const editBtn = node('button', 'Edit Entity', 'icon-btn');
      editBtn.type = 'button';
      editBtn.onclick = () => {
        editingEntityId = ent.id;
        if (el('entity-label')) el('entity-label').value = ent.label || '';
        if (el('entity-kind')) el('entity-kind').value = ent.kind || 'person';
        if (el('entity-tracks')) el('entity-tracks').value = ent.linked_tracks.map(t => `${t.job_id}:${t.track_id}`).join(', ');
        if (el('entity-desc')) el('entity-desc').value = ent.description || '';
        if (el('entity-msg')) el('entity-msg').textContent = `Editing “${ent.label}” — submit form to save replacement.`;
      };
      const del = node('button', 'Delete', 'danger-btn icon-btn');
      del.type = 'button';
      del.onclick = async () => {
        del.disabled = true;
        try {
          await jsonRequest(`/api/entities/${ent.id}`, {method: 'DELETE'});
          showToast('Entity removed.');
          await Promise.all([loadCaseDetail(caseId), loadAudit()]);
        } catch (err) {
          showToast(err.message, true);
          del.disabled = false;
        }
      };
      act.append(editBtn, del);
      card.append(top, node('p', ent.description || 'No notes', 'muted'), trackLinksRow, act);
      entHost.append(card);
    }
    populateEntityTrackPicker(data.jobs);
  } catch (err) {
    if (empty) empty.hidden = false;
    if (panel) panel.hidden = true;
    showToast(err?.message || 'Could not load case dossier.', true);
  }
}

async function loadCases() {
  const host = el('cases-list');
  if (IS_PUBLIC_STATIC) {
    if (host) host.textContent = 'Local case database requires the local Fieldnote backend. Use Review > Report preview for sample case export.';
    return;
  }
  try {
    const data = await jsonRequest('/api/cases');
    knownCases = data.cases || [];
    if (el('nav-case-count')) el('nav-case-count').textContent = String(knownCases.length);
    if (el('sb-case-count')) el('sb-case-count').textContent = String(knownCases.length);
    MotionFX.animateCounter(el('home-stat-cases'), knownCases.length);
    syncCaseSelects();
    if (!host) return;
    host.replaceChildren();
    if (!knownCases.length) {
      host.append(node('p', 'No cases opened yet. Use the form above to open your first case.', 'muted'));
      selectedCaseId = null;
      if (el('case-empty')) el('case-empty').hidden = false;
      if (el('case-detail-panel')) el('case-detail-panel').hidden = true;
      return;
    }
    if (!selectedCaseId || !knownCases.some(c => c.id === selectedCaseId)) {
      selectedCaseId = knownCases[0].id;
    }
    for (const c of knownCases) {
      const item = node('button', '', `case-item${c.id === selectedCaseId ? ' is-selected' : ''}`);
      item.type = 'button';
      const top = node('div', '', 'case-item-top');
      top.append(node('span', c.case_number), node('span', c.status.replace('_', ' ')));
      item.append(top, node('strong', c.title), node('small', `${c.job_count || 0} clips · ${c.bookmark_count || 0} bookmarks`));
      item.onclick = () => {
        selectedCaseId = c.id;
        host.querySelectorAll('.case-item').forEach(b => b.classList.remove('is-selected'));
        item.classList.add('is-selected');
        loadCaseDetail(c.id);
      };
      host.append(item);
    }
    if (selectedCaseId) await loadCaseDetail(selectedCaseId);
  } catch {
    if (host) host.textContent = 'Could not load cases.';
  }
}

if (el('case-create-form')) {
  el('case-create-form').addEventListener('submit', async evt => {
    evt.preventDefault();
    const msg = el('case-form-msg');
    try {
      const res = await jsonRequest('/api/cases', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          case_number: el('new-case-number').value.trim(),
          title: el('new-case-title').value.trim(),
          investigator: el('new-case-investigator').value.trim(),
          notes: el('new-case-notes').value.trim(),
        }),
      });
      selectedCaseId = res.case.id;
      el('case-create-form').reset();
      if (msg) msg.textContent = `Opened ${res.case.case_number}.`;
      showToast(`Case ${res.case.case_number} opened.`);
      await Promise.all([loadCases(), loadAudit(), refresh()]);
    } catch (err) {
      if (msg) msg.textContent = err.message;
      showToast(err.message, true);
    }
  });
}

if (el('detail-case-status')) {
  el('detail-case-status').addEventListener('change', async () => {
    if (!selectedCaseId) return;
    try {
      await jsonRequest(`/api/cases/${encodeURIComponent(selectedCaseId)}`, {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({status: el('detail-case-status').value}),
      });
      showToast('Case status updated.');
      await Promise.all([loadCases(), loadAudit()]);
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

if (el('case-edit-toggle') && el('case-edit-form')) {
  el('case-edit-toggle').addEventListener('click', () => {
    el('case-edit-form').hidden = !el('case-edit-form').hidden;
  });
}
if (el('case-edit-cancel') && el('case-edit-form')) {
  el('case-edit-cancel').addEventListener('click', () => {el('case-edit-form').hidden = true;});
}
if (el('case-edit-form')) {
  el('case-edit-form').addEventListener('submit', async evt => {
    evt.preventDefault();
    if (!selectedCaseId) return;
    try {
      await jsonRequest(`/api/cases/${encodeURIComponent(selectedCaseId)}`, {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          case_number: el('edit-case-number').value.trim(),
          title: el('edit-case-title').value.trim(),
          investigator: el('edit-case-investigator').value.trim(),
          notes: el('edit-case-notes').value.trim(),
        }),
      });
      el('case-edit-form').hidden = true;
      showToast('Case metadata updated.');
      await Promise.all([loadCases(), loadAudit()]);
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

if (el('case-assign-btn') && el('case-assign-select')) {
  el('case-assign-btn').addEventListener('click', async () => {
    const jobId = el('case-assign-select').value;
    if (!selectedCaseId || !jobId) return;
    const btn = el('case-assign-btn');
    btn.disabled = true;
    try {
      await jsonRequest(`/api/jobs/${encodeURIComponent(jobId)}/metadata`, {
        method: 'PATCH',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({case_id: selectedCaseId}),
      });
      showToast('Clip assigned to case.');
      await Promise.all([loadCases(), refresh(), loadAudit()]);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
}

if (el('entity-add-track-btn') && el('entity-track-picker') && el('entity-tracks')) {
  el('entity-add-track-btn').addEventListener('click', () => {
    const val = el('entity-track-picker').value;
    if (!val) return;
    const existing = el('entity-tracks').value.split(',').map(s => s.trim()).filter(Boolean);
    if (!existing.includes(val)) existing.push(val);
    el('entity-tracks').value = existing.join(', ');
  });
}

if (el('case-delete-btn')) {
  let deleteArmed = false;
  let deleteTimer = null;
  el('case-delete-btn').addEventListener('click', async () => {
    if (!selectedCaseId) return;
    const btn = el('case-delete-btn');
    if (!deleteArmed) {
      deleteArmed = true;
      btn.textContent = 'Confirm delete case';
      btn.classList.add('confirming');
      deleteTimer = setTimeout(() => {
        deleteArmed = false;
        btn.textContent = 'Delete Case';
        btn.classList.remove('confirming');
      }, 4000);
      return;
    }
    clearTimeout(deleteTimer);
    deleteArmed = false;
    btn.textContent = 'Delete Case';
    btn.classList.remove('confirming');
    try {
      await jsonRequest(`/api/cases/${encodeURIComponent(selectedCaseId)}`, {method: 'DELETE'});
      selectedCaseId = null;
      showToast('Case deleted.');
      await Promise.all([loadCases(), refresh(), loadAudit()]);
    } catch (err) {
      showToast(err.message, true);
    }
  });
}

if (el('entity-form')) {
  el('entity-form').addEventListener('submit', async evt => {
    evt.preventDefault();
    if (!selectedCaseId) return;
    const msg = el('entity-msg');
    try {
      const links = el('entity-tracks').value
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
        .map(part => {
          const [jid, tid] = part.split(':').map(x => x.trim());
          if (!jid || !tid) throw Error('Format tracks as jobId:trackId (comma-separated).');
          return {job_id: jid, track_id: tid};
        });
      await jsonRequest(`/api/cases/${encodeURIComponent(selectedCaseId)}/entities`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          label: el('entity-label').value.trim(),
          kind: el('entity-kind').value,
          linked_tracks: links,
          description: el('entity-desc').value.trim(),
        }),
      });
      if (editingEntityId) {
        await jsonRequest(`/api/entities/${editingEntityId}`, {method: 'DELETE'}).catch(() => null);
        editingEntityId = null;
      }
      el('entity-form').reset();
      if (msg) msg.textContent = 'Entity dossier link saved.';
      showToast('Entity dossier link saved.');
      await Promise.all([loadCaseDetail(selectedCaseId), loadAudit()]);
    } catch (err) {
      if (msg) msg.textContent = err.message;
      showToast(err.message, true);
    }
  });
}

async function runLeadSearch(evt) {
  if (evt) evt.preventDefault();
  const params = new URLSearchParams();
  if (el('search-q')?.value.trim()) params.set('q', el('search-q').value.trim());
  if (el('search-case')?.value) params.set('case_id', el('search-case').value);
  if (el('search-label')?.value.trim()) params.set('label', el('search-label').value.trim());
  if (el('search-color')?.value.trim()) params.set('color', el('search-color').value.trim());
  if (el('search-plate')?.value.trim()) params.set('plate', el('search-plate').value.trim());
  if (el('search-event')?.value.trim()) params.set('event_type', el('search-event').value.trim());
  const host = el('search-results');
  const summary = el('search-summary');
  if (!host) return;
  try {
    const data = await jsonRequest('/api/search?' + params.toString());
    const results = data.results || [];
    if (summary) summary.textContent = `${results.length} matching observation${results.length === 1 ? '' : 's'}`;
    host.replaceChildren();
    if (!results.length) {
      const empty = node('div', '', 'empty-state');
      empty.append(node('strong', 'No matching leads found'), node('span', 'Try broader keywords, partial plate characters, or clear the case filter.'));
      host.append(empty);
      return;
    }
    for (const hit of results) {
      const card = node('article', '', 'search-card');
      if (hit.preview_url) {
        const img = document.createElement('img');
        img.src = hit.preview_url;
        img.alt = `Frame ${hit.frame_index}`;
        card.append(img);
      } else {
        card.append(node('div', `FRAME ${hit.frame_index}`, 'search-thumb-empty'));
      }
      const info = node('div', '');
      const top = node('div', '', 'dossier-top');
      top.append(node('span', hit.match_kind.toUpperCase(), 'status'), node('span', hit.wall_clock || `t=${hit.timestamp_seconds.toFixed(2)}s`, 'mono-chip'));
      const openLink = node('a', 'Inspect Frame ↗', 'button small dark');
      openLink.href = hit.review_url;
      openLink.style.marginTop = '8px';
      info.append(
        top,
        node('strong', hit.summary),
        node('p', `Camera: ${hit.camera_label}${hit.source_sha256 ? ' · SHA-256 ' + hit.source_sha256.slice(0, 10) + '…' : ''}`, 'muted'),
        openLink,
      );
      card.append(info);
      host.append(card);
    }
  } catch (err) {
    if (summary) summary.textContent = err.message;
  }
}

if (el('lead-search-form')) {
  el('lead-search-form').addEventListener('submit', runLeadSearch);
}
if (el('search-reset')) {
  el('search-reset').addEventListener('click', () => {
    el('lead-search-form').reset();
    if (el('search-summary')) el('search-summary').textContent = '';
    runLeadSearch();
  });
}

let previewUrl;
function updateModeUI() {
  const wrap = el('crops-wrap');
  if (wrap) wrap.hidden = el('mode').value !== 'plates';
}
function fileSelected() {
  updateModeUI();
  const video = el('preview-video'), image = el('preview-image');
  video.pause(); video.removeAttribute('src'); video.load(); image.removeAttribute('src');
  video.hidden = image.hidden = true;
  if (previewUrl) {URL.revokeObjectURL(previewUrl); previewUrl = null;}

  const file = el('file').files[0];
  el('file-title').textContent = file ? file.name : 'Drop your video or image here';
  el('file-caption').textContent = file ? `${(file.size / 1048576).toFixed(1)} MB · click to choose a different file` : 'or browse files on your computer';
  const error = file ? uploadError(file, el('mode').value) : '';
  message(error, Boolean(error));
  el('file-preview').hidden = !file || Boolean(error);
  setUploadStep(file && !error ? 2 : 1);
  if (file && !error) {
    previewUrl = URL.createObjectURL(file);
    const target = /\.(jpe?g|png)$/i.test(file.name) ? image : video;
    target.src = previewUrl; target.hidden = false;
    el('preview-note').textContent = 'Preview only. Analysis starts when you choose Ingest & Analyze Footage.';
  }
}
el('preview-video').addEventListener('error', () => {
  if (previewUrl) el('preview-note').textContent = 'Your browser cannot preview this video. You can still try analyzing it.';
});
el('clear-file').addEventListener('click', () => {el('file').value = ''; fileSelected(); el('file').focus();});
const presets = document.querySelectorAll('[name=preset]');
presets.forEach(input => input.addEventListener('change', () => {el('limit').value = input.value;}));
el('limit').addEventListener('input', () => presets.forEach(input => {input.checked = input.value === el('limit').value;}));
window.addEventListener('pagehide', () => {if (previewUrl) URL.revokeObjectURL(previewUrl); if (eventSource) eventSource.close();});
el('file').addEventListener('change', fileSelected);
el('mode').addEventListener('change', fileSelected);
el('dropzone').addEventListener('dragover', event => {event.preventDefault(); el('dropzone').classList.add('dragover');});
el('dropzone').addEventListener('dragleave', () => el('dropzone').classList.remove('dragover'));
el('dropzone').addEventListener('drop', event => {
  event.preventDefault(); el('dropzone').classList.remove('dragover');
  if (uploading) return;
  if (event.dataTransfer.files.length !== 1) {message('Choose one recording at a time.', true); return;}
  el('file').files = event.dataTransfer.files;
  fileSelected();
});
el('upload').addEventListener('submit', event => {
  event.preventDefault();
  if (uploading || activeJob || !online) return;
  const file = el('file').files[0], error = uploadError(file, el('mode').value);
  if (error) {message(error, true); return;}
  const recStart = el('recorded-start')?.value.trim() || '';
  if (recStart && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(recStart)) {
    message('Recorded start must be a valid UTC ISO timestamp (e.g. 2026-11-22T14:30:00Z).', true);
    return;
  }
  uploading = true; updateStart(); setUploadStep(2);
  const controlIds = ['file', 'mode', 'limit', 'clear-file', 'stride', 'profile', 'tracker', 'detector-profile', 'device', 'half-precision', 'vehicle-crops', 'case-select', 'camera-label', 'recorded-start', 'clock-offset'];
  for (const id of controlIds) if (el(id)) el(id).disabled = true;
  presets.forEach(input => {input.disabled = true;});
  if (el('cancel-upload')) el('cancel-upload').hidden = false;
  el('progress').value = 0; el('progress').hidden = false;
  message('Hashing SHA-256 & uploading to local workspace…');
  const request = new XMLHttpRequest();
  activeUploadXhr = request;
  request.open('POST', '/api/jobs');
  request.setRequestHeader('Content-Type', 'application/octet-stream');
  const dot = file.name.lastIndexOf('.');
  const ext = dot > 0 ? file.name.slice(dot).toLowerCase() : '';
  request.setRequestHeader('X-File-Extension', ext);
  request.setRequestHeader('X-Analysis-Mode', el('mode').value);
  request.setRequestHeader('X-Frame-Limit', el('limit').value);
  request.setRequestHeader('X-Original-Filename', file.name.replace(/[^\x20-\x7e]/g, '_').slice(0, 160));
  if (el('stride')) request.setRequestHeader('X-Frame-Stride', el('stride').value);
  if (el('profile')) request.setRequestHeader('X-Reasoning-Profile', el('profile').value);
  if (el('tracker')) request.setRequestHeader('X-Tracker', el('tracker').value);
  if (el('detector-profile')) request.setRequestHeader('X-Detector-Profile', el('detector-profile').value);
  if (el('device')) request.setRequestHeader('X-Device', el('device').value);
  if (el('half-precision')) request.setRequestHeader('X-Half-Precision', el('half-precision').checked ? '1' : '0');
  if (el('vehicle-crops')) request.setRequestHeader('X-Vehicle-Crops', el('vehicle-crops').checked ? '1' : '0');
  if (el('case-select')?.value) request.setRequestHeader('X-Case-Id', el('case-select').value);
  if (el('camera-label')?.value.trim()) request.setRequestHeader('X-Camera-Label', el('camera-label').value.trim().replace(/[^\x20-\x7e]/g, '').slice(0, 100));
  if (recStart) request.setRequestHeader('X-Recorded-Start', recStart.slice(0, 40));
  if (el('clock-offset')?.value) request.setRequestHeader('X-Clock-Offset', el('clock-offset').value);
  request.upload.onprogress = e => {if (e.lengthComputable) {el('progress').value = e.loaded / e.total * 100; if (e.loaded === e.total) message('Upload received. Starting your analysis…');}};
  request.onload = () => {
    try {
      const result = JSON.parse(request.responseText);
      if (request.status !== 202) throw Error(result.error || 'Upload failed. Please try again.');
      activeJob = true;
      setUploadStep(3);
      el('file').value = '';
      fileSelected();
      message('Your analysis has started. Opening your Workspace dashboard…');
      showToast('Upload complete; analysis started.');
      navigateTo('history');
    } catch (error) {message(error.message, true); showToast(error.message, true);}
  };
  request.onerror = () => {
    message('The connection was interrupted. Check your workspace before retrying; the server may have received the upload.', true);
    showToast('Upload interrupted.', true);
  };
  request.onabort = () => {
    message('Upload cancelled.');
    showToast('Upload cancelled.');
  };
  request.onloadend = () => {
    activeUploadXhr = null;
    if (el('cancel-upload')) el('cancel-upload').hidden = true;
    uploading = false; el('progress').hidden = true;
    for (const id of controlIds) if (el(id)) el(id).disabled = false;
    presets.forEach(input => {input.disabled = false;});
    updateStart(); refresh(); loadSystemStatus(); loadCases();
  };
  request.send(file);
});

if (el('cancel-upload')) {
  el('cancel-upload').addEventListener('click', () => {
    if (activeUploadXhr) activeUploadXhr.abort();
  });
}

if (el('seed-demo-btn')) {
  el('seed-demo-btn').addEventListener('click', async () => {
    const btn = el('seed-demo-btn');
    btn.disabled = true;
    try {
      const job = await jsonRequest('/api/demo-job', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({case_id: el('case-select')?.value || null}),
      });
      showToast('36-frame demo job seeded in workspace.');
      await Promise.all([refresh(), loadCases(), loadAudit()]);
      if (job?.id) {
        mfSlotState[0].sourceId = job.id;
        mfSlotState[0].offset = 0;
        navigateTo('multiframe');
      }
    } catch (err) {
      message(err.message, true);
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
}

if (el('stream-capture-form')) {
  el('stream-capture-form').addEventListener('submit', async evt => {
    evt.preventDefault();
    const btn = el('stream-start-btn');
    const msgEl = el('stream-message');
    if (btn) btn.disabled = true;
    if (msgEl) msgEl.textContent = 'Starting bounded stream capture…';
    try {
      const body = {
        stream: el('stream-url').value.trim(),
        credentials_env: el('stream-credentials-env')?.value.trim() || '',
        camera_label: el('stream-camera-label')?.value.trim() || '',
        case_id: el('stream-case-select')?.value || null,
        limit: Number(el('stream-limit')?.value || 30),
        stride: Number(el('stream-stride')?.value || 5),
        tracker: el('stream-tracker')?.value || 'kalman',
      };
      await jsonRequest('/api/streams/capture', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body),
      });
      if (msgEl) msgEl.textContent = 'Stream capture job started.';
      showToast('Live stream capture job queued.');
      await refresh();
      navigateTo('history');
    } catch (err) {
      if (msgEl) msgEl.textContent = err.message;
      showToast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
}

const CMD_ACTIONS = [
  {title: 'Go to Home', hint: 'Field Note Analyzer overview & sample entry', run: () => navigateTo('overview')},
  {title: 'Open sample review', hint: 'Playable 12.5s sample clip & mixed-frame findings', run: () => window.FieldNoteAnalyzer?.loadPublicSample({navigate: true})},
  {title: 'Open evidence', hint: 'Select local JSON/JSONL + video or queue backend job', run: () => navigateTo('open')},
  {title: 'Review workspace', hint: 'Timeline playback & findings search', run: () => navigateTo('review')},
  {title: 'Video origin panel', hint: 'Content Credentials, media SHA-256 & audit chain', run: () => navigateTo('origin')},
  {title: 'Places comparison panel', hint: 'Video still, map pin, reference photo & fallback', run: () => navigateTo('places')},
  {title: 'Report preview panel', hint: 'Active-case dossier preview & export retry', run: () => navigateTo('report')},
  {title: 'Go to Command Dashboard', hint: 'KPIs, 2×2 camera wall & queue', run: () => navigateTo('dashboard')},
  {title: 'Go to Multi-Frame Matrix Wall', hint: 'Synchronized multi-clip grid & Contact Sheet', run: () => navigateTo('multiframe')},
  {title: 'Go to Case Desk', hint: 'Manage investigation dossiers & custody hash chain', run: () => navigateTo('cases')},
  {title: 'Go to Cross-Clip Search', hint: 'Filter across clips by plate, color, class or alert', run: () => navigateTo('search')},
  {title: 'Go to Local Video Intake', hint: 'Ingest new MP4/MOV/JPG with SHA-256 custody', run: () => navigateTo('analyze')},
  {title: 'Go to Workspace Queue', hint: 'Live SSE jobs, pruning & logs', run: () => navigateTo('history')},
  {title: 'Go to Saved Scene Demo', hint: 'Kolkata single-frame RelateAnything example', run: () => navigateTo('demo')},
  {title: 'Go to Docs & CLI', hint: 'Commands, Docker Compose & integrity FAQ', run: () => navigateTo('questions')},
  {title: 'Multi-Frame: 2×2 Quad Layout', hint: 'Compare 4 camera viewports', run: () => {mfLayout = '2x2'; navigateTo('multiframe');}},
  {title: 'Multi-Frame: 24-Tile Contact Sheet', hint: 'Inspect one recording across 24 sampled frames', run: () => {mfLayout = 'sheet'; navigateTo('multiframe');}},
  {title: 'Toggle Split Monitor Dock', hint: 'Pin/unpin side-by-side live monitor panel', run: () => el('split-dock-toggle')?.click()},
  {title: 'Toggle Dark / Light Surface', hint: 'Switch archival light / dark theme', run: () => el('theme-toggle')?.click()},
  {title: 'Toggle Motion / Reduced Motion', hint: 'Enable/disable transitions & Hairline animation', run: () => el('fx-toggle')?.click()},
];

function renderCommandPalette(filter = '') {
  const list = el('cmd-palette-list');
  if (!list) return;
  const q = filter.trim().toLowerCase();
  const matches = CMD_ACTIONS.filter(a => `${a.title} ${a.hint}`.toLowerCase().includes(q));
  list.replaceChildren();
  if (!matches.length) {
    list.append(node('p', 'No matching commands.', 'muted'));
    return;
  }
  matches.forEach((item, idx) => {
    const btn = node('button', '', `cmd-palette-item${idx === 0 ? ' is-highlighted' : ''}`);
    btn.type = 'button';
    btn.append(node('strong', item.title), node('small', item.hint));
    btn.onclick = () => {
      if (el('cmd-palette')) el('cmd-palette').hidden = true;
      item.run();
    };
    list.append(btn);
  });
}

function closePalette() {
  const modal = el('cmd-palette');
  if (modal) modal.hidden = true;
  if (cmdFocusReturn && typeof cmdFocusReturn.focus === 'function') {
    cmdFocusReturn.focus();
    cmdFocusReturn = null;
  }
}

function initRouterThemeAndShell() {
  document.addEventListener('click', event => {
    const link = event.target.closest('[data-nav], [data-go]');
    if (!link) return;
    const route = link.dataset.nav || link.dataset.go;
    if (route) {
      event.preventDefault();
      navigateTo(route);
    }
  });

  const resolveInitialRoute = () => {
    const hash = (window.location.hash || '').replace(/^#/, '');
    if (hash) return normalizeRoute(hash);
    const seg = (window.location.pathname || '').replace(/^\/+|\/+$/g, '');
    return seg ? normalizeRoute(seg) : 'overview';
  };
  const syncFromUrl = () => navigateTo(resolveInitialRoute(), false);
  window.addEventListener('hashchange', syncFromUrl);
  window.addEventListener('popstate', syncFromUrl);
  syncFromUrl();

  // Sidebar collapse & mobile/showcase drawer
  const shell = el('app-shell');
  const sbBtn = el('sidebar-toggle');
  if (shell && sbBtn) {
    const applySidebar = collapsed => {
      shell.classList.toggle('sidebar-collapsed', collapsed);
      shell.classList.toggle('sidebar-open', !collapsed && (shell.classList.contains('mode-showcase') || window.innerWidth <= 960));
      sbBtn.setAttribute('aria-expanded', String(!collapsed));
    };
    try {applySidebar(localStorage.getItem('fieldnote_sb') === '1');} catch {}
    sbBtn.addEventListener('click', () => {
      if (shell.classList.contains('mode-showcase') || window.innerWidth <= 960) {
        const opening = !shell.classList.contains('sidebar-open');
        shell.classList.toggle('sidebar-open', opening);
        sbBtn.setAttribute('aria-expanded', String(opening));
        return;
      }
      const next = !shell.classList.contains('sidebar-collapsed');
      applySidebar(next);
      try {localStorage.setItem('fieldnote_sb', next ? '1' : '0');} catch {}
    });
  }

  // Split Monitor Dock
  const dock = el('split-dock');
  const dockToggle = el('split-dock-toggle');
  const dockClose = el('split-dock-close');
  const setDock = open => {
    splitDockOpen = Boolean(open);
    if (dock) dock.hidden = !splitDockOpen;
    if (shell) shell.classList.toggle('has-dock', splitDockOpen);
    if (dockToggle) dockToggle.setAttribute('aria-pressed', String(splitDockOpen));
    if (splitDockOpen) refreshSplitDock();
  };
  if (dockToggle) dockToggle.addEventListener('click', () => setDock(!splitDockOpen));
  if (dockClose) dockClose.addEventListener('click', () => setDock(false));

  // Theme toggle (light-first archival theme)
  const applyTheme = mode => {
    const isDark = mode === 'dark';
    if (isDark) document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.setAttribute('data-theme', 'light');
    const toggle = el('theme-toggle');
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(isDark));
      toggle.textContent = isDark ? 'Light surface' : 'Dark surface';
    }
    window.dispatchEvent(new CustomEvent('fieldnote:themechange', {detail: {mode}}));
  };
  try {applyTheme(localStorage.getItem('fieldnote_theme') || 'light');} catch {applyTheme('light');}
  if (el('theme-toggle')) {
    el('theme-toggle').addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      applyTheme(next);
      try {localStorage.setItem('fieldnote_theme', next);} catch {}
    });
  }

  // Reduced-motion / FX Toggle
  const fxBtn = el('fx-toggle');
  const syncFxUi = () => {
    document.documentElement.classList.toggle('fx-off', !fxEnabled);
    if (fxBtn) {
      fxBtn.setAttribute('aria-pressed', String(fxEnabled));
      fxBtn.textContent = fxEnabled ? 'Motion: On' : 'Motion: Reduced';
    }
    window.dispatchEvent(new CustomEvent('fieldnote:fxchange', {detail: {fxEnabled}}));
  };
  syncFxUi();
  if (fxBtn) {
    fxBtn.addEventListener('click', () => {
      fxEnabled = !fxEnabled;
      try {localStorage.setItem('fieldnote_fx', fxEnabled ? '1' : '0');} catch {}
      syncFxUi();
    });
  }

  if (el('prune-storage-btn')) {
    el('prune-storage-btn').addEventListener('click', async () => {
      const btn = el('prune-storage-btn');
      const statusEl = el('prune-status-msg');
      if (btn) btn.disabled = true;
      try {
        const res = await jsonRequest('/api/workspace/prune', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({}),
        });
        const msg = `Pruned ${res.removed || 0} unassigned job(s); protected ${res.protected_case_jobs || 0} case-linked job(s).`;
        if (statusEl) statusEl.textContent = msg;
        showToast(msg);
        await Promise.all([refresh(), loadSystemStatus(), loadAudit()]);
      } catch (err) {
        if (statusEl) statusEl.textContent = err.message;
        showToast(err.message, true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  // Multi-Frame Toolbar bindings
  document.querySelectorAll('[data-mf-layout]').forEach(btn => {
    btn.addEventListener('click', () => {
      mfLayout = btn.dataset.mfLayout;
      loadMultiFrameWall();
    });
  });
  if (el('mf-play-btn')) el('mf-play-btn').addEventListener('click', () => toggleMfPlay());
  if (el('mf-prev-btn')) el('mf-prev-btn').addEventListener('click', () => {
    const maxVal = Number(el('mf-master-scrub')?.max || 0);
    mfMasterIndex = mfMasterIndex > 0 ? mfMasterIndex - 1 : maxVal;
    if (mfLayout === 'sheet') loadMultiFrameWall();
    else updateMultiFrameViewports();
  });
  if (el('mf-next-btn')) el('mf-next-btn').addEventListener('click', () => {
    const maxVal = Number(el('mf-master-scrub')?.max || 0);
    mfMasterIndex = maxVal > 0 ? (mfMasterIndex + 1) % (maxVal + 1) : 0;
    if (mfLayout === 'sheet') loadMultiFrameWall();
    else updateMultiFrameViewports();
  });
  if (el('mf-master-scrub')) el('mf-master-scrub').addEventListener('input', evt => {
    mfMasterIndex = Number(evt.target.value);
    if (mfLayout === 'sheet') loadMultiFrameWall();
    else updateMultiFrameViewports();
  });
  if (el('mf-speed-select')) el('mf-speed-select').addEventListener('change', () => {
    if (mfPlaying) toggleMfPlay(true);
  });
  if (el('mf-reset-sync-btn')) el('mf-reset-sync-btn').addEventListener('click', () => {
    mfMasterIndex = 0;
    for (const s of mfSlotState) {s.frameIdx = 0; s.offset = 0;}
    if (el('mf-sync-chk')) el('mf-sync-chk').checked = true;
    loadMultiFrameWall();
  });
  if (el('mf-refresh-btn')) el('mf-refresh-btn').addEventListener('click', () => {
    frameSummariesCache.clear();
    mfBuiltSignature = '';
    loadMultiFrameWall();
  });
  if (el('mf-sheet-clip')) el('mf-sheet-clip').addEventListener('change', () => {
    mfSlotState[0].sourceId = el('mf-sheet-clip').value;
    mfSheetPage = 0;
    loadMultiFrameWall();
  });
  if (el('mf-sheet-prev')) el('mf-sheet-prev').addEventListener('click', () => {
    if (mfSheetPage > 0) {mfSheetPage--; loadMultiFrameWall();}
  });
  if (el('mf-sheet-next')) el('mf-sheet-next').addEventListener('click', () => {
    mfSheetPage++;
    loadMultiFrameWall();
  });
  for (const id of ['mf-sync-chk', 'mf-boxes-chk', 'mf-hud-chk']) {
    if (el(id)) el(id).addEventListener('change', () => loadMultiFrameWall());
  }
  if (el('dash-refresh-btn')) el('dash-refresh-btn').addEventListener('click', () => {
    frameSummariesCache.clear();
    dashBuiltSignature = '';
    loadDashboard();
  });
  if (el('dash-matrix-play')) el('dash-matrix-play').addEventListener('click', () => {
    dashMatrixPlaying = !dashMatrixPlaying;
    syncDashMatrixCycle();
  });
  if (el('dash-3d-rotate')) el('dash-3d-rotate').addEventListener('click', () => {
    topologySceneState.autoOrbit = !topologySceneState.autoOrbit;
    el('dash-3d-rotate').setAttribute('aria-pressed', String(topologySceneState.autoOrbit));
    el('dash-3d-rotate').textContent = topologySceneState.autoOrbit ? '⟳ Auto-Orbit' : '⏸ Paused';
  });
  for (const btnId of ['hero-mode-live', 'hero-mode-demo']) {
    if (el(btnId)) {
      el(btnId).addEventListener('click', () => {
        heroMode = el(btnId).dataset.heroMode || 'live';
        syncHeroShowcase();
      });
    }
  }

  // Command palette + keyboard shortcuts
  const openPalette = () => {
    const modal = el('cmd-palette');
    if (!modal) return;
    cmdFocusReturn = document.activeElement;
    modal.hidden = false;
    if (el('cmd-palette-input')) {
      el('cmd-palette-input').value = '';
      renderCommandPalette('');
      el('cmd-palette-input').focus();
    }
  };
  if (el('cmd-palette-btn')) el('cmd-palette-btn').addEventListener('click', openPalette);
  if (el('cmd-palette-close')) el('cmd-palette-close').addEventListener('click', closePalette);
  if (el('cmd-palette')) el('cmd-palette').addEventListener('click', e => {if (e.target === el('cmd-palette')) closePalette();});
  if (el('cmd-palette-input')) {
    el('cmd-palette-input').addEventListener('input', e => renderCommandPalette(e.target.value));
    el('cmd-palette-input').addEventListener('keydown', evt => {
      const items = [...document.querySelectorAll('#cmd-palette-list .cmd-palette-item')];
      if (!items.length) return;
      let curIdx = items.findIndex(b => b.classList.contains('is-highlighted'));
      if (curIdx < 0) curIdx = 0;
      if (evt.key === 'ArrowDown') {
        evt.preventDefault();
        items[curIdx]?.classList.remove('is-highlighted');
        items[(curIdx + 1) % items.length].classList.add('is-highlighted');
      } else if (evt.key === 'ArrowUp') {
        evt.preventDefault();
        items[curIdx]?.classList.remove('is-highlighted');
        items[(curIdx - 1 + items.length) % items.length].classList.add('is-highlighted');
      } else if (evt.key === 'Enter') {
        evt.preventDefault();
        items[curIdx]?.click();
      }
    });
  }

  document.addEventListener('keydown', evt => {
    const tag = (document.activeElement?.tagName || '').toUpperCase();
    const editingField = ['INPUT', 'SELECT', 'TEXTAREA'].includes(tag);
    if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === 'k') {
      evt.preventDefault();
      if (el('cmd-palette')?.hidden) openPalette();
      else closePalette();
    } else if (evt.key === 'Escape' && el('cmd-palette') && !el('cmd-palette').hidden) {
      closePalette();
    } else if (evt.altKey && !evt.ctrlKey && !evt.metaKey && /^[1-9]$/.test(evt.key)) {
      const order = ['overview', 'dashboard', 'multiframe', 'cases', 'search', 'analyze', 'history', 'demo', 'questions'];
      const chosen = order[Number(evt.key) - 1];
      if (chosen) {evt.preventDefault(); navigateTo(chosen);}
    } else if (!editingField && document.querySelector('.page-view.is-active')?.dataset.page === 'multiframe') {
      if (evt.code === 'Space') {evt.preventDefault(); toggleMfPlay();}
      else if (evt.key === 'ArrowLeft') {evt.preventDefault(); el('mf-prev-btn')?.click();}
      else if (evt.key === 'ArrowRight') {evt.preventDefault(); el('mf-next-btn')?.click();}
    }
  });

  document.querySelectorAll('[data-copy]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const text = btn.dataset.copy;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copied ✓';
        setTimeout(() => {btn.textContent = 'Copy';}, 1800);
      } catch {
        btn.textContent = 'Select manually';
        setTimeout(() => {btn.textContent = 'Copy';}, 1800);
      }
    });
  });

  const heroCard = el('hero-visual');
  if (heroCard) {
    heroCard.addEventListener('mousemove', e => {
      if (!fxEnabled) return;
      const rect = heroCard.getBoundingClientRect();
      const px = (e.clientX - rect.left) / rect.width - 0.5;
      const py = (e.clientY - rect.top) / rect.height - 0.5;
      heroCard.style.setProperty('--rx', `${(-py * 5).toFixed(2)}deg`);
      heroCard.style.setProperty('--ry', `${(px * 6).toFixed(2)}deg`);
    });
    heroCard.addEventListener('mouseleave', () => {
      heroCard.style.setProperty('--rx', '0deg');
      heroCard.style.setProperty('--ry', '-1.5deg');
    });
  }
}

function renderHeroFrame(frame, label, jobId, totalCount) {
  const img = el('hero-preview-img');
  const svgHost = el('hero-overlay-svg');
  if (img && frame?.preview_url && img.getAttribute('src') !== frame.preview_url) {
    img.src = frame.preview_url;
  }
  if (svgHost && frame) {
    const built = renderFrameOverlaySvg(frame, true);
    svgHost.setAttribute('viewBox', built.getAttribute('viewBox') || '0 0 1280 907');
    svgHost.replaceChildren(...built.childNodes);
  }
  const dets = (frame?.regions || []).length;
  const rels = (frame?.confirmed_relations?.length || frame?.relations?.length || 0);
  if (el('hero-win-title')) el('hero-win-title').textContent = `fieldnote · ${label}`;
  if (el('hero-win-tag')) el('hero-win-tag').textContent = `FRAME #${frame?.frame_index ?? 0} · ${dets} DET · ${rels} EDGES`;
  if (el('hero-obs-small')) el('hero-obs-small').textContent = jobId ? `LIVE ANALYZED STREAM · ${totalCount} SAMPLES` : 'SAVED SCENE GRAPH · IMAGE 001';
  if (el('hero-obs-title')) {
    const topRel = (frame?.confirmed_relations?.[0] || frame?.relations?.[0]);
    if (!jobId && topRel) {
      el('hero-obs-title').replaceChildren(node('span', 'Person '), node('em', topRel.predicate || 'riding'), node('span', ' horse'));
    } else {
      el('hero-obs-title').textContent = `${dets} detected regions · ${rels} relational edges`;
    }
  }
  if (el('hero-visual')) {
    el('hero-visual').dataset.go = jobId ? 'multiframe' : 'demo';
    el('hero-visual').href = jobId ? '#multiframe' : '#demo';
  }
}

async function syncHeroShowcase() {
  if (heroLiveTimer) {clearInterval(heroLiveTimer); heroLiveTimer = null;}
  const liveJob = latestJobs.find(j => j.status === 'completed');
  const effectiveLive = heroMode === 'live' && Boolean(liveJob);
  document.querySelectorAll('[data-hero-mode]').forEach(btn => {
    btn.classList.toggle('is-selected', (btn.dataset.heroMode === 'live') === effectiveLive);
  });
  if (effectiveLive && liveJob) {
    const sum = await ensureJobSummary(liveJob.id);
    const frames = sum?.frames || [];
    if (frames.length) {
      updateTopologyFromFrames(frames);
      const label = liveJob.camera_label || liveJob.original_filename || liveJob.id.slice(0, 8);
      const step = () => {
        if (document.querySelector('.page-view.is-active')?.dataset.page !== 'overview') return;
        const f = frames[heroLiveIdx % frames.length];
        renderHeroFrame(f, label, liveJob.id, frames.length);
      };
      step();
      heroLiveTimer = setInterval(() => {
        if (!fxEnabled || heroMode !== 'live') return;
        heroLiveIdx = (heroLiveIdx + 1) % frames.length;
        step();
      }, 1350);
      return;
    }
  }
  const demo = await ensureDemoCache();
  if (demo?.frames?.[0]) {
    renderHeroFrame(demo.frames[0], 'scene-graph-explorer', null, 1);
  }
}

function syncDashMatrixCycle() {
  const btn = el('dash-matrix-play');
  if (btn) {
    btn.setAttribute('aria-pressed', String(dashMatrixPlaying));
    btn.textContent = dashMatrixPlaying ? '⏸ Pause Cycle' : '▶ Live Cycle';
  }
  if (dashMatrixTimer) {clearInterval(dashMatrixTimer); dashMatrixTimer = null;}
  if (dashMatrixPlaying && document.querySelector('.page-view.is-active')?.dataset.page === 'dashboard') {
    dashMatrixTimer = setInterval(() => {
      if (!fxEnabled || !dashMatrixPlaying) return;
      if (document.querySelector('.page-view.is-active')?.dataset.page !== 'dashboard') return;
      for (let i = 0; i < 4; i++) dashMatrixOffsets[i]++;
      updateDashboardMatrixViewports();
    }, 1800);
  }
}

initRouterThemeAndShell();
MotionFX.initObserversAndParallax();
if (!IS_PUBLIC_STATIC) {
  init3DSceneCanvas('hero-3d-canvas', false);
  init3DSceneCanvas('dashboard-3d-canvas', true);
}
syncHeroShowcase();
loadDemo();
if (IS_PUBLIC_STATIC) {
  if (el('sidebar-runtime-pill')) el('sidebar-runtime-pill').textContent = 'Public static & browser-local';
  if (el('overview-runtime')) el('overview-runtime').textContent = 'Browser review active';
  if (el('connection')) el('connection').textContent = 'Static hosting (local files open in browser)';
  if (el('system-status')) el('system-status').textContent = 'Local Python backend is offline on static hosting. Open local JSONL/video files directly in Open Evidence.';
  if (el('home-stat-audit')) el('home-stat-audit').textContent = 'Local backend only';
  updateStart();
} else {
  loadSystemStatus();
  loadCases();
  loadAudit();
  updateModeUI();
  updateStart();
  refresh();
  connectEvents();
  setInterval(() => {
    if (!eventSource || eventSource.readyState === 2) {
      const wasOffline = !online;
      refresh().then(() => {
        if (wasOffline && online) {
          loadSystemStatus();
          loadCases();
          loadAudit();
        }
      });
      if (!eventSource) connectEvents();
    }
  }, 3000);
}

function addEvaluation(card,job){
const details=node('details','');details.append(node('summary','Evaluate against reviewed annotations'));
const help=node('p','Choose annotations JSON for this exact run. Scores compare emitted events and confirmed relations with your labels; they do not measure every detection.');
const label=node('label','Annotations JSON');const input=document.createElement('input');input.type='file';input.accept='.json';label.append(input);
const output=node('pre','');output.setAttribute('role','status');output.style.whiteSpace='pre-wrap';
const download=node('button','Download metrics');download.type='button';download.hidden=true;let metrics=null;
download.onclick=()=>{const url=URL.createObjectURL(new Blob([JSON.stringify(metrics,null,2)],{type:'application/json'}));const link=node('a','');link.href=url;link.download='metrics-'+job.id+'.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
input.onchange=async()=>{const file=input.files[0];if(!file)return;download.hidden=true;if(file.size>262144){output.textContent='Annotations must be smaller than 256 KB.';return;}input.disabled=true;output.textContent='Evaluating…';try{const response=await fetch('/api/jobs/'+job.id+'/evaluate',{method:'POST',headers:{'Content-Type':'application/json'},body:await file.text()});const result=await response.json();if(!response.ok)throw Error(result.error||'Evaluation failed');metrics=result;output.textContent=JSON.stringify(result,null,2);download.hidden=false;refresh();}catch(error){output.textContent=error.message;}finally{input.disabled=false;}};
details.append(help,label,output,download);card.append(details);
}
