/*
 * 「河谷漂流的停靠图册」UI 控制器（零依赖原生 JS）。
 *
 * 职责：
 *  - 从原制图画布顶栏 / 左栏「河段化简」卡 / 右栏「行程折页」tab 打开图册工作台；
 *  - 渲染双向折页、水位切换与逐站上岸核对、图册自有地图（选站 / 点选改道岸点）；
 *  - 驱动「岸边改道」全流程（最近河段吸附 → 省绕路 → 方向错配告警 → 改写指示 → 完成）；
 *  - localStorage 检查点 + 载入接手样本，实现中断后续办；
 *  - 另存为 / 打开 JSON，回写主画布河段化简状态，对上办理当时版本；
 *  - 通过 window.AtlasCanvasHook 在原制图画布叠加成品（站点 / 游客抵达栈桥 / 接缝）。
 */
(function () {
  'use strict';
  const A = window.RaftAtlas;
  if (!A) { console.error('[atlas-ui] RaftAtlas 核心未加载'); return; }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const LS_KEY = 'carto-atlas-checkpoint-v1';

  const WORKSPACE = $('#atlas-workspace');
  const SHEETS_MODAL = $('#atlas-sheets-modal');
  const SHEETS_BODY = $('#atlas-sheets-body');
  const FOLD_TAB = $('#tab-atlas');

  const KIND_LABEL = {
    dock: '停靠栈', 'junction-stop': '汇口站', 'ferry-dock': '渡口栈',
    'arrival-pier': '抵达栈桥', 'reroute-dock': '改道新栈',
  };
  const ROLE_LABEL = {
    'live-document': '办理中图册', 'handover-sample': '接手样本（中断态）',
    'final-artifact': '最终成件',
  };

  const ui = {
    doc: null,
    sample: null,
    direction: 'downstream',
    waterM: 0,
    selectedStationId: null,
    overlayVisible: true,
    pickMode: false,
    sheetCount: 4,
    source: 'boot',
    syncBadge: '',
    sheetAudit: null,
    checkpointTimer: 0,
  };

  // ---------------- 小工具 ----------------

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function fetchJson(url) {
    const resp = await fetch(url, { cache: 'no-cache' });
    if (!resp.ok) throw new Error(`${url} HTTP ${resp.status}`);
    return resp.json();
  }

  let toastTimer = 0;
  function awToast(msg, kind) {
    let box = $('#aw-toast');
    if (!box) {
      box = document.createElement('div');
      box.id = 'aw-toast';
      box.className = 'aw-toast';
      document.body.appendChild(box);
    }
    box.textContent = msg;
    box.className = `aw-toast show ${kind || ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { box.className = 'aw-toast'; }, 3400);
    try { window.CartoCanvas && window.CartoCanvas.toast && window.CartoCanvas.toast(msg); } catch (e) { /* 画布 toast 可选 */ }
  }

  function persistCheckpoint() {
    if (!ui.doc) return;
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({ savedAt: new Date().toISOString(), doc: ui.doc }));
    } catch (e) { /* 隐私模式 / 配额：忽略，仍可另存文件 */ }
  }
  function readCheckpoint() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function clearCheckpoint() {
    try { localStorage.removeItem(LS_KEY); } catch (e) { /* ignore */ }
  }

  function ensureChecks(doc) {
    if (doc.checks && Array.isArray(doc.checks.checks) && doc.checks.checks.length) return doc.checks;
    if (ui.sample) return A.verifyDocument(doc, ui.sample);
    return { checks: [], pass: 0, fail: 0, warn: 0, allPass: true };
  }

  function syncCartoCanvas() {
    const g = (ui.doc && ui.doc.editorState && ui.doc.editorState.generalization) || { method: 'locked', eps: 80 };
    const apply = () => {
      try {
        if (window.CartoCanvas && typeof window.CartoCanvas.setGeneralization === 'function'
          && window.CartoCanvas.getSample()) {
          window.CartoCanvas.setGeneralization({ method: g.method, eps: Number(g.eps) });
        }
      } catch (e) { console.warn('[atlas-ui] 回写画布概化状态失败', e); }
    };
    apply();
    setTimeout(apply, 400);
  }

  function refreshCanvasOverlay() {
    try { window.CartoCanvas && window.CartoCanvas.render && window.CartoCanvas.render(); } catch (e) { /* ignore */ }
  }

  // ---------------- 左栏图层行（叠加层开关，防 app.js 重建列表后丢失） ----------------

  function installLayerRowGuard() {
    const list = $('#layer-list');
    if (!list) return;
    const ensure = () => {
      if (list.querySelector('#row-atlas-stations')) return;
      const row = document.createElement('div');
      row.className = 'layer-row atlas-layer-row';
      row.id = 'row-atlas-stations';
      row.innerHTML =
        '<span class="swatch" style="background:#b91c1c"></span>' +
        '<span class="lr-name">停靠图册站点 / 栈桥 / 接缝</span>' +
        '<span class="lr-meta">Raft Atlas</span>' +
        '<input type="checkbox" checked id="atlas-layer-check" data-testid="atlas-layer-toggle" ' +
        'aria-label="显示或隐藏制图画布上的停靠图册叠加层" />';
      list.appendChild(row);
    };
    ensure();
    new MutationObserver(ensure).observe(list, { childList: true });
    list.addEventListener('change', (e) => {
      if (e.target && e.target.id === 'atlas-layer-check') {
        ui.overlayVisible = !!e.target.checked;
        refreshCanvasOverlay();
      }
    });
  }

  // ---------------- 状态装载 ----------------

  function applyEditorStateFromDoc() {
    const es = (ui.doc && ui.doc.editorState) || {};
    ui.direction = es.direction === 'upstream' ? 'upstream' : 'downstream';
    ui.waterM = typeof es.waterLevelM === 'number' ? es.waterLevelM : 0;
    ui.sheetCount = es.sheetCount || (ui.doc.sheets && ui.doc.sheets.count) || 4;
  }

  function loadDoc(doc, meta) {
    meta = meta || {};
    ui.doc = doc;
    ui.source = meta.source || 'load';
    ui.syncBadge = meta.badge || '';
    ui.selectedStationId = meta.selectedStationId || null;
    ui.pickMode = false;
    applyEditorStateFromDoc();
    persistCheckpoint();
    renderTab();
    renderWorkspace();
    refreshCanvasOverlay();
    if (meta.syncCanvas !== false) syncCartoCanvas();
    if (meta.open) openWorkspace(false);
    if (meta.focusReroute) setTimeout(focusReroute, 60);
    if (meta.message) awToast(meta.message);
    return doc;
  }

  async function boot() {
    installLayerRowGuard();
    bindGlobalDelegation();
    bindChrome();

    try { ui.sample = await fetchJson('data/valley_three_tributaries.geojson'); }
    catch (e) { console.warn('[atlas-ui] GeoJSON 预取失败，将依赖文档自带网络', e); }

    let doc = null;
    const cp = readCheckpoint();
    if (cp && cp.doc) {
      try { doc = A.parseDocument(cp.doc); ui.source = 'checkpoint'; }
      catch (e) { console.warn('[atlas-ui] 本地检查点损坏，改用磁盘图册', e); clearCheckpoint(); }
    }
    if (!doc) {
      try {
        const live = await fetchJson(A.LIVE_FILE);
        doc = A.parseDocument(live);
        ui.source = 'live-file';
      } catch (e) {
        console.warn('[atlas-ui] live 图册文件不可用，改为从 GeoJSON 现建', e);
        if (ui.sample) doc = A.buildCanonicalAtlas(ui.sample);
      }
    }
    if (!doc && ui.sample) doc = A.buildCanonicalAtlas(ui.sample);
    if (!doc) { awToast('图册数据加载失败，请通过 ./start.sh 启动静态服务器'); return; }

    ui.doc = doc;
    applyEditorStateFromDoc();
    renderTab();
    renderWorkspace();
    refreshCanvasOverlay();

    fetchJson('data/atlas/atlas_sheet_check.json')
      .then((j) => { ui.sheetAudit = j; if (SHEETS_MODAL && !SHEETS_MODAL.classList.contains('hidden')) renderSheetsModal(); })
      .catch(() => { /* Python 证据可选 */ });
  }

  // ---------------- 渲染：右栏「行程折页」tab ----------------

  function currentWaterEval() { return A.evaluateWaterLevel(ui.doc, ui.waterM); }

  function stationLandMap(levelM) {
    const m = {};
    for (const st of ui.doc.stations) m[st.id] = A.evaluateLanding(st, levelM);
    return m;
  }

  function foldOrder() {
    const it = ui.doc.itinerary || A.buildItinerary(ui.doc);
    return ui.direction === 'upstream' ? it.upstream : it.downstream;
  }

  function stationRowHTML(st, land, compact) {
    const ok = land.landable;
    const selected = ui.selectedStationId === st.id;
    const testid = `atlas-station-row-${st.id}`;
    return `
      <button type="button" class="af-station ${ok ? 'is-ok' : 'is-blocked'} ${selected ? 'selected' : ''}"
              data-aw-action="select-station" data-station-id="${esc(st.id)}" data-testid="${testid}"
              title="${esc(land.reason)}">
        <span class="af-dot" aria-hidden="true"></span>
        <span class="af-st-main">
          <span class="af-st-name">${esc(st.name)}</span>
          <span class="af-st-meta">${esc(st.id)} · ${esc(KIND_LABEL[st.kind] || st.kind)}${st.reachId ? ' · ' + esc(st.reachId) : ''}</span>
        </span>
        <span class="af-st-state">${ok ? '可上岸' : '不可上岸'}</span>
      </button>`;
  }

  function waterSummaryHTML(ev) {
    const blockedNames = ev.blocked.map((b) => b.name).join('、');
    return `<span class="aw-ws-count ${ev.landableCount === ev.total ? 'all-ok' : 'has-block'}">
        ${ev.landableCount}/${ev.total} 站可上岸
      </span>
      ${blockedNames ? `<span class="aw-ws-blocked">不可上岸：${esc(blockedNames)}</span>` : '<span class="aw-ws-ok">全部站点可安全靠泊上岸</span>'}`;
  }

  function renderTab() {
    if (!FOLD_TAB || !ui.doc) return;
    const doc = ui.doc;
    const ev = currentWaterEval();
    const land = stationLandMap(ui.waterM);
    const order = foldOrder();
    const wlButtons = A.WATER_LEVELS.map((w) => `
      <button type="button" class="af-wl-btn ${Math.abs(ui.waterM - w.levelM) < 0.01 ? 'active' : ''}"
              data-aw-action="set-water-preset" data-level="${w.id}" data-testid="atlas-water-${w.id}"
              title="${esc(w.note)}">${esc(w.name)}</button>`).join('');
    const checks = ensureChecks(doc);
    FOLD_TAB.innerHTML = `
      <div class="af-tab" data-testid="atlas-tab-content">
        <div class="af-head">
          <div class="af-title">🛶 ${esc(A.ATLAS_TITLE)}
            <span class="af-ver" data-testid="atlas-tab-version">v${doc.docVersion}</span>
          </div>
          <div class="af-sub">沿用仓库要素坐标 · ${doc.stations.length} 个停靠点 · ${esc(ROLE_LABEL[doc.artifactRole] || '')}</div>
        </div>
        <div class="af-dirseg segmented" role="group" aria-label="行程方向">
          <button type="button" class="${ui.direction === 'downstream' ? 'active' : ''}"
                  data-aw-action="set-direction" data-dir="downstream" data-testid="atlas-dir-downstream">下行顺流 →</button>
          <button type="button" class="${ui.direction === 'upstream' ? 'active' : ''}"
                  data-aw-action="set-direction" data-dir="upstream" data-testid="atlas-dir-upstream">上行逆流 ←</button>
        </div>
        <div class="af-water">
          <div class="af-water-row"><span class="af-water-label">水位</span>${wlButtons}</div>
          <div class="aw-water-summary" id="af-water-summary">${waterSummaryHTML(ev)}</div>
        </div>
        <div class="af-fold-list" data-testid="atlas-fold-list" aria-label="${ui.direction === 'downstream' ? '下行' : '上行'}行程站序">
          ${order.map((id) => stationRowHTML(doc.stations.find((s) => s.id === id), land[id], true)).join('')}
        </div>
        <div class="af-tab-actions">
          <button type="button" class="btn primary" data-aw-action="open-workspace" data-testid="atlas-open-workspace-tab">
            打开图册工作台（地图 · 改道 · 纸张）
          </button>
          <button type="button" class="btn ghost" data-aw-action="open-sheets" data-testid="atlas-open-sheets-tab">纸图样张核对</button>
        </div>
        <div class="af-checks-mini">
          <span class="${checks.allPass ? 'ok' : 'bad'}">验收 ${checks.pass} 通过 / ${checks.fail} 失败${checks.warn ? ' / ' + checks.warn + ' 待办' : ''}</span>
          <span class="af-inv" title="${esc(A.INVARIANT_TEXT)}">不变量：支流仅在图上隐去</span>
        </div>
      </div>`;
  }

  // ---------------- 渲染：全屏工作台 ----------------

  function mapMapper() {
    const W = 780, H = 560;
    const frame = { x: 12, y: 12, w: W - 24, h: H - 24 };
    const e = ui.doc.baseInput.extent;
    const bbox = { minE: e.minE - 70, maxE: e.maxE + 70, minN: e.minN - 70, maxN: e.maxN + 70 };
    const rw = bbox.maxE - bbox.minE, rh = bbox.maxN - bbox.minN;
    const s = Math.min(frame.w / rw, frame.h / rh);
    const dw = rw * s, dh = rh * s;
    return {
      W, H, frame, bbox, s,
      x0: frame.x + (frame.w - dw) / 2,
      y0: frame.y + (frame.h - dh) / 2,
      p(q) { return [this.x0 + (q[0] - bbox.minE) * s, this.y0 + frame.h - (q[1] - bbox.minN) * s]; },
      unpx(vx, vy) {
        return [bbox.minE + (vx - this.x0) / s, bbox.minN + (this.y0 + frame.h - vy) / s];
      },
    };
  }

  function atlasMapInner() {
    const doc = ui.doc;
    const M = mapMapper();
    const out = [];
    out.push(`<rect x="${M.frame.x}" y="${M.frame.y}" width="${M.frame.w}" height="${M.frame.h}" rx="8" fill="#f4f1e8" stroke="#b6c2cf"/>`);
    const riverColor = { M: '#0f4c81', T1: '#1f6fb2', T2: '#2a8fbd', T3: '#1769aa' };
    for (const r of doc.network.reaches) {
      const d = r.coords.map((p, i) => { const q = M.p(p); return `${i === 0 ? 'M' : 'L'}${q[0].toFixed(1)},${q[1].toFixed(1)}`; }).join('');
      const w = r.featureId === 'M' ? 4 : 2.8;
      out.push(`<path d="${d}" fill="none" stroke="#ffffff" stroke-width="${w + 3}" stroke-linecap="round" stroke-linejoin="round"/>`);
      out.push(`<path d="${d}" fill="none" stroke="${riverColor[r.featureId] || '#1f6fb2'}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`);
    }
    // 接缝
    for (const sm of (doc.sheets && doc.sheets.seams) || []) {
      const a = M.p(sm.line[0]), z = M.p(sm.line[1]);
      out.push(`<line x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${z[0].toFixed(1)}" y2="${z[1].toFixed(1)}" stroke="#c01c28" stroke-width="2" stroke-dasharray="9 5"/>`);
      const c = M.p(sm.center);
      out.push(`<text x="${(c[0] + 6).toFixed(1)}" y="${(c[1] - 6).toFixed(1)}" font-size="10" fill="#c01c28" font-weight="700">${esc(sm.id)}</text>`);
    }
    // 固定改道情景岸点
    const rrAnchor = (doc.reroute && doc.reroute.anchor) || A.SCENARIO_ANCHOR;
    if (rrAnchor) {
      const q = M.p(rrAnchor);
      out.push(`<g data-aw-anchor="1" transform="translate(${q[0].toFixed(1)},${q[1].toFixed(1)})">
        <path d="M0,-7 L7,0 L0,7 L-7,0 Z" fill="#b45309" stroke="#fff" stroke-width="1.4"/>
        <text y="-11" text-anchor="middle" font-size="10" fill="#b45309" font-weight="700">岸边改道岸点</text>
      </g>`);
    }
    // 栈桥 + 站点
    const land = stationLandMap(ui.waterM);
    for (const st of doc.stations) {
      const hp = M.p(st.pos);
      if (st.pier && st.pier.coords && st.pier.coords.length === 2) {
        const a = M.p(st.pier.coords[0]), b = M.p(st.pier.coords[1]);
        out.push(`<line x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${b[0].toFixed(1)}" y2="${b[1].toFixed(1)}" stroke="#8a5a2b" stroke-width="3" stroke-linecap="round"/>`);
      }
      const special = st.id === 'PIER-ARR';
      const rr = st.addedBy === 'reroute';
      const color = special ? '#b91c1c' : rr ? '#0f766e' : (land[st.id] && land[st.id].landable ? '#14537a' : '#b45309');
      const r = special ? 7 : (ui.selectedStationId === st.id ? 7 : 4.8);
      const cls = ui.selectedStationId === st.id ? 'aw-map-station selected' : 'aw-map-station';
      out.push(`<g class="${cls}" data-aw-action="select-station" data-station-id="${esc(st.id)}"
               data-testid="atlas-map-station-${esc(st.id)}" style="cursor:pointer">
        <title>${esc(st.name)}（${land[st.id] && land[st.id].landable ? '当前水位可上岸' : '当前水位不可上岸'}）</title>
        <circle cx="${hp[0].toFixed(1)}" cy="${hp[1].toFixed(1)}" r="${r + 3}" fill="${color}" opacity="0.18"/>
        <circle cx="${hp[0].toFixed(1)}" cy="${hp[1].toFixed(1)}" r="${r}" fill="${color}" stroke="#ffffff" stroke-width="1.6"/>
        <text x="${hp[0].toFixed(1)}" y="${(hp[1] - (special ? 13 : 9)).toFixed(1)}" text-anchor="middle"
              font-size="${special ? 12.5 : 10.5}" font-weight="${special ? 700 : 500}" fill="${color}"
              stroke="#fbfaf5" stroke-width="3" paint-order="stroke">${esc(st.name)}</text>
      </g>`);
    }
    if (ui.pickMode) {
      out.push(`<rect x="${M.frame.x + 2}" y="${M.frame.y + 2}" width="${M.frame.w - 4}" height="${M.frame.h - 4}"
        fill="none" stroke="#0f766e" stroke-width="2" stroke-dasharray="8 6" class="aw-pick-frame"/>`);
    }
    return out.join('');
  }

  function stationInfoHTML() {
    const st = ui.doc.stations.find((s) => s.id === ui.selectedStationId);
    if (!st) {
      return `<div class="aw-info-empty">点击地图或折页中的站点，查看坐标、栈桥、当前水位上岸判定与双向码头指示。</div>`;
    }
    const land = A.evaluateLanding(st, ui.waterM);
    const g = st.guidance || {};
    return `
      <div class="aw-st-info ${st.id === 'PIER-ARR' ? 'is-arrival' : ''}" data-testid="atlas-station-info">
        <div class="aw-st-info-head">
          <b>${esc(st.name)}</b>
          <span class="aw-badge kind">${esc(KIND_LABEL[st.kind] || st.kind)}</span>
          ${st.id === 'PIER-ARR' ? '<span class="aw-badge arrival" data-testid="arrival-pier-verified">最终成件 · 游客抵达栈桥 ✓ 可达</span>' : ''}
          ${st.addedBy === 'reroute' ? '<span class="aw-badge rr">岸边改道新增</span>' : ''}
        </div>
        <div class="aw-st-info-grid">
          <span>id：<code>${esc(st.id)}</code></span>
          <span>河段：<code>${esc(st.reachId || '—')}</code></span>
          <span>局部坐标：<code>${st.pos[0].toFixed(1)}, ${st.pos[1].toFixed(1)}</code>（VALLEY-LOCAL-3M）</span>
          <span>栈桥：${st.pier ? st.pier.lengthM + ' m ' + esc(st.pier.bank) : '—'}</span>
        </div>
        <div class="aw-landing ${land.landable ? 'ok' : 'block'}">
          <b>${land.landable ? '当前水位可上岸' : '当前水位不可上岸'}</b>
          <span>水位 ${land.levelM} m · 末端水深约 ${land.depthM} m（最低 ${land.minDepthM} m）｜${esc(land.reason)}</span>
        </div>
        <details class="aw-guidance" open>
          <summary>双向码头指示（按流向校验）</summary>
          <div class="aw-guide-card ${g.downstream && g.downstream.scope === 'downstream' ? 'scope-ok' : 'scope-bad'}">
            <b>下行 · 顺流：</b><span class="aw-scope">${esc(g.downstream ? g.downstream.scopeText || g.downstream.scope : '—')}</span>
            <p>${esc(g.downstream ? g.downstream.text : '—')}</p>
          </div>
          <div class="aw-guide-card scope-ok">
            <b>上行 · 逆流：</b><span class="aw-scope">${esc(g.upstream ? g.upstream.scopeText || g.upstream.scope : '—')}</span>
            <p>${esc(g.upstream ? g.upstream.text : '—')}</p>
          </div>
        </details>
        ${st.note ? `<p class="aw-st-note">${esc(st.note)}</p>` : ''}
      </div>`;
  }

  function checksHTML(checks) {
    return checks.checks.map((c) => `
      <details class="aw-check ${c.status}" ${c.status === 'fail' ? 'open' : ''}>
        <summary><span class="aw-check-ic">${c.status === 'pass' ? '✓' : c.status === 'warn' ? '!' : '✕'}</span>${esc(c.label)}
          <span class="aw-check-id">${esc(c.id)}</span></summary>
        <div class="aw-check-ev">${esc(c.evidence || '')}</div>
      </details>`).join('');
  }

  function reroutePanelHTML() {
    const rr = ui.doc.reroute || {};
    const issues = rr.guidanceIssues || [];
    const hasDock = !!rr.newDockId && ui.doc.stations.some((s) => s.id === rr.newDockId);
    const needsFix = hasDock && issues.length > 0;
    const readyComplete = hasDock && issues.length === 0 && rr.status !== 'completed';
    const completed = rr.status === 'completed';
    const metrics = `
      <div class="aw-rr-metrics">
        <div><span>基线接入里程</span><b>${rr.beforeAccessM != null ? rr.beforeAccessM + ' m' : '—'}</b><small>道路 JN→L_F1A ${rr.roadBeforeM || '—'} + 接驳</small></div>
        <div class="aw-arrow">→</div>
        <div><span>改道后接入</span><b>${rr.afterAccessM != null ? rr.afterAccessM + ' m' : '—'}</b><small>沿路 ${rr.roadToAnchorM || '—'} + 新便道 ${rr.newConnectorM || '—'}</small></div>
        <div class="aw-saved"><span>节省绕路</span><b>${rr.savedDetourM != null ? '−' + rr.savedDetourM + ' m' : '—'}</b><small>最近河段吸附</small></div>
      </div>`;
    let body = '';
    if (rr.status === 'idle' || !hasDock) {
      body = `
        <p class="aw-rr-intro">从左栏「河段化简」卡的<b>「岸边改道 · 停靠图册编辑」</b>进入：以仓库道路
          <code>RD-JN-F1A</code> 顶点 <code>[700,900]</code> 为岸点，跨全部矢量河段做最近点吸附，
          在最近河段补「岸边改道停靠点」与栈桥，并量化相对 ST-F1 西沟渡口基线的省绕路里程。</p>
        <div class="aw-rr-actions">
          <button type="button" class="btn primary" data-aw-action="rr-add-nearest" data-testid="rr-add-nearest">
            沿最近河段补停靠点（固定情景）
          </button>
          <button type="button" class="btn" data-aw-action="rr-toggle-pick" data-testid="rr-pick">在图上点选岸点</button>
        </div>
        <p class="aw-rr-trap">隐患预案：直接沿用归档码头指示卡 <code>LEG-UP-01</code>（<b>仅上游行程有效</b>）
          会把“下游游客请勿按此指示”的 T2 上游卡错挂到新栈的下行指引——执行后必须做方向适用范围校验。</p>`;
    } else {
      body = metrics;
      if (needsFix) {
        const issue = issues[0] || {};
        body += `
          <div class="aw-rr-issue" data-testid="rr-direction-issue">
            <b>方向适用范围错配（${esc(issue.code || 'direction-scope-mismatch')}）</b>
            <p>${esc(issue.message || '下游游客收到只在上游有效的码头指示')}</p>
            <div class="aw-legacy-card">
              <span class="aw-legacy-tag">归档卡 ${esc(rr.inheritedCard && rr.inheritedCard.cardId || 'LEG-UP-01')} · ${esc(rr.inheritedCard && rr.inheritedCard.scopeText || '仅上游有效')}</span>
              <p>${esc(rr.inheritedCard && rr.inheritedCard.text || A.LEGACY_UPSTREAM_CARD.text)}</p>
            </div>
          </div>
          <div class="aw-rr-actions">
            <button type="button" class="btn primary" data-aw-action="rr-fix-guidance" data-testid="rr-fix-guidance">
              按新站河段流向改写双向码头指示
            </button>
          </div>`;
      } else if (readyComplete) {
        body += `
          <div class="aw-rr-fixed">✓ 双向指示已按流向校正：下行 scope=downstream、上行 scope=upstream，方向校验 0 问题。</div>
          <div class="aw-rr-actions">
            <button type="button" class="btn primary" data-aw-action="rr-complete" data-testid="rr-complete">
              完成改道 · 生成 v${(ui.doc.docVersion || 1) + 1} 成品并取回画布
            </button>
          </div>`;
      }
      if (completed) {
        body += `
          <div class="aw-rr-done" data-testid="rr-completed-banner">
            <b>岸边改道已完成（v${ui.doc.docVersion}）</b>
            <p>新栈 <code>${esc(rr.newDockId)}</code> 已进入双向折页、图幅接缝与制图画布叠加层；
              办理事件 ${(rr.events || []).length} 条，全部验收通过。</p>
            <div class="aw-rr-actions">
              <button type="button" class="btn" data-aw-action="open-sheets">查看纸图样张</button>
              <button type="button" class="btn ghost" data-aw-action="load-final">载入最终成件对照</button>
            </div>
          </div>`;
      }
      body += `
        <div class="aw-rr-handover">
          <button type="button" class="btn ghost" data-aw-action="load-handover" data-testid="rr-load-handover">
            载入「岸边改道」接手时样本（中断态）
          </button>
          <span class="aw-handover-note">样本停在“已补点、未修正方向指示”，可从这里续办。</span>
        </div>`;
    }
    return `
      <h3>岸边改道 <span class="aw-entry-tag">接自左栏 · 河段化简编辑入口</span></h3>
      ${body}
      ${(rr.events && rr.events.length) ? `<ol class="aw-rr-events">${rr.events.slice(-4).map((e) =>
        `<li><time>${new Date(e.at).toLocaleTimeString('zh-CN', { hour12: false })}</time>${esc(e.detail)}</li>`).join('')}</ol>` : ''}`;
  }

  function sheetsPanelHTML() {
    const layout = ui.doc.sheets;
    const count = layout ? layout.count : ui.sheetCount;
    const options = [3, 4, 5].map((n) => `<option value="${n}" ${n === count ? 'selected' : ''}>${n} 幅</option>`).join('');
    const seams = (layout && layout.seams) || [];
    return `
      <div class="aw-sheet-bar">
        <label>图幅数 <select id="aw-sheet-count" data-testid="aw-sheet-count">${options}</select></label>
        <button type="button" class="btn" data-aw-action="plan-sheets" data-testid="rr-plan-sheets">错开接缝重排</button>
        <button type="button" class="btn primary" data-aw-action="open-sheets" data-testid="aw-sheets-panel">查看纸张样张</button>
      </div>
      <ul class="aw-seam-list" data-testid="atlas-sheet-list">
        ${seams.map((s) => `<li>
          <span class="aw-seam-id">${esc(s.id)}</span>
          <span>链长 ${s.chainM} m · 避站净距 ${s.clearanceToNearestStationM != null ? s.clearanceToNearestStationM + ' m' : '—'}</span>
          <span class="aw-seam-stagger">错排 ${s.staggerM} m · ${s.offsetSign > 0 ? '左' : '右'}侧</span>
        </li>`).join('')}
      </ul>
      <p class="aw-sheet-note">切缝取相邻停靠站链中点候选并满足避站净距；相邻接缝相对廊道法向交替错排，避免接缝穿过站点或齐缝。</p>`;
  }

  function versionPanelHTML() {
    const es = ui.doc.editorState || {};
    const hist = (ui.doc.versionHistory || []).slice().reverse();
    return `
      <div class="aw-ver-current">当前文档版本 <b data-testid="atlas-doc-version">v${ui.doc.docVersion}</b>
        <span class="aw-role-chip">${esc(ROLE_LABEL[ui.doc.artifactRole] || ui.doc.artifactRole || '')}</span></div>
      ${ui.syncBadge ? `<div class="aw-sync-badge" data-testid="atlas-state-sync-badge">${esc(ui.syncBadge)}</div>` : ''}
      <dl class="aw-es">
        <dt>行程方向</dt><dd>${ui.direction === 'upstream' ? '上行逆流' : '下行顺流'}</dd>
        <dt>水位</dt><dd>${ui.waterM.toFixed(1)} m（${esc((A.WATER_LEVELS.find((w) => Math.abs(w.levelM - ui.waterM) < 0.01) || { name: '自定义' }).name)}）</dd>
        <dt>图幅</dt><dd>${ui.doc.sheets ? ui.doc.sheets.count : ui.sheetCount} 幅</dd>
        <dt>概化入口</dt><dd>${(es.generalization && es.generalization.method === 'naive') ? '误差最小化' : '拓扑锁点'} · ε=${es.generalization ? es.generalization.eps : 80} m</dd>
        <dt>检查点</dt><dd>${readCheckpoint() ? 'localStorage 已保存（刷新可续办）' : '无'}</dd>
      </dl>
      <ol class="aw-version-history">
        ${hist.map((h) => `<li><b>v${h.version}</b> <span>${esc(h.action)}</span><small>${esc(h.detail || '')}</small></li>`).join('')}
      </ol>
      <div class="aw-ver-actions">
        <button type="button" class="btn ghost" data-aw-action="reset-checkpoint" data-testid="aw-reset-checkpoint">丢弃本地检查点</button>
      </div>`;
  }

  function renderWorkspace() {
    if (!WORKSPACE || !ui.doc) return;
    const doc = ui.doc;
    const ev = currentWaterEval();
    const land = stationLandMap(ui.waterM);
    const order = foldOrder();
    const checks = ensureChecks(doc);
    const wlButtons = A.WATER_LEVELS.map((w) => `
      <button type="button" class="af-wl-btn ${Math.abs(ui.waterM - w.levelM) < 0.01 ? 'active' : ''}"
              data-aw-action="set-water-preset" data-level="${w.id}" data-testid="atlas-water-${w.id}-ws">${esc(w.name)}
        <small>${w.levelM > 0 ? '+' : ''}${w.levelM} m</small></button>`).join('');

    WORKSPACE.innerHTML = `
      <div class="aw-shell">
        <header class="aw-topbar">
          <button type="button" class="btn ghost" data-aw-action="close-workspace" data-testid="aw-back">← 回到制图画布</button>
          <div class="aw-brand">🛶 <b>${esc(A.ATLAS_TITLE)}</b>
            <span class="aw-ver-chip" data-testid="atlas-version-badge">v${doc.docVersion}</span>
          </div>
          <div class="aw-top-actions">
            <button type="button" class="btn" data-aw-action="load-handover" data-testid="rr-load-handover-top">接手样本</button>
            <button type="button" class="btn" data-aw-action="load-final" data-testid="aw-load-final">最终成件</button>
            <button type="button" class="btn" data-aw-action="open-sheets" data-testid="aw-sheets">纸图样张</button>
            <button type="button" class="btn" data-aw-action="open-file" data-testid="aw-open-file">打开另存件</button>
            <input type="file" id="aw-file-input" accept=".json,application/json" class="aw-file-input" data-testid="aw-file-input" />
            <button type="button" class="btn primary" data-aw-action="save-as" data-testid="aw-save">另存为图册 JSON</button>
          </div>
        </header>
        <div class="aw-body">
          <section class="aw-col aw-left">
            <div class="aw-card">
              <h3>双向行程折页 <span class="h2-note">下行顺流 / 上行逆流互为逆序</span></h3>
              <div class="af-dirseg segmented" role="group" aria-label="行程方向">
                <button type="button" class="${ui.direction === 'downstream' ? 'active' : ''}"
                        data-aw-action="set-direction" data-dir="downstream" data-testid="atlas-dir-downstream-ws">下行顺流 →</button>
                <button type="button" class="${ui.direction === 'upstream' ? 'active' : ''}"
                        data-aw-action="set-direction" data-dir="upstream" data-testid="atlas-dir-upstream-ws">上行逆流 ←</button>
              </div>
              <div class="aw-water-block">
                <div class="af-water-row"><span class="af-water-label">水位切换</span>${wlButtons}</div>
                <div class="aw-slider-row">
                  <span>枯 −1.2</span>
                  <input type="range" min="-1.5" max="1.6" step="0.1" value="${ui.waterM.toFixed(1)}"
                         data-aw-water-slider data-testid="atlas-water-slider" aria-label="连续水位（米）" />
                  <span>涨 +1.1</span>
                  <b id="aw-water-val">${ui.waterM.toFixed(1)} m</b>
                </div>
                <div class="aw-water-summary" id="aw-water-summary">${waterSummaryHTML(ev)}</div>
                <div class="aw-blocked-reasons">
                  ${ev.blocked.map((b) => `<div class="aw-blocked-item"><b>${esc(b.name)}</b>：${esc(b.reason)}</div>`).join('')}
                </div>
              </div>
              <div class="aw-fold-list" id="aw-fold-list" data-testid="atlas-fold-list-ws">
                ${order.map((id) => stationRowHTML(doc.stations.find((s) => s.id === id), land[id])).join('')}
              </div>
              <div class="aw-branch-groups">
                ${(doc.itinerary.branches || []).map((b) => `
                  <details class="aw-branch">
                    <summary>${esc(b.name)}（汇于 ${esc(b.junction)}）</summary>
                    <div class="aw-branch-rows">
                      ${b.downstream.map((id) => { const st = doc.stations.find((s) => s.id === id); return st ? stationRowHTML(st, land[id]) : ''; }).join('')}
                    </div>
                  </details>`).join('')}
              </div>
            </div>
            <div class="aw-card">
              <h3>图册验收 <span class="h2-note" data-testid="atlas-checks-count">${checks.pass} 通过 · ${checks.fail} 失败 · ${checks.warn} 待办</span></h3>
              <div id="atlas-checks" data-testid="atlas-checks">${checksHTML(checks)}</div>
            </div>
          </section>

          <section class="aw-col aw-center">
            <div class="aw-card aw-map-card">
              <div class="aw-map-bar">
                <span class="aw-map-hint" data-testid="atlas-map-hint">
                  ${ui.pickMode ? '点选地图上的岸点作为改道锚点（Esc 取消）' : '点击站点查看上岸判定与双向指示；红色★为游客抵达栈桥'}
                </span>
                <button type="button" class="btn ${ui.pickMode ? 'active' : ''}" data-aw-action="rr-toggle-pick" data-testid="rr-pick-map">
                  ${ui.pickMode ? '取消点选' : '图上点选改道岸点'}
                </button>
              </div>
              <div class="aw-map-wrap">
                <svg id="atlas-map" data-testid="atlas-map" viewBox="0 0 780 560" preserveAspectRatio="xMidYMid meet"
                     role="img" aria-label="河谷漂流停靠图册地图：河网、停靠站、栈桥与图幅接缝">${atlasMapInner()}</svg>
              </div>
              <div id="aw-station-info">${stationInfoHTML()}</div>
            </div>
            <div class="aw-card">${sheetsPanelHTML()}</div>
          </section>

          <section class="aw-col aw-right">
            <div class="aw-card aw-rr-card" id="rr-panel" data-testid="rr-panel">${reroutePanelHTML()}</div>
            <div class="aw-card">${versionPanelHTML()}</div>
          </section>
        </div>
      </div>`;
  }

  function renderSheetsModal() {
    if (!SHEETS_BODY || !ui.doc) return;
    const svg = A.proofSVG(ui.doc, { width: 1120, height: 760 });
    const audit = ui.sheetAudit;
    const fileLinks = [
      ['atlas-paper-proof.svg', '双态来路核对样张（拼版证据）'],
      ['atlas-imposition.svg', '四幅折页拼版'],
      ['atlas-sheet-01.svg', '图幅一'], ['atlas-sheet-02.svg', '图幅二'],
      ['atlas-sheet-03.svg', '图幅三'], ['atlas-sheet-04.svg', '图幅四'],
    ];
    SHEETS_BODY.innerHTML = `
      <div class="aw-sheet-live" data-testid="atlas-sheet-live-svg">${svg}</div>
      <div class="aw-sheet-meta">
        <p class="aw-sheet-link-row">
          ${fileLinks.map(([f, label]) => `<a class="btn ghost aw-file-link" target="_blank" rel="noopener"
            href="docs/atlas-sheets/${f}">${esc(label)} ↗</a>`).join('')}
          <a class="btn ghost aw-file-link" target="_blank" rel="noopener" href="data/atlas/atlas_sheet_check.json">Python 独立审计 JSON ↗</a>
        </p>
        ${audit ? `<div class="aw-sheet-audit" data-testid="atlas-sheet-audit">
          <b class="${audit.allPass ? 'ok-text' : 'bad-text'}">Python 独立复算：${audit.allPass ? 'ALL PASS' : '存在失败'}（${audit.checks.length} 项）</b>
          <ul>${audit.checks.map((c) => `<li class="${c.status}"><span>${c.status === 'pass' ? '✓' : '✕'}</span>${esc(c.label)}<small>${esc(c.evidence.slice(0, 180))}</small></li>`).join('')}</ul>
        </div>` : '<p class="aw-sheet-audit-pending">Python 审计证据 data/atlas/atlas_sheet_check.json 加载中（可运行 npm run atlas:sheets 生成）。</p>'}
      </div>`;
  }

  function openSheets() {
    renderSheetsModal();
    SHEETS_MODAL.classList.remove('hidden');
    SHEETS_MODAL.setAttribute('aria-hidden', 'false');
  }
  function closeSheets() {
    SHEETS_MODAL.classList.add('hidden');
    SHEETS_MODAL.setAttribute('aria-hidden', 'true');
  }

  function openWorkspace(focusRr) {
    ui.pickMode = false;
    renderWorkspace();
    WORKSPACE.classList.remove('hidden');
    WORKSPACE.setAttribute('aria-hidden', 'false');
    document.body.classList.add('aw-workspace-open');
    if (focusRr) setTimeout(focusReroute, 80);
  }
  function closeWorkspace() {
    WORKSPACE.classList.add('hidden');
    WORKSPACE.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('aw-workspace-open');
    ui.pickMode = false;
  }
  function focusReroute() {
    const panel = $('#rr-panel');
    if (!panel) return;
    panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
    panel.classList.add('aw-pulse');
    setTimeout(() => panel.classList.remove('aw-pulse'), 1800);
  }

  // ---------------- 动作 ----------------

  function setDirection(dir) {
    if (dir !== 'downstream' && dir !== 'upstream') return;
    ui.direction = dir;
    ui.doc.editorState = ui.doc.editorState || {};
    ui.doc.editorState.direction = dir;
    persistCheckpoint();
    renderTab();
    if (!WORKSPACE.classList.contains('hidden')) renderWorkspace();
  }

  function setWaterPreset(levelId) {
    const w = A.WATER_LEVELS.find((x) => x.id === levelId) || A.WATER_LEVELS[1];
    ui.waterM = w.levelM;
    ui.doc.editorState = ui.doc.editorState || {};
    ui.doc.editorState.waterLevelId = w.id;
    ui.doc.editorState.waterLevelM = w.levelM;
    persistCheckpoint();
    renderTab();
    if (!WORKSPACE.classList.contains('hidden')) renderWorkspace();
    awToast(`水位切换为${w.name}（${w.levelM > 0 ? '+' : ''}${w.levelM} m）：${w.note}`);
  }

  function onWaterSlider(value) {
    ui.waterM = Number(value);
    ui.doc.editorState = ui.doc.editorState || {};
    ui.doc.editorState.waterLevelM = ui.waterM;
    ui.doc.editorState.waterLevelId = 'custom';
    const ev = currentWaterEval();
    const sumWs = $('#aw-water-summary');
    if (sumWs) sumWs.innerHTML = waterSummaryHTML(ev);
    const val = $('#aw-water-val');
    if (val) val.textContent = `${ui.waterM.toFixed(1)} m`;
    const fold = $('#aw-fold-list');
    if (fold) {
      const land = stationLandMap(ui.waterM);
      fold.innerHTML = foldOrder().map((id) => stationRowHTML(ui.doc.stations.find((s) => s.id === id), land[id])).join('');
    }
    const tabSum = $('#af-water-summary');
    if (tabSum) tabSum.innerHTML = waterSummaryHTML(ev);
    const tabFold = $('#tab-atlas .af-fold-list');
    if (tabFold) {
      const land = stationLandMap(ui.waterM);
      tabFold.innerHTML = foldOrder().map((id) => stationRowHTML(ui.doc.stations.find((s) => s.id === id), land[id], true)).join('');
    }
    const info = $('#aw-station-info');
    if (info && ui.selectedStationId) info.innerHTML = stationInfoHTML();
    clearTimeout(ui.checkpointTimer);
    ui.checkpointTimer = setTimeout(persistCheckpoint, 500);
  }

  function selectStation(id) {
    ui.selectedStationId = id;
    if (WORKSPACE.classList.contains('hidden')) {
      openWorkspace(false);
    } else {
      renderWorkspace();
      const info = $('#aw-station-info');
      if (info) info.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function requireSample() {
    if (ui.sample) return ui.sample;
    return null;
  }

  function doAddNearest() {
    const sample = requireSample();
    if (!sample) { awToast('要素数据尚未加载，请稍候重试'); return null; }
    try {
      const res = A.applyReroute(ui.doc, sample, A.SCENARIO_ANCHOR);
      ui.selectedStationId = res.dock.id;
      ui.source = ui.source === 'boot' ? 'reroute' : ui.source;
      afterRerouteMutation(`已沿最近河段补 ${res.dock.id}：节省绕路 ${res.rr.savedDetourM} m；检出方向指示问题 ${res.rr.guidanceIssues.length} 项`);
      return res;
    } catch (e) { console.error(e); awToast(`改道失败：${e.message}`); return null; }
  }

  function doAddAt(anchor) {
    const sample = requireSample();
    if (!sample) { awToast('要素数据尚未加载，请稍候重试'); return null; }
    try {
      const res = A.applyReroute(ui.doc, sample, anchor, { dockName: '岸边改道停靠点（图上点选）' });
      ui.selectedStationId = res.dock.id;
      ui.pickMode = false;
      afterRerouteMutation(`已在点选岸点 ${anchor.map((x) => Math.round(x)).join(',')} 最近河段补栈：节省绕路 ${res.rr.savedDetourM} m`);
      return res;
    } catch (e) { console.error(e); awToast(`改道失败：${e.message}`); return null; }
  }

  function afterRerouteMutation(msg) {
    persistCheckpoint();
    renderTab();
    renderWorkspace();
    refreshCanvasOverlay();
    awToast(msg, 'warn');
    const panel = $('#rr-panel');
    if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function doFixGuidance() {
    const sample = requireSample();
    try {
      A.fixRerouteGuidance(ui.doc, sample);
      persistCheckpoint(); renderTab(); renderWorkspace(); refreshCanvasOverlay();
      awToast('已按新站所在河段的流向改写下行/上行码头指示，方向适用范围校验通过');
    } catch (e) { console.error(e); awToast(`纠正失败：${e.message}`); }
  }

  function doComplete() {
    const sample = requireSample();
    try {
      A.completeReroute(ui.doc, sample);
      persistCheckpoint(); renderTab(); renderWorkspace(); refreshCanvasOverlay(); syncCartoCanvas();
      awToast(`岸边改道完成：文档升至 v${ui.doc.docVersion}，成品已叠加到制图画布`);
    } catch (e) { console.error(e); awToast(`完成失败：${e.message}`); }
  }

  function doPlanSheets(count) {
    try {
      A.planSheets(ui.doc, { count: count || ui.sheetCount, clearanceM: 30, staggerM: 42 });
      ui.sheetCount = ui.doc.sheets.count;
      persistCheckpoint(); renderTab(); renderWorkspace(); refreshCanvasOverlay();
      awToast(`已错开重排 ${ui.doc.sheets.count} 幅图、${ui.doc.sheets.seams.length} 条接缝`);
    } catch (e) { console.error(e); awToast(`接缝规划失败：${e.message}`); }
  }

  function doSaveAs() {
    try {
      const canvas = window.CartoCanvas && window.CartoCanvas.getState ? window.CartoCanvas.getState() : null;
      ui.doc.editorState = ui.doc.editorState || {};
      ui.doc.editorState.direction = ui.direction;
      ui.doc.editorState.waterLevelM = ui.waterM;
      if (canvas && canvas.method) {
        ui.doc.editorState.generalization = { method: canvas.method, eps: canvas.eps };
      }
      ui.doc.updatedAt = new Date().toISOString();
      const text = A.serializeDocument(ui.doc);
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${A.ATLAS_TITLE}.atlas.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      persistCheckpoint();
      awToast(`已另存「${A.ATLAS_TITLE}.atlas.json」（v${ui.doc.docVersion}）；用「打开另存件」可对上办理当时版本`);
      return { fileName: a.download, text };
    } catch (e) { console.error(e); awToast(`另存失败：${e.message}`); return null; }
  }

  function readFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try { loadFileText(String(reader.result), file.name); }
      catch (e) { awToast(`打开失败：${e.message}`); }
    };
    reader.onerror = () => awToast('文件读取失败');
    reader.readAsText(file, 'utf-8');
  }

  function loadFileText(text, name) {
    const doc = A.parseDocument(text);
    loadDoc(doc, {
      source: 'file',
      message: `已打开另存件「${name || '图册.json'}」：v${doc.docVersion}，水位/方向/站点/改道/概化状态已对上办理当时`,
      badge: `已对上办理当时版本 · v${doc.docVersion} · ${name || '本地文件'}`,
      open: true,
    });
    return doc;
  }

  async function loadHandover() {
    try {
      const raw = await fetchJson(A.HANDOVER_FILE);
      const doc = A.parseDocument(raw);
      loadDoc(doc, {
        source: 'handover-file',
        message: '已载入「岸边改道」接手样本：停在已补点、方向指示待修正（v2），可直接续办',
        badge: '接手样本 · 中断态 v2 · 待修正下游码头指示',
        open: true, focusReroute: true,
      });
    } catch (e) { awToast(`接手样本加载失败：${e.message}`); }
  }

  async function loadFinal() {
    try {
      const raw = await fetchJson(A.FINAL_FILE);
      const doc = A.parseDocument(raw);
      loadDoc(doc, {
        source: 'final-file',
        message: `已载入最终成件 v${doc.docVersion}：可查验「游客抵达栈桥」PIER-ARR 与全部验收`,
        badge: `最终成件 · v${doc.docVersion} · 含游客抵达栈桥`,
        open: true, selectedStationId: 'PIER-ARR',
      });
    } catch (e) { awToast(`最终成件加载失败：${e.message}`); }
  }

  function resetCheckpoint() {
    clearCheckpoint();
    ui.syncBadge = '';
    awToast('本地检查点已丢弃；磁盘上的 live 图册与成件不受影响');
    renderWorkspace();
  }

  // ---------------- 主画布叠加钩子 ----------------

  function collectCanvasOverlay(ctx) {
    if (!ui.doc || !ui.overlayVisible) return [];
    const project = ctx.project;
    const view = ctx.view || {};
    if (typeof project !== 'function') return [];
    const P = (p) => project(p, view);
    const out = [];
    out.push('<g class="atlas-canvas-overlay" data-atlas-overlay="1">');

    // 接缝
    for (const sm of (ui.doc.sheets && ui.doc.sheets.seams) || []) {
      const a = P(sm.line[0]), z = P(sm.line[1]);
      out.push(`<line data-atlas-seam="${esc(sm.id)}" x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${z[0].toFixed(1)}" y2="${z[1].toFixed(1)}"
        stroke="#c01c28" stroke-width="2" stroke-dasharray="10 6" opacity="0.9"/>`);
    }
    // 改道岸点
    const anchor = (ui.doc.reroute && ui.doc.reroute.anchor) || A.SCENARIO_ANCHOR;
    if (anchor) {
      const q = P(anchor);
      out.push(`<path data-atlas-anchor="1" d="M${q[0].toFixed(1)},${(q[1] - 7).toFixed(1)} L${(q[0] + 7).toFixed(1)},${q[1].toFixed(1)} L${q[0].toFixed(1)},${(q[1] + 7).toFixed(1)} L${(q[0] - 7).toFixed(1)},${q[1].toFixed(1)} Z"
        fill="#b45309" stroke="#fff" stroke-width="1.2"/>`);
    }
    // 栈桥 + 站
    for (const st of ui.doc.stations) {
      const hp = P(st.pos);
      if (st.pier && st.pier.coords && st.pier.coords.length === 2) {
        const a = P(st.pier.coords[0]), b = P(st.pier.coords[1]);
        out.push(`<line x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${b[0].toFixed(1)}" y2="${b[1].toFixed(1)}"
          stroke="#8a5a2b" stroke-width="3.2" stroke-linecap="round" opacity="0.95"/>`);
      }
      const special = st.id === 'PIER-ARR';
      const rr = st.addedBy === 'reroute';
      const color = special ? '#b91c1c' : rr ? '#0f766e' : '#14537a';
      const r = special ? 7.5 : 5;
      out.push(`<g data-atlas-station="${esc(st.id)}"${special ? ' data-atlas-pier="PIER-ARR"' : ''}>
        <title>${esc(st.name)} · ${esc(st.kind)}</title>
        <circle cx="${hp[0].toFixed(1)}" cy="${hp[1].toFixed(1)}" r="${r + 3.5}" fill="${color}" opacity="0.16"/>
        <circle cx="${hp[0].toFixed(1)}" cy="${hp[1].toFixed(1)}" r="${r}" fill="${color}" stroke="#ffffff" stroke-width="1.7"/>`);
      if (special || rr || st.id === 'ST-DC') {
        out.push(`<text x="${hp[0].toFixed(1)}" y="${(hp[1] - (special ? 14 : 11)).toFixed(1)}" text-anchor="middle"
          font-size="${special ? 13 : 11}" font-weight="${special ? 700 : 600}" fill="${color}"
          stroke="#ffffff" stroke-width="3.2" paint-order="stroke">${esc(st.name)}</text>`);
      }
      out.push('</g>');
    }
    // 图例
    const W = view.W || 1200, H = view.H || 800;
    const lx = 14, ly = H - 118;
    out.push(`<g class="atlas-overlay-legend" transform="translate(${lx},${ly})">
      <rect x="0" y="0" width="236" height="104" rx="8" fill="rgba(255,255,255,0.9)" stroke="#dce2e8"/>
      <text x="12" y="20" font-size="12" font-weight="700" fill="#14537a">停靠图册成品叠加（Raft Atlas）</text>
      <circle cx="20" cy="40" r="5" fill="#14537a" stroke="#fff" stroke-width="1.4"/>
      <text x="34" y="44" font-size="11.5" fill="#334155">停靠站 / 栈桥（含隐去支线上的 ST-DC）</text>
      <circle cx="20" cy="60" r="7" fill="#b91c1c" stroke="#fff" stroke-width="1.4"/>
      <text x="34" y="64" font-size="11.5" fill="#b91c1c" font-weight="700">游客抵达栈桥 PIER-ARR</text>
      <line x1="12" y1="82" x2="28" y2="82" stroke="#c01c28" stroke-width="2" stroke-dasharray="8 5"/>
      <text x="34" y="86" font-size="11.5" fill="#334155">相邻图幅错排接缝</text>
      <path d="M20,92 L26,98 L20,104 L14,98 Z" fill="#0f766e"/>
      <text x="34" y="102" font-size="11.5" fill="#0f766e">岸边改道新栈 DOCK-RR1</text>
    </g>`);
    out.push('</g>');
    return out;
  }

  // ---------------- 事件绑定（委托） ----------------

  function bindChrome() {
    const topBtn = $('#btn-atlas');
    if (topBtn) topBtn.addEventListener('click', () => openWorkspace(false));
    const rrEntry = $('#btn-atlas-reroute');
    if (rrEntry) rrEntry.addEventListener('click', () => openWorkspace(true));

    SHEETS_MODAL.addEventListener('click', (e) => {
      if (e.target.closest('[data-atlas-close-sheets]')) closeSheets();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (SHEETS_MODAL && !SHEETS_MODAL.classList.contains('hidden')) { closeSheets(); return; }
        if (ui.pickMode) { ui.pickMode = false; renderWorkspace(); awToast('已取消点选'); }
      }
    });
  }

  function bindGlobalDelegation() {
    document.addEventListener('click', (e) => {
      const el = e.target.closest('[data-aw-action]');
      if (!el) return;
      const action = el.dataset.awAction;
      switch (action) {
        case 'open-workspace': openWorkspace(false); break;
        case 'close-workspace': closeWorkspace(); break;
        case 'set-direction': setDirection(el.dataset.dir); break;
        case 'set-water-preset': setWaterPreset(el.dataset.level); break;
        case 'select-station': selectStation(el.dataset.stationId); break;
        case 'rr-add-nearest': doAddNearest(); break;
        case 'rr-toggle-pick':
          ui.pickMode = !ui.pickMode;
          renderWorkspace();
          if (ui.pickMode) awToast('请在中央地图上点击最近河段附近的岸点');
          break;
        case 'rr-fix-guidance': doFixGuidance(); break;
        case 'rr-complete': doComplete(); break;
        case 'plan-sheets': doPlanSheets(Number(($('#aw-sheet-count') || {}).value || ui.sheetCount)); break;
        case 'open-sheets': openSheets(); break;
        case 'save-as': doSaveAs(); break;
        case 'open-file': { const inp = $('#aw-file-input'); if (inp) inp.click(); break; }
        case 'load-handover': loadHandover(); break;
        case 'load-final': loadFinal(); break;
        case 'reset-checkpoint': resetCheckpoint(); break;
        default: break;
      }
    });

    document.addEventListener('change', (e) => {
      if (e.target && e.target.id === 'aw-file-input') {
        const f = e.target.files && e.target.files[0];
        if (f) readFile(f);
        e.target.value = '';
      }
      if (e.target && e.target.id === 'aw-sheet-count') ui.sheetCount = Number(e.target.value);
    });

    document.addEventListener('input', (e) => {
      if (e.target && e.target.matches('[data-aw-water-slider]')) onWaterSlider(e.target.value);
    });

    // 工作台自有地图点选
    WORKSPACE.addEventListener('click', (e) => {
      if (!ui.pickMode) return;
      const svg = e.target.closest('#atlas-map');
      if (!svg) return;
      if (e.target.closest('[data-aw-action="select-station"]')) return;
      const M = mapMapper();
      const ctm = svg.getScreenCTM && svg.getScreenCTM();
      let vx, vy;
      if (ctm && window.DOMPoint) {
        const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(ctm.inverse());
        vx = pt.x; vy = pt.y;
      } else {
        const rect = svg.getBoundingClientRect();
        vx = ((e.clientX - rect.left) / rect.width) * M.W;
        vy = ((e.clientY - rect.top) / rect.height) * M.H;
      }
      const mapPt = M.unpx(vx, vy);
      if (mapPt[0] < -300 || mapPt[0] > 1900 || mapPt[1] < -300 || mapPt[1] > 1500) {
        awToast('点选位置超出山谷范围，请在河网附近选择岸点');
        return;
      }
      doAddAt([Math.round(mapPt[0] * 10) / 10, Math.round(mapPt[1] * 10) / 10]);
    });
  }

  // ---------------- 可编程 API（测试 / 评审驱动） ----------------

  const bootPromise = boot();

  window.CartoAtlas = {
    ready: bootPromise,
    open: (focusRr) => openWorkspace(focusRr),
    close: closeWorkspace,
    getDoc: () => ui.doc,
    getState: () => ({
      direction: ui.direction, waterLevelM: ui.waterM,
      overlayVisible: ui.overlayVisible, pickMode: ui.pickMode, source: ui.source,
      workspaceOpen: WORKSPACE && !WORKSPACE.classList.contains('hidden'),
    }),
    setDirection,
    setWaterLevel: (idOrM) => {
      if (typeof idOrM === 'number') { ui.waterM = idOrM; onWaterSlider(String(idOrM)); renderTab(); if (!WORKSPACE.classList.contains('hidden')) renderWorkspace(); }
      else setWaterPreset(idOrM);
    },
    selectStation,
    addNearestReroute: doAddNearest,
    addRerouteAt: doAddAt,
    fixGuidance: doFixGuidance,
    complete: doComplete,
    planSheets: doPlanSheets,
    saveAs: doSaveAs,
    loadFileText,
    loadHandover,
    loadFinal,
    loadDoc,
    resetCheckpoint,
    openSheets,
    closeSheets,
    setOverlayVisible: (v) => { ui.overlayVisible = !!v; const cb = $('#atlas-layer-check'); if (cb) cb.checked = ui.overlayVisible; refreshCanvasOverlay(); },
  };

  window.AtlasCanvasHook = { collect: collectCanvasOverlay };
})();
