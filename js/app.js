/*
 * 制图画布前端：地图相机 + 内联 SVG 渲染 + 交互与右侧验收面板。
 * 几何模型全部来自 js/core.js；本文件只负责状态、投影、绘制与 DOM 绑定。
 */
(function () {
  'use strict';

  const Core = window.CartoCore;
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const NODE_IDS = ['C0', 'C1', 'C3'];
  const NICE_GRID = [10, 20, 50, 100, 200, 250, 500, 1000];

  const LAYER_ROWS = [
    { rowId: 'row-M', feature: 'M', label: '青溪干流 M', meta: '1269 m · 干流', color: '#0f4c81', swatch: 'line' },
    { rowId: 'row-T1', feature: 'T1', label: '西沟河 T1', meta: '821 m · F1 渡口', color: '#1f6fb2', swatch: 'line' },
    { rowId: 'row-T2', feature: 'T2', label: '东岔短支 T2', meta: '132 m · F2 · C0', color: '#2a8fbd', swatch: 'line' },
    { rowId: 'row-T3', feature: 'T3', label: '东河 T3（行政边）', meta: '558 m · C3', color: '#1769aa', swatch: 'line' },
    { rowId: 'row-FCZ', feature: 'FCZ', label: '东谷防洪区 FCZ', meta: '环闭合 · 共享 T3', color: '#b45309', swatch: 'polygon' },
    { rowId: 'row-roads', layerKey: 'roads', label: '道路网（8 条）', meta: '寻路底图', color: '#6b5b47', swatch: 'line' },
    { rowId: 'row-ferries', layerKey: 'ferries', label: '渡口与渡线 F1/F2', meta: '2 处', color: '#7c3aed', swatch: 'dash' },
    { rowId: 'row-settlements', layerKey: 'settlements', label: '居民点 / 路口 / 码头', meta: '10 个点', color: '#8a5a2b', swatch: 'point' },
    { rowId: 'row-nodes', layerKey: 'nodes', label: '交汇节点 C0/C1/C3', meta: '拓扑锚点', color: '#d92d20', swatch: 'point' },
  ];

  const RIVER_WIDTH = { M: 4.8, T1: 3.8, T2: 3.2, T3: 3.8 };
  const NODE_LABEL_OFFSET = { C0: [0, 31], C1: [0, 31], C3: [0, 33] };
  const RIVER_LABEL = {
    M: { at: 0.30, dx: 12, dy: -8, anchor: 'start', text: '青溪干流 M', cls: 'river-label' },
    T1: { at: 0.42, dx: -10, dy: -12, anchor: 'end', text: '西沟河 T1', cls: 'river-label' },
    T2: { at: 0.55, dx: 10, dy: -10, anchor: 'start', text: '东岔短支 T2', cls: 'river-label' },
    T3: { at: 0.45, dx: 0, dy: -12, anchor: 'middle', text: '东河 T3 · 防洪行政边', cls: 'river-label admin-label' },
  };

  const PURPOSE_TEXT = {
    ferry: '本次用途为<b>渡口寻路</b>：T1 西沟河（F1 西沟渡口）与短支 T2 东岔短支（F2 东岔渡口）承担居民点渡河。右侧「渡口寻路」可计算最短路线与强制经 F1/F2 的方案；地图突出道路、码头与渡线。',
    flood: '本次用途为<b>防洪行政边界表达</b>：T3 东河的化简几何同时是东谷防洪区 FCZ 环界的共享边。验收页核对区界闭合、共享段与水系逐点一致，以及 C3 汇入口在最小弯折处保留。',
    all: '<b>综合表达</b>：同时呈现三条支流身份、C0/C1/C3 三处交汇、两处渡口寻路网络与 FCZ 防洪行政边，用于说明“改变用途而几何不动”的制图取舍。',
  };

  const state = {
    sample: null,
    recompute: null,
    graph: null,
    method: 'locked',
    eps: 80,
    strokeScale: 1,
    labels: true,
    grid: true,
    purpose: 'ferry',
    layers: {},
    sel: null, // {kind:'node'|'feature', id}
    linkedNodes: new Set(),
    overrides: {},
    editLocks: false,
    dragId: null,
    camera: { cx: 750, cy: 600, viewW: 1660 },
    model: null,
    route: null, // {odKey, mode, result}
  };
  for (const r of LAYER_ROWS) state.layers[r.rowId] = true;

  let mapRaf = 0;
  let toastTimer = null;

  // ---------------- 小工具 ----------------

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function fmt(n, d = 1) { return Number(n).toFixed(d); }

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
  }

  function modelOpts() {
    return { method: state.method, eps: state.eps, overrides: state.overrides };
  }

  function rebuildModel() {
    state.model = Core.generalize(state.sample, modelOpts());
  }

  // 节点 -> 绑定的要素 id（来自原始输入 binds / confluenceSpecs）
  const NODE_BOUND_FEATURES = { C0: ['T1', 'T2'], C1: ['M', 'T1'], C3: ['M', 'T3', 'FCZ'] };
  const FEATURE_LINKED_NODES = (() => {
    const m = {};
    for (const nid of NODE_IDS) for (const fid of NODE_BOUND_FEATURES[nid]) (m[fid] = m[fid] || []).push(nid);
    return m;
  })();

  // ---------------- 相机 ----------------

  function stageSize() {
    const stage = $('#stage');
    return { W: Math.max(320, stage.clientWidth), H: Math.max(240, stage.clientHeight) };
  }

  function view() {
    const { W, H } = stageSize();
    const s = W / state.camera.viewW;
    return { W, H, s };
  }

  function project(p, v) {
    v = v || view();
    const cam = state.camera;
    return [v.W / 2 + (p[0] - cam.cx) * v.s, v.H / 2 - (p[1] - cam.cy) * v.s];
  }

  function toMap(x, y, v) {
    v = v || view();
    const cam = state.camera;
    return [cam.cx + (x - v.W / 2) / v.s, cam.cy - (y - v.H / 2) / v.s];
  }

  function fitView() {
    const b = Core.sampleBBox(state.sample);
    const { W, H } = stageSize();
    const pad = 42;
    const s = Math.min((W - pad * 2) / (b.maxE - b.minE), (H - pad * 2) / (b.maxN - b.minN));
    state.camera = { cx: (b.minE + b.maxE) / 2, cy: (b.minN + b.maxN) / 2, viewW: W / s };
  }

  function zoomAt(x, y, factor) {
    const v = view();
    const before = toMap(x, y, v);
    const viewW = clamp(state.camera.viewW * factor, 90, 3200);
    const s2 = v.W / viewW;
    state.camera.viewW = viewW;
    state.camera.cx = before[0] - (x - v.W / 2) / s2;
    state.camera.cy = before[1] + (y - v.H / 2) / s2;
  }

  function eventPixel(e) {
    const rect = $('#map').getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  // ---------------- SVG 绘制 ----------------

  function pathD(coords, v) {
    let d = '';
    for (let i = 0; i < coords.length; i++) {
      const [x, y] = project(coords[i], v);
      d += (i === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + y.toFixed(1);
    }
    return d;
  }

  function polylineMidPoint(coords, frac) {
    const lens = [];
    let total = 0;
    for (let i = 0; i < coords.length - 1; i++) {
      const l = Core.dist(coords[i], coords[i + 1]);
      lens.push(l); total += l;
    }
    let target = total * frac;
    for (let i = 0; i < lens.length; i++) {
      if (target <= lens[i] || i === lens.length - 1) {
        const t = lens[i] === 0 ? 0 : target / lens[i];
        return {
          p: [coords[i][0] + (coords[i + 1][0] - coords[i][0]) * t,
              coords[i][1] + (coords[i + 1][1] - coords[i][1]) * t],
          a: coords[i], b: coords[i + 1],
        };
      }
      target -= lens[i];
    }
    return { p: coords[0], a: coords[0], b: coords[1] || coords[0] };
  }

  function flowArrow(coords, frac, v, scale) {
    const mid = polylineMidPoint(coords, frac);
    const [x, y] = project(mid.p, v);
    const [ax, ay] = project(mid.a, v);
    const [bx, by] = project(mid.b, v);
    let ang = Math.atan2(by - ay, bx - ax);
    if (!isFinite(ang)) ang = 0;
    const ux = Math.cos(ang), uy = Math.sin(ang);
    const px = -uy, py = ux;
    const L = 7.5 * scale, Wd = 5 * scale;
    const tip = [x + ux * L, y + uy * L];
    const base = [x - ux * L * 0.7, y - uy * L * 0.7];
    const p1 = [base[0] + px * Wd / 2, base[1] + py * Wd / 2];
    const p2 = [base[0] - px * Wd / 2, base[1] - py * Wd / 2];
    return `<polygon class="flow-arrow" points="${tip[0].toFixed(1)},${tip[1].toFixed(1)} ${p1[0].toFixed(1)},${p1[1].toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}"/>`;
  }

  function highlightFeatures() {
    const set = new Set();
    if (state.sel && state.sel.kind === 'node') NODE_BOUND_FEATURES[state.sel.id].forEach((f) => set.add(f));
    else if (state.sel && state.sel.kind === 'feature') set.add(state.sel.id);
    return set;
  }

  function geometryForHighlight(fid) {
    const m = state.model;
    const r = m.rivers.find((x) => x.id === fid);
    if (r) return r.coords;
    const d = (m.dropped || []).find((x) => x.id === fid);
    if (d) return d.coords;
    if (fid === 'FCZ') return m.zone.ring;
    const f = state.sample.features.find((x) => x.id === fid);
    if (f && f.geometry) {
      if (f.geometry.type === 'LineString') return f.geometry.coordinates;
      if (f.geometry.type === 'Polygon') return f.geometry.coordinates[0];
    }
    return null;
  }

  function renderMap() {
    if (!state.sample || !state.model) return;
    const svg = $('#map');
    const v = view();
    const { W, H, s } = v;
    svg.setAttribute('viewBox', `0 0 ${W.toFixed(0)} ${H.toFixed(0)}`);

    const ss = state.strokeScale;
    const m = state.model;
    const out = [];

    // ---- 坐标网 ----
    if (state.grid) {
      const E0 = state.camera.cx - W / 2 / s, E1 = state.camera.cx + W / 2 / s;
      const Nlow = state.camera.cy - H / 2 / s, Nhigh = state.camera.cy + H / 2 / s;
      const step = NICE_GRID.find((st) => st * s >= 74) || 1000;
      for (let E = Math.ceil(E0 / step) * step; E <= E1; E += step) {
        const x = project([E, state.camera.cy], v)[0];
        out.push(`<line class="map-grid-line" x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${H}"/>`);
        out.push(`<text class="map-grid-label" x="${(x + 3).toFixed(1)}" y="${H - 7}">E${E}</text>`);
      }
      for (let N = Math.ceil(Nlow / step) * step; N <= Nhigh; N += step) {
        const y = project([state.camera.cx, N], v)[1];
        out.push(`<line class="map-grid-line" x1="0" y1="${y.toFixed(1)}" x2="${W}" y2="${y.toFixed(1)}"/>`);
        out.push(`<text class="map-grid-label" x="5" y="${(y - 4).toFixed(1)}">N${N}</text>`);
      }
    }

    // ---- 防洪区面 + 行政脊 + 共享段覆盖 ----
    if (state.layers['row-FCZ']) {
      const ringD = pathD(m.zone.ring, v) + ' Z';
      out.push(`<path class="zone-fill" d="${ringD}"/>`);
      if (m.method === 'locked') {
        const nShared = m.rivers.find((r) => r.id === 'T3').coords.length;
        const spine = m.zone.ring.slice(Math.max(0, nShared - 1));
        out.push(`<path class="zone-boundary" d="${pathD(spine, v)}"/>`);
        const shared = m.zone.ring.slice(0, nShared);
        out.push(`<path class="shared-admin-overlay" d="${pathD(shared, v)}" fill="none" stroke="#b45309" stroke-width="${(2.1 * ss).toFixed(1)}" stroke-dasharray="8 5" stroke-linecap="round" opacity="0.85"/>`);
      } else {
        out.push(`<path class="zone-boundary" d="${ringD}"/>`);
      }
    }

    // ---- 道路 ----
    if (state.layers['row-roads']) {
      for (const f of state.sample.features.filter((x) => x.properties.layer === 'road')) {
        const d = pathD(f.geometry.coordinates, v);
        out.push(`<path class="road-casing" d="${d}" style="stroke-width:${(4.8 * ss).toFixed(1)}"/>`);
        out.push(`<path class="road-line" d="${d}" style="stroke-width:${(2.3 * ss).toFixed(1)}"/>`);
      }
    }

    // ---- 渡线 ----
    if (state.layers['row-ferries']) {
      for (const f of state.sample.features.filter((x) => x.properties.layer === 'ferry-crossing')) {
        out.push(`<path class="ferry-cross-line" d="${pathD(f.geometry.coordinates, v)}" style="stroke-width:${(2.2 * ss).toFixed(1)}"/>`);
      }
    }

    // ---- 被朴素基线剔除的短支流（虚影） ----
    for (const d of m.dropped || []) {
      if (state.layers[`row-${d.id}`] === false) continue;
      const dd = pathD(d.coords, v);
      const hl = highlightFeatures().has(d.id);
      if (hl) out.push(`<path class="sel-highlight" d="${dd}"/>`);
      out.push(`<path d="${dd}" fill="none" stroke="#c01c28" stroke-width="${(3 * ss).toFixed(1)}" stroke-dasharray="7 6" stroke-linecap="round" opacity="0.75"/>`);
      out.push(`<path class="hit-line" d="${dd}" data-feature="${d.id}"/>`);
      if (state.labels) {
        const mid = polylineMidPoint(d.coords, 0.5);
        const [lx, ly] = project(mid.p, v);
        out.push(`<text class="map-label" x="${lx.toFixed(1)}" y="${(ly - 9).toFixed(1)}" text-anchor="middle" fill="#c01c28">已剔除 ${esc(d.id)}</text>`);
      }
    }

    // ---- 河流 ----
    for (const r of m.rivers) {
      if (state.layers[`row-${r.id}`] === false) continue;
      const d = pathD(r.coords, v);
      const w = (RIVER_WIDTH[r.id] || 3.6) * ss;
      if (highlightFeatures().has(r.id)) out.push(`<path class="sel-highlight" d="${d}"/>`);
      out.push(`<path class="river-casing" d="${d}" style="stroke-width:${(w + 2.6).toFixed(1)}"/>`);
      out.push(`<path class="river-line r-${r.id}" d="${d}" style="stroke-width:${w.toFixed(1)}"/>`);
      out.push(`<path class="hit-line" d="${d}" data-feature="${r.id}"/>`);
      out.push(flowArrow(r.coords, r.id === 'M' ? 0.22 : 0.55, v, ss));
      if (state.labels && RIVER_LABEL[r.id]) {
        const cfg = RIVER_LABEL[r.id];
        const mid = polylineMidPoint(r.coords, cfg.at);
        const [lx, ly] = project(mid.p, v);
        out.push(`<text class="map-label ${cfg.cls}" x="${(lx + cfg.dx).toFixed(1)}" y="${(ly + cfg.dy).toFixed(1)}" text-anchor="${cfg.anchor}">${esc(cfg.text)}</text>`);
      }
    }

    // ---- 选中要素高亮（点要素/道路等兜底） ----
    for (const fid of highlightFeatures()) {
      if (m.rivers.some((r) => r.id === fid) || (m.dropped || []).some((d) => d.id === fid) || fid === 'FCZ') continue;
      const gc = geometryForHighlight(fid);
      if (gc && gc.length > 1) out.push(`<path class="sel-highlight" d="${pathD(gc, v)}${fid === 'FCZ' ? ' Z' : ''}"/>`);
    }

    // ---- 当前路线 ----
    if (state.route) {
      const rc = Core.routeCoordinates(state.graph, state.route.result);
      const rd = pathD(rc, v);
      out.push(`<path class="route-halo" d="${rd}"/>`);
      out.push(`<path class="route-line" d="${rd}"/>`);
      for (const e of state.route.result.edges) {
        if (e.kind === 'ferry' && e.coords) {
          out.push(`<path class="route-line ferry-seg" d="${pathD(e.coords, v)}" style="stroke-width:5"/>`);
        }
      }
    }

    // ---- 居民点 / 路口 / 码头 ----
    if (state.layers['row-settlements']) {
      for (const f of state.sample.features.filter((x) => x.properties.layer === 'settlement')) {
        const [x, y] = project(f.geometry.coordinates, v);
        out.push(`<g class="settlement-marker" data-feature="${f.id}">
          <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="11" fill="transparent"/>
          <circle class="sm-dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5.2"/>
        </g>`);
        if (state.labels) {
          out.push(`<text class="map-label settlement-label" x="${x.toFixed(1)}" y="${(y - 12).toFixed(1)}" text-anchor="middle">${esc(f.properties.name)}</text>`);
        }
      }
      for (const f of state.sample.features.filter((x) => x.properties.layer === 'road-node')) {
        const [x, y] = project(f.geometry.coordinates, v);
        const landing = f.properties.kind === 'landing';
        out.push(`<g class="${landing ? 'landing-marker' : 'junction-marker'}" data-feature="${f.id}">
          <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="9" fill="transparent"/>
          <circle class="${landing ? 'lm-dot' : 'jm-dot'}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${landing ? 3.8 : 3.2}"/>
        </g>`);
        if (state.labels && !landing && ['JN', 'J0', 'J1'].includes(f.id)) {
          out.push(`<text class="map-label small" x="${(x + 8).toFixed(1)}" y="${(y - 6).toFixed(1)}">${esc(f.properties.name)}</text>`);
        }
      }
    }

    // ---- 渡口标记 ----
    if (state.layers['row-ferries']) {
      for (const f of m.ferries) {
        const [x, y] = project(f.pos, v);
        const selected = state.sel && state.sel.kind === 'feature' && state.sel.id === f.id;
        const cls = `ferry-marker${selected ? ' selected' : ''}${f.retained ? '' : ' retained-bad'}`;
        const r = 8.5;
        out.push(`<g class="${cls}" data-feature="${f.id}">
          <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="15" fill="transparent"/>
          <polygon class="fm-diamond" points="${x},${(y - r).toFixed(1)} ${(x + r).toFixed(1)},${y} ${x},${(y + r).toFixed(1)} ${(x - r).toFixed(1)},${y}"/>
          <text class="fm-text" x="${x.toFixed(1)}" y="${(y + 0.5).toFixed(1)}" font-size="10">${esc(f.id)}</text>
        </g>`);
        if (state.labels) {
          out.push(`<text class="map-label small ferry-label" x="${x.toFixed(1)}" y="${(y + 22).toFixed(1)}" text-anchor="middle" fill="#7c3aed">${esc(f.name)}${f.retained ? '' : '（未保留）'}</text>`);
        }
      }
    }

    // ---- 拖动参考线 ----
    if (state.dragId) {
      const st = m.nodeStates[state.dragId];
      const [x, y] = project(st.pos, v);
      out.push(`<line class="drag-guide" x1="0" y1="${y.toFixed(1)}" x2="${W}" y2="${y.toFixed(1)}"/>`);
      out.push(`<line class="drag-guide" x1="${x.toFixed(1)}" y1="0" x2="${x.toFixed(1)}" y2="${H}"/>`);
    }

    // ---- 交汇节点标记（最上层） ----
    if (state.layers['row-nodes']) {
      for (const id of NODE_IDS) {
        const st = m.nodeStates[id];
        if (!st) continue;
        const [x, y] = project(st.pos, v);
        const isSel = state.sel && state.sel.kind === 'node' && state.sel.id === id;
        const isLinked = state.sel && state.sel.kind === 'feature' && (FEATURE_LINKED_NODES[state.sel.id] || []).includes(id);
        const cls = [
          'node-marker',
          isSel || isLinked ? 'selected' : '',
          st.connected ? '' : 'broken',
          state.editLocks ? 'draggable' : '',
          state.dragId === id ? 'dragging' : '',
        ].join(' ');
        out.push(`<g class="${cls}" data-node="${id}" transform="translate(${x.toFixed(1)},${y.toFixed(1)})">
          <circle r="19" fill="transparent"/>
          <circle class="nm-halo" r="14"/>
          <circle class="nm-ring" r="9.5"/>
          <circle class="nm-core" r="3.8"/>
          <circle class="nm-badge" cx="13" cy="-13" r="10.5"/>
          <text class="nm-badge-text" x="13" y="-12.5" font-size="11">${id}</text>
          <circle class="nm-handle" cx="0" cy="-23" r="5.5"/>
        </g>`);
        if (state.labels) {
          const [ox, oy] = NODE_LABEL_OFFSET[id];
          out.push(`<text class="map-label node-label" x="${(x + ox).toFixed(1)}" y="${(y + oy).toFixed(1)}" text-anchor="middle">${id} · ${esc(st.name)}${st.connected ? '' : '（脱接）'}</text>`);
        }
      }
    }

    // ---- 停靠图册叠加层：js/atlas-ui.js 注册（成品从制图画布取回） ----
    if (window.AtlasCanvasHook && typeof window.AtlasCanvasHook.collect === 'function') {
      try {
        out.push(...window.AtlasCanvasHook.collect({ project, view: v, state, Core }));
      } catch (err) {
        console.warn('AtlasCanvasHook collect failed:', err);
      }
    }

    // ---- 比例尺 ----
    {
      const target = 120;
      const cand = [50, 100, 200, 250, 500, 1000];
      const glen = cand.reduce((best, g) => (Math.abs(g * s - target) < Math.abs(best * s - target) ? g : best), 200);
      const lenPx = glen * s;
      const bx = W - 178, by = H - 22;
      out.push(`<g class="scale-bar">
        <rect x="${(bx - 12).toFixed(1)}" y="${(by - 26).toFixed(1)}" width="${(lenPx + 30).toFixed(1)}" height="34" rx="6" fill="rgba(255,255,255,0.82)" stroke="#dce2e8"/>
        <line x1="${bx}" y1="${by}" x2="${(bx + lenPx).toFixed(1)}" y2="${by}" stroke="#334155" stroke-width="3"/>
        <line x1="${bx}" y1="${by - 6}" x2="${bx}" y2="${by + 4}" stroke="#334155" stroke-width="2"/>
        <line x1="${(bx + lenPx).toFixed(1)}" y1="${by - 6}" x2="${(bx + lenPx).toFixed(1)}" y2="${by + 4}" stroke="#334155" stroke-width="2"/>
        <text x="${(bx + lenPx / 2).toFixed(1)}" y="${(by - 9).toFixed(1)}" text-anchor="middle" font-size="11" fill="#334155" style="font-family:var(--mono)">${glen} m</text>
      </g>`);
    }

    svg.innerHTML = out.join('');
    updateStatusBar(v);
    renderBadges();
  }

  function scheduleMap() {
    if (mapRaf) return;
    mapRaf = requestAnimationFrame(() => {
      mapRaf = 0;
      renderMap();
    });
  }

  function updateStatusBar(v) {
    v = v || view();
    const denom = 3779.5 / v.s; // 96dpi 下 1 CSS px 对应的比例尺分母
    $('#st-scale').textContent = `比例尺 ≈ 1:${Math.round(denom).toLocaleString()} · 1px ≈ ${(1 / v.s).toFixed(2)} m`;
    const vh = state.camera.viewW * v.H / v.W;
    $('#st-view').textContent = `视窗 ${state.camera.viewW.toFixed(0)}×${vh.toFixed(0)} m · 中心 (${state.camera.cx.toFixed(0)}, ${state.camera.cy.toFixed(0)})`;
    const pass = state.model.checks.filter((c) => c.status === 'pass').length;
    $('#st-model').textContent = `${state.model.method === 'locked' ? '拓扑锁点' : '误差最小化'} · ε=${state.eps}m · 验收 ${pass}/8` +
      (Object.keys(state.overrides).length ? ` · 拖动点 ${Object.keys(state.overrides).length}` : '');
  }

  function updateCoordReadout(x, y) {
    const p = toMap(x, y);
    const sample = state.sample;
    const full = Core.fullCoord(sample, p);
    $('#st-coord').textContent = `E ${fmt(p[0])} / N ${fmt(p[1])} ｜ 全坐标 ${Math.round(full[0])}, ${Math.round(full[1])}`;
  }

  // ---------------- 徽标 ----------------

  function renderBadges() {
    const m = state.model;
    const box = $('#stage-badges');
    const fail = m.checks.filter((c) => c.status === 'fail').length;
    const warn = m.checks.filter((c) => c.status === 'warn').length;
    const pass = m.checks.length - fail - warn;
    const cls = fail ? 'badge-fail' : warn ? 'badge-warn' : 'badge-ok';
    const dotColor = fail ? 'var(--fail)' : warn ? 'var(--warn)' : 'var(--ok)';
    const orderTxt = m.order.accepted ? '有向次序 C0→C1→C3 成立' : '有向汇流次序断裂';
    const orderCls = m.order.accepted ? 'badge-ok' : 'badge-fail';
    const ov = Object.keys(state.overrides).length;
    box.innerHTML = `
      <span class="badge"><span class="dot" style="background:var(--brand-2)"></span>${m.method === 'locked' ? '拓扑锁点 DP' : '纯 DP + 吸附基线'} · ε=${m.eps} m</span>
      <span class="badge ${cls}"><span class="dot" style="background:${dotColor}"></span>验收 ${pass} 通过${warn ? ` · ${warn} 警告` : ''}${fail ? ` · ${fail} 失败` : ''}</span>
      <span class="badge ${orderCls}"><span class="dot" style="background:${m.order.accepted ? 'var(--ok)' : 'var(--fail)'}"></span>${orderTxt}</span>
      ${ov ? `<span class="badge badge-warn"><span class="dot" style="background:var(--warn)"></span>保留点已拖动 ×${ov}（坐标与原始绑定同步）</span>` : ''}
      ${state.editLocks ? `<span class="badge" style="border-color:#9cc6e2;color:var(--brand)"><span class="dot" style="background:var(--brand)"></span>拖动模式：按住 C0/C1/C3 红标移动</span>` : ''}
    `;
  }

  // ---------------- 左栏图层列表 ----------------

  function buildLayerList() {
    const list = $('#layer-list');
    list.innerHTML = LAYER_ROWS.map((r) => `
      <div class="layer-row" data-row="${r.rowId}"${r.feature ? ` data-feature-row="${r.feature}"` : ''}>
        ${r.swatch === 'polygon'
          ? `<span class="swatch polygon" style="color:${r.color};background:${r.color}22"></span>`
          : r.swatch === 'point'
            ? `<span class="swatch point" style="color:${r.color};background:${r.color}"></span>`
            : r.swatch === 'dash'
              ? `<span class="swatch dash" style="color:${r.color}"></span>`
              : `<span class="swatch" style="background:${r.color}"></span>`}
        <span class="lr-name">${esc(r.label)}</span>
        <span class="lr-meta">${esc(r.meta)}</span>
        <input type="checkbox" checked data-layer-check="${r.rowId}" aria-label="显示/隐藏 ${esc(r.label)}" />
      </div>`).join('');

    list.addEventListener('change', (e) => {
      const cb = e.target.closest('[data-layer-check]');
      if (!cb) return;
      state.layers[cb.dataset.layerCheck] = cb.checked;
      syncLayerRows();
      renderMap();
    });
    list.addEventListener('click', (e) => {
      if (e.target.closest('input')) return;
      const row = e.target.closest('.layer-row');
      if (!row) return;
      const fid = row.dataset.featureRow;
      if (fid) selectFeature(fid);
    });
  }

  function syncLayerRows() {
    for (const r of LAYER_ROWS) {
      const row = $(`.layer-row[data-row="${r.rowId}"]`);
      if (!row) continue;
      const cb = row.querySelector('input');
      cb.checked = state.layers[r.rowId] !== false;
      row.classList.toggle('is-off', !cb.checked);
      row.classList.toggle('selected', !!(state.sel && state.sel.kind === 'feature' && state.sel.id === r.feature));
      const related = state.sel && state.sel.kind === 'node' && NODE_BOUND_FEATURES[state.sel.id].includes(r.feature);
      row.classList.toggle('related', !!related);
    }
  }

  // ---------------- 右栏节点卡 ----------------

  function renderNodeList() {
    const box = $('#node-list');
    box.innerHTML = NODE_IDS.map((id) => {
      const st = state.model.nodeStates[id];
      const boundFeature = state.sample.features.find((f) => f.id === id);
      const boundInput = (boundFeature && boundFeature.properties.boundInput) || `valley_three_tributaries.geojson#${id}`;
      const pos = st.pos;
      const full = Core.fullCoord(state.sample, pos);
      const ov = state.overrides[id];
      const selected = state.sel && state.sel.kind === 'node' && state.sel.id === id;
      const linked = state.sel && state.sel.kind === 'feature' && (FEATURE_LINKED_NODES[state.sel.id] || []).includes(id);
      const statusCls = st.connected ? 'ok' : 'bad';
      const statusTxt = st.connected ? '网络相接' : '脱接';
      let offsetRow = '';
      if (ov) {
        const dx = ov[0] - st.rawPos[0];
        const dy = ov[1] - st.rawPos[1];
        offsetRow = `<span class="k">拖动偏移</span><span style="color:var(--warn)">ΔE ${dx >= 0 ? '+' : ''}${fmt(dx)} · ΔN ${dy >= 0 ? '+' : ''}${fmt(dy)} m</span>`;
      }
      return `
      <div class="node-card-item ${selected ? 'selected' : ''} ${linked ? 'linked' : ''} ${st.connected ? '' : 'naive-broken'} ${ov ? 'draggable' : ''}" data-card-node="${id}">
        <div class="nci-head">
          <span class="nci-id">${id}</span>
          <span class="nci-name">${esc(st.name)}</span>
          <span class="nci-status ${statusCls}">${statusTxt}</span>
        </div>
        <div class="nci-body">
          <span class="k">局部 E/N</span><span data-coord-for="${id}">${fmt(pos[0])}, ${fmt(pos[1])}</span>
          <span class="k">全坐标</span><span>${Math.round(full[0])}, ${Math.round(full[1])}</span>
          <span class="k">原始绑定</span><span style="font-family:var(--font);font-size:10.5px">${esc(boundInput)}</span>
          <span class="k">入射 reach</span><span style="font-family:var(--font);font-size:11px">${esc((st.incidentEdges || []).join('、') || '—')}</span>
          ${offsetRow}
        </div>
        <div class="nci-actions">
          <button type="button" data-node-locate="${id}">定位到图上</button>
          <button type="button" data-node-source="${id}">回查原始输入</button>
          ${ov ? `<button type="button" data-node-reset="${id}">复位此点</button>` : ''}
        </div>
        <span class="nci-drag-tag">已拖动保留点</span>
      </div>`;
    }).join('');
  }

  function updateNodeCardLive(id) {
    const st = state.model.nodeStates[id];
    const coord = $(`[data-coord-for="${id}"]`);
    if (coord && st) coord.textContent = `${fmt(st.pos[0])}, ${fmt(st.pos[1])}`;
  }

  // ---------------- 选择（双向） ----------------

  function selectNode(id, opts) {
    state.sel = { kind: 'node', id };
    renderNodeList();
    syncLayerRows();
    renderMap();
    if (opts && opts.locate) locateNode(id);
  }

  function selectFeature(id) {
    state.sel = { kind: 'feature', id };
    renderNodeList();
    syncLayerRows();
    renderMap();
    const linked = FEATURE_LINKED_NODES[id];
    if (linked && linked.length === 1) {
      toast(`图层 ${id} 关联交汇节点 ${linked[0]}（右侧节点卡已高亮）`);
    } else if (linked && linked.length > 1) {
      toast(`图层 ${id} 关联交汇节点 ${linked.join('、')}（右侧节点卡已高亮）`);
    }
  }

  function clearSelection() {
    state.sel = null;
    renderNodeList();
    syncLayerRows();
    renderMap();
  }

  function locateNode(id) {
    const st = state.model.nodeStates[id];
    state.camera.cx = st.pos[0];
    state.camera.cy = st.pos[1];
    if (state.camera.viewW > 760) state.camera.viewW = 760;
    renderMap();
    toast(`已定位到 ${id} ${st.name}（E ${fmt(st.pos[0])}, N ${fmt(st.pos[1])}）`);
  }

  // ---------------- 验收 tab ----------------

  function renderAcceptTab() {
    const m = state.model;
    const box = $('#tab-accept');
    const pass = m.checks.filter((c) => c.status === 'pass').length;
    const fail = m.checks.filter((c) => c.status === 'fail').length;
    const warn = m.checks.filter((c) => c.status === 'warn').length;
    const sumCls = fail ? 'fail' : warn ? 'warn' : 'pass';
    const sumTxt = fail
      ? `${pass}/8 项通过 · ${fail} 项失败${warn ? ` · ${warn} 警告` : ''}`
      : warn ? `${pass}/8 项通过 · ${warn} 项警告` : '8/8 项验收全部通过';

    const chips = m.order.expected.map((id, i) => {
      const pair = m.order.pairOk[i];
      const broken = m.order.accepted ? false : !pair || !pair.ok;
      let html = `<span class="order-chip ${broken ? 'broken' : ''}">${id}</span>`;
      if (i < m.order.expected.length - 1) {
        const ok = m.order.pairOk[i] && m.order.pairOk[i].ok;
        html += `<span class="order-arrow ${ok ? '' : 'bad'}">${ok ? '→' : '⇏'}</span>`;
      }
      return html;
    }).join('');

    box.innerHTML = `
      <div class="accept-summary ${sumCls}">
        <span class="as-count">${pass}/8</span>
        <span>${esc(sumTxt)}<br><small>${m.method === 'locked' ? '拓扑锁点 DP（锚点切分区间各自化简）' : '纯 Douglas–Peucker + 短段剔除 + 顶点吸附'}</small> · ε=${m.eps} m</span>
      </div>
      <div class="check-list">
        ${m.checks.map((c) => `
          <div class="check-item ${c.status}">
            <div class="ci-top">
              <span class="ci-icon">${c.status === 'pass' ? '✓' : c.status === 'fail' ? '!' : '~'}</span>
              <span class="ci-label">${esc(c.label)}<span class="ci-id">${esc(c.id)}</span></span>
            </div>
            <div class="ci-evidence">${esc(c.evidence)}</div>
          </div>`).join('')}
      </div>
      <div class="order-strip">
        <div class="os-title">有向汇流关系验收（沿水流方向）</div>
        <div class="order-flow">${chips}</div>
      </div>
      ${(m.dropped || []).length ? `<div class="drop-list">${m.dropped.map((d) => `
        <div class="drop-item"><b>${esc(d.id)}</b> ${esc(d.name)}：${esc(d.reason)}</div>`).join('')}</div>` : ''}
      <div class="method-compare-note">
        当前为<b>${state.method === 'locked' ? '拓扑锁点' : '误差最小化'}</b>结果。可在左栏切换方法或拖动 ε 对照：
        同一容差下，锁点法强制保留 C0/C1/C3、F1/F2 与共享段端点；纯 DP 会删除低弯折/短支顶点并靠容差吸附重建汇口。
        <div style="margin-top:8px"><button type="button" class="btn" id="accept-switch-method">切换到${state.method === 'locked' ? '误差最小化' : '拓扑锁点'}对照 →</button></div>
      </div>`;

    const sw = $('#accept-switch-method', box);
    if (sw) sw.addEventListener('click', () => setMethod(state.method === 'locked' ? 'naive' : 'locked'));
  }

  // ---------------- 独立复算 tab ----------------

  function renderRecomputeTab() {
    const box = $('#tab-recompute');
    const r = state.recompute;
    if (!r) {
      box.innerHTML = `<p class="guide-block">独立复算产物 <code>data/confluence_recompute.json</code> 未加载（可运行 <code>python3 tools/recompute_confluences.py</code> 重新生成）。</p>`;
      return;
    }
    const a = r.acceptance;
    box.innerHTML = `
      <div class="recompute-head">
        <span class="rc-pill">${esc(r.tool)}</span>
        <span class="rc-pill">${esc(r.implementation)}</span>
        <span class="rc-pill">精度 ±${r.accuracyM} m</span>
        <span class="rc-pill ok">allPass=${a.allPass}</span>
      </div>
      <div class="rc-audit ${a.allPass ? '' : 'bad'}">
        Python 标准库独立复算（与 js/core.js 零代码共享）：绑定坐标复算偏差均为 0.0 m；
        复算对 GNSS 实测偏差 1.53–2.26 m ≤ ${r.accuracyM} m；有向次序 ${r.directedOrder.topologicalConfluenceOrder.join('→')} 成立；
        道路-河流零意外交叉、两处渡线仅交所属河段、区界闭合且与 T3 反向逐点共享。
      </div>
      ${r.nodes.map((n) => `
        <div class="rc-node">
          <h5><span class="nci-id" style="width:28px;height:20px;font-size:11px">${n.id}</span>${esc(n.name)}
            <span class="rc-flag ${n.withinAccuracy ? 'ok' : 'bad'}">${n.withinAccuracy ? '偏差达标' : '超差'}</span>
          </h5>
          <table class="rc-table">
            <tr><td>原始绑定局部坐标</td><td>(${n.boundInput[0]}, ${n.boundInput[1]})</td></tr>
            <tr><td>独立复算坐标</td><td>(${n.recomputed[0].toFixed(1)}, ${n.recomputed[1].toFixed(1)})</td></tr>
            <tr><td>全坐标（含原点）</td><td>(${n.fullRecomputed[0].toFixed(0)}, ${n.fullRecomputed[1].toFixed(0)})</td></tr>
            <tr><td>实测坐标 E/N</td><td>(${n.measured.E}, ${n.measured.N})</td></tr>
            <tr><td>复算↔实测偏差</td><td>${n.deltaRecomputeVsMeasuredM.toFixed(2)} m</td></tr>
            <tr><td>复算方法</td><td style="font-family:var(--font);font-size:10.5px;text-align:right">${esc(n.derive.method)}</td></tr>
            ${n.metrics.isNearCollinear ? `<tr><td>近共线夹角 / 偏离直线</td><td>${n.metrics.nearCollinearAngleDeg}° / ${n.metrics.nearCollinearDeviationFromStraightDeg}°</td></tr>` : ''}
            ${n.metrics.isMinimumBend != null ? `<tr><td>干流弯折角 / 排名</td><td>${Number(n.metrics.bendDeg).toFixed(2)}° / 第 ${n.metrics.bendRankAmongInteriorVertices}（共 ${n.metrics.bendVertexCount} 个内部顶点）${n.metrics.isMinimumBend ? ' · 最小' : ''}</td></tr>` : ''}
          </table>
        </div>`).join('')}
      <div class="rc-foot">实测素材见 <code>data/measured_confluences.json</code>；复算脚本可重复运行并以退出码反映验收结果。</div>`;
  }

  // ---------------- 寻路 tab + 路线卡 ----------------

  function renderRouteTab() {
    const box = $('#tab-route');
    const ods = state.sample.metadata.odPairs;
    box.innerHTML = `
      <div class="route-form">
        <div class="rf-row">
          <label for="route-od">OD</label>
          <select id="route-od">
            ${ods.map((o) => `<option value="${o.from}-${o.to}">${esc(o.label)}（${o.from}→${o.to}）</option>`).join('')}
          </select>
        </div>
        <div class="route-btns">
          <button type="button" data-route-mode="shortest">最短路线</button>
          <button type="button" data-route-mode="F1">强制经 F1 西沟渡口</button>
          <button type="button" data-route-mode="F2">强制经 F2 东岔渡口</button>
        </div>
      </div>
      <div id="route-result"><div class="route-empty">选择 OD 与方案后，路线会叠加到画布并显示在此处与左下角卡片。</div></div>
      <p class="hint">寻路图由 8 条道路 + F1/F2 两条渡边（码头节点 L_F1A/B、L_F2A/B）构成；Dijkstra 可屏蔽渡口边，强制经渡方案自动尝试两种上岸方向取较短者。</p>`;

    box.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-route-mode]');
      if (!btn) return;
      const od = $('#route-od').value;
      computeRoute(od, btn.dataset.routeMode);
      $$('.route-btns button', box).forEach((b) => b.classList.toggle('active', b === btn));
    });
  }

  function nodeName(id) {
    const n = state.graph.nodes.get(id);
    return n ? n.name : id;
  }

  function computeRoute(odKey, mode) {
    const [from, to] = odKey.split('-');
    let result = null;
    if (mode === 'shortest') result = Core.dijkstra(state.graph, from, to);
    else result = Core.routeViaFerry(state.graph, from, to, mode);
    if (!result) {
      toast('该 OD 在此方案下没有可达路线');
      return;
    }
    state.route = { odKey, mode, result };
    renderRouteResult();
    renderRouteCard();
    renderMap();
    const ferryTxt = result.ferryIds && result.ferryIds.length ? `，经渡口 ${result.ferryIds.join('、')}` : '（不经过渡口）';
    toast(`路线 ${nodeName(from)} → ${nodeName(to)}：${result.length.toFixed(0)} m${ferryTxt}`);
  }

  function routeModeTitle(rt) {
    if (rt.mode === 'shortest') return '最短路线（Dijkstra）';
    return `强制经 ${rt.mode}（${rt.mode === 'F1' ? '西沟渡口' : '东岔渡口'}）`;
  }

  function routeSequenceText(result) {
    return result.nodes.map((id) => nodeName(id)).join(' → ');
  }

  function renderRouteResult() {
    const box = $('#route-result');
    const rt = state.route;
    if (!rt) { box.innerHTML = '<div class="route-empty">选择 OD 与方案后，路线会叠加到画布。</div>'; return; }
    const r = rt.result;
    box.innerHTML = `
      <div class="route-result">
        <h5>${esc(routeModeTitle(rt))} · ${esc(nodeName(r.from))} → ${esc(nodeName(r.to))}</h5>
        <div class="rr-line"><span>总长度</span><span>${r.length.toFixed(1)} m（${(r.length / 1000).toFixed(2)} km）</span></div>
        <div class="rr-line"><span>使用渡口</span><span>${(r.ferryIds || []).join('、') || '无'}</span></div>
        <div class="rr-line"><span>道路/渡边数</span><span>${r.edges.length} 条</span></div>
        <div class="rr-nodes">${esc(routeSequenceText(r))}</div>
      </div>`;
  }

  function renderRouteCard() {
    const card = $('#route-card');
    const rt = state.route;
    if (!rt) { card.className = 'route-card closed'; card.innerHTML = ''; return; }
    const r = rt.result;
    card.className = 'route-card';
    card.innerHTML = `
      <h4>${esc(routeModeTitle(rt))}
        <button type="button" class="rc-close" data-route-close aria-label="关闭路线">×</button>
      </h4>
      <div class="route-meta">
        <span>${esc(nodeName(r.from))} → ${esc(nodeName(r.to))}</span>
        <span><b>${r.length.toFixed(0)}</b> m</span>
        <span>渡口：${(r.ferryIds || []).join('、') || '无'}</span>
      </div>
      <div class="route-path">${esc(routeSequenceText(r))}</div>
      <div class="route-legend">橙色实线为道路段，橙色虚线为渡线段；路线基于原始道路-渡口图，不随河段化简改变。</div>`;
  }

  // ---------------- 指南 tab ----------------

  function renderGuideTab() {
    $('#tab-guide').innerHTML = `
      <div class="guide-block">
        <h4>① 启动画布并打开样例</h4>
        <p>在项目根目录执行（需要 Python 3，无需安装依赖、无需构建）：</p>
        <p><code>./start.sh</code><br>或 <code>python3 -m http.server 8000</code></p>
        <p>浏览器打开 <code>http://localhost:8000/index.html</code>，页面会自动加载
        <code>data/valley_three_tributaries.geojson</code>（三条支流山谷图 v1.1.0）与独立复算结果。
        必须经 HTTP 访问，直接双击文件会被浏览器的 fetch 策略拦截。</p>
        <h4>② 认识三个交汇节点（操作图已标注位置）</h4>
        <ul>
          <li><b>C0 东岔汇口</b>：局部 (520, 900)，短支 T2 的独立汇水口，与 T1 上段近共线 177.4°。</li>
          <li><b>C1 西沟入青口</b>：局部 (760, 780)，T1 汇入青溪干流，有向次序锚点。</li>
          <li><b>C3 东河入青口</b>：局部 (900, 470)，T3 汇入口兼防洪区环闭合端点，位于干流最小弯折处（0.54°，23 个内部顶点第 1）。</li>
        </ul>
        <p>点击顶栏 <b>「操作图」</b> 可打开由原始素材生成的标注图 <code>docs/operation-guide.svg</code>。</p>
        <h4>③ 画布操作</h4>
        <ul>
          <li><span class="guide-kbd">滚轮</span> 以光标为锚缩放流域；<span class="guide-kbd">拖拽空白</span> 平移；<span class="guide-kbd">双击</span> 放大；右上 ＋/－/⤢ 按钮缩放与复位。</li>
          <li>点击地图红色节点标记、右侧节点卡或左栏图层行，三者<b>双向选择</b>并互相高亮。</li>
          <li>点 <b>「拖动保留点」</b> 后按住 C0/C1/C3 拖动：节点坐标同步到河线顶点与区界环，右侧卡片实时显示坐标与偏移，可单卡或一键复位。</li>
          <li>左栏切换 <b>拓扑锁点 / 误差最小化</b>、拖动 ε 或选比例尺预设，右栏「简化验收」即时给出 8 项核对与有向次序。</li>
          <li>顶栏切换 <b>渡口寻路 / 防洪行政 / 综合表达</b>：只改专题强调，几何与化简状态不动。</li>
          <li>「渡口寻路」页选择 OD 与方案，路线叠加画布；「独立复算」页对照 Python 重算与实测值；「原始输入」可回查完整 GeoJSON。</li>
        </ul>
        <h4>④ 复跑验收</h4>
        <p><code>node tests/run_checks.js</code>（核心断言）<br><code>python3 tools/recompute_confluences.py</code>（独立复算与几何审计，allPass 退出码 0）<br><code>python3 tools/make_operation_diagram.py</code>（再生成操作图）</p>
        <button type="button" class="guide-diagram-btn" id="guide-open-diagram">打开交汇节点位置操作图</button>
      </div>`;
  }

  // ---------------- 模态 ----------------

  function openModal(id) {
    const m = $(id);
    m.classList.remove('hidden');
    m.setAttribute('aria-hidden', 'false');
  }
  function closeModals() {
    $$('.modal').forEach((m) => { m.classList.add('hidden'); m.setAttribute('aria-hidden', 'true'); });
  }

  function bindModals() {
    $$('[data-close-modal]').forEach((el) => el.addEventListener('click', closeModals));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModals(); });
    $('#btn-diagram').addEventListener('click', () => {
      const img = $('#diagram-img');
      if (!img.dataset.loaded) { img.src = 'docs/operation-guide.svg'; img.dataset.loaded = '1'; }
      openModal('#diagram-modal');
    });
    $('#btn-source').addEventListener('click', () => {
      $('#source-title').textContent = `原始输入素材 · ${state.sample.metadata.sampleId}（v${state.sample.metadata.version}）`;
      $('#source-pre').textContent = JSON.stringify(state.sample, null, 2);
      openModal('#source-modal');
    });
    $('#tab-guide').addEventListener('click', (e) => {
      if (e.target.closest('#guide-open-diagram')) $('#btn-diagram').click();
    });
    $('#route-card').addEventListener('click', (e) => {
      if (e.target.closest('[data-route-close]')) {
        state.route = null;
        renderRouteCard();
        renderRouteResult();
        renderMap();
        $$('.route-btns button', $('#tab-route')).forEach((b) => b.classList.remove('active'));
      }
    });
  }

  // ---------------- 控件绑定 ----------------

  function setMethod(method) {
    state.method = method;
    $$('[data-method]').forEach((b) => b.classList.toggle('active', b.dataset.method === method));
    rebuildModel();
    renderAll();
    toast(method === 'locked'
      ? '已切换拓扑锁点法：C0/C1/C3、F1/F2 与共享段端点为强制锚点'
      : '已切换误差最小化基线：纯 DP + 短段剔除 + 顶点吸附，可观察拓扑丢失');
  }

  function setEps(eps) {
    state.eps = eps;
    $('#eps-slider').value = eps;
    $('#eps-val').textContent = eps;
    setRangeFill($('#eps-slider'));
    $$('#eps-presets [data-eps]').forEach((b) => b.classList.toggle('active', Number(b.dataset.eps) === eps));
    rebuildModel();
    renderAll();
  }

  function setRangeFill(input) {
    const p = ((input.value - input.min) / (input.max - input.min)) * 100;
    input.style.setProperty('--fill', p + '%');
  }

  function bindControls() {
    $$('[data-purpose]').forEach((b) => b.addEventListener('click', () => {
      state.purpose = b.dataset.purpose;
      $$('[data-purpose]').forEach((x) => x.classList.toggle('active', x === b));
      $('#stage').dataset.purpose = state.purpose;
      $('#purpose-desc').innerHTML = PURPOSE_TEXT[state.purpose];
    }));

    $$('[data-method]').forEach((b) => b.addEventListener('click', () => setMethod(b.dataset.method)));

    const epsSlider = $('#eps-slider');
    epsSlider.addEventListener('input', () => {
      state.eps = Number(epsSlider.value);
      $('#eps-val').textContent = state.eps;
      setRangeFill(epsSlider);
      $$('#eps-presets [data-eps]').forEach((b) => b.classList.toggle('active', Number(b.dataset.eps) === state.eps));
      rebuildModel();
      renderAll();
    });
    $$('#eps-presets [data-eps]').forEach((b) => b.addEventListener('click', () => setEps(Number(b.dataset.eps))));

    const ss = $('#stroke-scale');
    ss.addEventListener('input', () => {
      state.strokeScale = Number(ss.value);
      $('#stroke-scale-val').textContent = `${state.strokeScale.toFixed(1)}×`;
      setRangeFill(ss);
      renderMap();
    });
    setRangeFill(ss);
    setRangeFill(epsSlider);

    $('#toggle-labels').addEventListener('change', (e) => { state.labels = e.target.checked; renderMap(); });
    $('#toggle-grid').addEventListener('change', (e) => { state.grid = e.target.checked; renderMap(); });

    $('#btn-edit-locks').addEventListener('click', () => {
      state.editLocks = !state.editLocks;
      const btn = $('#btn-edit-locks');
      btn.setAttribute('aria-pressed', String(state.editLocks));
      btn.classList.toggle('active', state.editLocks);
      renderMap();
      toast(state.editLocks ? '拖动模式已开启：按住地图上 C0/C1/C3 红色标记拖动' : '拖动模式已关闭');
    });

    $('#btn-reset-overrides').addEventListener('click', () => {
      if (!Object.keys(state.overrides).length) { toast('当前没有已拖动的保留点'); return; }
      state.overrides = {};
      rebuildModel();
      renderAll();
      toast('三个交汇节点已复位到原始输入坐标');
    });

    $('#zoom-in').addEventListener('click', () => { const { W, H } = stageSize(); zoomAt(W / 2, H / 2, 0.72); renderMap(); });
    $('#zoom-out').addEventListener('click', () => { const { W, H } = stageSize(); zoomAt(W / 2, H / 2, 1.39); renderMap(); });
    $('#zoom-reset').addEventListener('click', () => { fitView(); renderMap(); toast('视窗已复位到整条山谷流域'); });

    $$('.tab-btn').forEach((b) => b.addEventListener('click', () => {
      const tab = b.dataset.tab;
      $$('.tab-btn').forEach((x) => x.classList.toggle('active', x === b));
      $$('.tab-body').forEach((body) => body.classList.toggle('hidden', body.id !== `tab-${tab}`));
    }));

    // 右栏节点卡委托
    $('#node-list').addEventListener('click', (e) => {
      const loc = e.target.closest('[data-node-locate]');
      const src = e.target.closest('[data-node-source]');
      const rst = e.target.closest('[data-node-reset]');
      const card = e.target.closest('[data-card-node]');
      if (loc) { selectNode(loc.dataset.nodeLocate, { locate: true }); return; }
      if (src) {
        $('#btn-source').click();
        return;
      }
      if (rst) {
        delete state.overrides[rst.dataset.nodeReset];
        rebuildModel(); renderAll();
        toast(`${rst.dataset.nodeReset} 已复位到原始坐标`);
        return;
      }
      if (card) selectNode(card.dataset.cardNode);
    });
  }

  // ---------------- 地图指针交互 ----------------

  function bindMapPointer() {
    const svg = $('#map');
    let drag = null;

    svg.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const { x, y } = eventPixel(e);
      const nodeEl = e.target.closest ? e.target.closest('[data-node]') : null;
      const featEl = e.target.closest ? e.target.closest('[data-feature]') : null;
      drag = {
        pointerId: e.pointerId,
        startX: x, startY: y, lastX: x, lastY: y, moved: false,
        mode: 'pan', nodeId: null, hitNode: nodeEl ? nodeEl.dataset.node : null,
        hitFeature: featEl ? featEl.dataset.feature : null,
      };
      if (state.editLocks && nodeEl) {
        drag.mode = 'node';
        drag.nodeId = nodeEl.dataset.node;
        state.dragId = drag.nodeId;
        svg.classList.add('dragging-node');
      } else {
        svg.classList.add('panning');
      }
      try { svg.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
    });

    svg.addEventListener('pointermove', (e) => {
      const { x, y } = eventPixel(e);
      updateCoordReadout(x, y);
      if (!drag) return;
      const dx = x - drag.lastX, dy = y - drag.lastY;
      if (Math.hypot(x - drag.startX, y - drag.startY) > 5) drag.moved = true;
      drag.lastX = x; drag.lastY = y;
      const v = view();
      if (drag.mode === 'pan') {
        state.camera.cx -= dx / v.s;
        state.camera.cy += dy / v.s;
        scheduleMap();
      } else {
        const p = toMap(x, y, v);
        const nodeId = drag.nodeId;
        state.overrides[nodeId] = [clamp(p[0], -300, 1800), clamp(p[1], -300, 1500)];
        if (!mapRaf) {
          mapRaf = requestAnimationFrame(() => {
            mapRaf = 0;
            rebuildModel();
            renderMap();
            updateNodeCardLive(nodeId);
          });
        }
      }
    });

    function endDrag(e) {
      if (!drag) return;
      const d = drag;
      drag = null;
      state.dragId = null;
      svg.classList.remove('panning', 'dragging-node');
      try { svg.releasePointerCapture(d.pointerId); } catch (_) { /* noop */ }
      if (d.mode === 'node') {
        rebuildModel();
        renderAll();
        if (!d.moved) selectNode(d.nodeId);
        return;
      }
      if (!d.moved) {
        if (d.hitNode) selectNode(d.hitNode);
        else if (d.hitFeature) selectFeature(d.hitFeature);
        else clearSelection();
      } else {
        renderMap();
      }
    }
    svg.addEventListener('pointerup', endDrag);
    svg.addEventListener('pointercancel', endDrag);

    svg.addEventListener('wheel', (e) => {
      e.preventDefault();
      const { x, y } = eventPixel(e);
      zoomAt(x, y, Math.exp(e.deltaY * 0.0012));
      renderMap();
    }, { passive: false });

    svg.addEventListener('dblclick', (e) => {
      const { x, y } = eventPixel(e);
      zoomAt(x, y, 0.6);
      renderMap();
    });

    window.addEventListener('resize', scheduleMap);
    const ro = new ResizeObserver(() => renderMap());
    ro.observe($('#stage'));
  }

  // ---------------- 总渲染 ----------------

  function renderAll() {
    renderMap();
    renderNodeList();
    renderAcceptTab();
    syncLayerRows();
    if (state.route) renderRouteResult();
  }

  // ---------------- 启动 ----------------

  async function loadJson(url) {
    const resp = await fetch(url, { cache: 'no-cache' });
    if (!resp.ok) throw new Error(`${url} HTTP ${resp.status}`);
    return resp.json();
  }

  async function init() {
    try {
      const [sample, recompute] = await Promise.all([
        loadJson('data/valley_three_tributaries.geojson'),
        loadJson('data/confluence_recompute.json').catch(() => null),
      ]);
      state.sample = sample;
      state.recompute = recompute;
      state.graph = Core.buildRoutingGraph(sample);

      const meta = sample.metadata;
      $('#sample-chip').textContent =
        `${meta.title} · 样例 ${meta.sampleId} v${meta.version} · ${sample.features.length} 个要素 · ${meta.crs.name}（单位 m）`;
      $('#purpose-desc').innerHTML = PURPOSE_TEXT[state.purpose];
      $('#stage').dataset.purpose = state.purpose;

      buildLayerList();
      bindControls();
      bindModals();
      renderRouteTab();
      renderGuideTab();
      renderRecomputeTab();

      fitView();
      rebuildModel();
      renderAll();
      renderRouteCard();

      bindMapPointer();

      // 默认给出 VN→VS 最短方案，让渡口寻路叙事在首屏即可见
      computeRoute('VN-VS', 'shortest');
      $$('.route-btns button', $('#tab-route'))[0] &&
        $$('.route-btns button', $('#tab-route'))[0].classList.add('active');

      // 首帧后再校准一次尺寸
      requestAnimationFrame(() => renderMap());
    } catch (err) {
      console.error(err);
      $('#load-error').classList.remove('hidden');
      $('#sample-chip').textContent = '样例加载失败：请通过 ./start.sh 或 python3 -m http.server 启动';
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();

  // ---------------- 对外编程 API：停靠图册子系统回写制图编辑状态 ----------------
  window.CartoCanvas = {
    getState() {
      return {
        method: state.method,
        eps: state.eps,
        purpose: state.purpose,
        strokeScale: state.strokeScale,
        labels: state.labels,
        grid: state.grid,
        overrides: state.overrides,
        layers: { ...state.layers },
      };
    },
    setGeneralization(patch) {
      patch = patch || {};
      if (patch.method === 'locked' || patch.method === 'naive') setMethod(patch.method);
      if (Number.isFinite(Number(patch.eps))) setEps(Number(patch.eps));
      if (patch.purpose) {
        const b = document.querySelector(`[data-purpose="${patch.purpose}"]`);
        if (b) b.click();
      }
      return this.getState();
    },
    render() { renderAll(); },
    toast(msg) { toast(msg); },
    getSample() { return state.sample; },
  };
})();
