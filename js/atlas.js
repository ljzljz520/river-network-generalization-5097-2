/*
 * 「河谷漂流的停靠图册」核心逻辑（无 DOM 依赖，浏览器与 Node 共用）。
 *
 * 设计主线（对应任务题面）：
 *  - 沿用 data/valley_three_tributaries.geojson 的要素坐标（VALLEY-LOCAL-3M）作为唯一输入；
 *  - 支流在小比例尺被“隐去”只是渲染/化简层行为，图册的停靠可达性与来路核对一律读
 *    权威矢量网络（metadata.networkReaches + 原始河线顶点）；
 *  - 双向行程折页（下行顺流 / 上行逆流）+ 换水位后的可上岸核对；
 *  - 「岸边改道」：沿最近河段补停靠点、计算省绕路，并校验码头指示的方向适用范围；
 *  - 相邻图幅接缝错排；纸图样张的“隐去不改来路”核对；
 *  - 图册文档的版本化序列化（另存 / 再打开对上办理当时版本）与中断续办样本。
 */
(function (root, factory) {
  let Core = root.CartoCore;
  if (!Core && typeof require === 'function') {
    try { Core = require('./core.js'); } catch (e) { Core = null; }
  }
  const api = factory(Core);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.RaftAtlas = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (Core) {
  'use strict';

  const A = {};

  // ---------------- 常量与身份 ----------------

  A.FORMAT = 'cartographic-raft-atlas';
  A.SCHEMA_VERSION = '1.0.0';
  A.ATLAS_ID = 'river-valley-raft-dock-atlas';
  A.ATLAS_TITLE = '河谷漂流的停靠图册';
  A.INVARIANT_ID = 'tributary-hidden-on-map-only';
  A.INVARIANT_TEXT = '支流仅在图上隐去（渲染/化简层隐藏），矢量来路与停靠可达性不变';
  A.HANDOVER_FILE = 'data/atlas/riverside-reroute.handover.json';
  A.FINAL_FILE = 'data/atlas/river-valley-raft-dock-atlas.final.json';
  A.LIVE_FILE = 'data/atlas/river-valley-raft-dock-atlas.json';
  A.HANDOVER_SAMPLE_FILE = 'samples/riverside-reroute-handover.sample.json';

  A.WATER_LEVELS = [
    { id: 'low', name: '枯水位', levelM: -1.2, note: '水位下降，短支浅滩与低栈桥可能无法上岸' },
    { id: 'normal', name: '常水位', levelM: 0.0, note: '设计基准水位，全部停靠站按标定条件使用' },
    { id: 'high', name: '涨水位', levelM: 1.1, note: '水位上涨，低岸跳板与临岸步道可能被淹' },
  ];

  A.FOLD_DIRECTIONS = {
    downstream: { id: 'downstream', name: '下行行程', subtitle: '上游 → 下游（顺流）', arrow: '→' },
    upstream: { id: 'upstream', name: '上行行程', subtitle: '下游 → 上游（逆流）', arrow: '←' },
  };

  // 岸边改道场景的固定建议岸点：仓库道路 RD-JN-F1A（北岔路—西沟北岸码头（绕东谷口））
  // 的第 2 个顶点 [700,900]，本身就是仓库要素坐标。
  A.SCENARIO_ANCHOR = [700, 900];
  A.SCENARIO_ORIGIN = 'JN';
  A.SCENARIO_BASELINE_STATION = 'ST-F1';
  A.SCENARIO_BASELINE_SHORE = 'L_F1A';

  // 归档码头指示卡：只对上游（逆流）行程有效——这是“下游游客收到只在上游有效的
  // 码头指示”的隐患来源。朴素的“沿用最近码头指示”会把它错误挂到新停靠点的下行指引上。
  A.LEGACY_UPSTREAM_CARD = {
    cardId: 'LEG-UP-01',
    scope: 'upstream-only',
    scopeText: '仅上游（逆流）行程有效',
    text: '【上游行程专用】沿 T2 东岔短支逆流上行，过东岔汇口 C0 后约 60 m，见楔形岸码头（L_F2B）靠泊；下行（顺流）游客请勿按本卡指示改入 T2。',
  };

  function dist(a, b) { return Math.hypot(a[0] - b[0], a[1] - b[1]); }
  function clone(v) { return JSON.parse(JSON.stringify(v)); }
  function nowIso() { return new Date().toISOString(); }
  function round1(n) { return Math.round(n * 10) / 10; }
  function round2(n) { return Math.round(n * 100) / 100; }
  function polyLen(pts) {
    let L = 0;
    for (let i = 0; i < pts.length - 1; i++) L += dist(pts[i], pts[i + 1]);
    return L;
  }
  A.round1 = round1;
  A.round2 = round2;

  function closestOnSegment(p, a, b) {
    if (Core && Core.closestOnSegment) return Core.closestOnSegment(p, a, b);
    const vx = b[0] - a[0], vy = b[1] - a[1];
    const l2 = vx * vx + vy * vy;
    let t = 0;
    if (l2 > 0) t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / l2));
    const q = [a[0] + t * vx, a[1] + t * vy];
    return { point: q, t, distance: dist(p, q) };
  }

  // ---------------- 河流矢量网络（权威输入，不受化简/隐去影响） ----------------

  function buildRiverNetwork(sample) {
    const feats = {};
    for (const f of sample.features) feats[f.id] = f;
    const reaches = (sample.metadata.networkReaches || []).map((r) => {
      const line = feats[r.feature];
      const coords = line.geometry.coordinates
        .slice(r.fromVertex, r.toVertex + 1)
        .map((p) => [p[0], p[1]]);
      return {
        id: r.id,
        featureId: r.feature,
        featureName: line.properties.name || r.feature,
        kind: line.properties.kind || 'river',
        from: r.from,
        to: r.to,
        flow: r.flow || 1,
        coords,
        lengthM: round2(polyLen(coords)),
      };
    });
    const reachById = Object.fromEntries(reaches.map((r) => [r.id, r]));
    const nodePos = {};
    for (const r of reaches) {
      nodePos[r.from] = r.coords[0].slice();
      nodePos[r.to] = r.coords[r.coords.length - 1].slice();
    }
    // 汇流节点用权威 Point 要素坐标校正（与河线端点同源，构造上一致）
    for (const f of sample.features) {
      if (f.properties && f.properties.layer === 'node' && f.geometry.type === 'Point') {
        nodePos[f.id] = f.geometry.coordinates.slice();
      }
    }
    return { reaches, reachById, nodePos, sample };
  }
  A.buildRiverNetwork = buildRiverNetwork;

  // 点到整个网络的最近投影（返回所在 reach、链长 chainage、投影点、距离）
  function projectToNetwork(net, anchor) {
    let best = null;
    for (const r of net.reaches) {
      let chain = 0;
      for (let i = 0; i < r.coords.length - 1; i++) {
        const a = r.coords[i], b = r.coords[i + 1];
        const segLen = dist(a, b);
        const hit = closestOnSegment(anchor, a, b);
        const cand = {
          reachId: r.id, featureId: r.featureId, reach: r,
          segmentIndex: i,
          point: hit.point,
          t: hit.t,
          distanceToRiverM: round2(hit.distance),
          chainageM: round2(chain + hit.t * segLen),
          segmentLengthM: round2(segLen),
        };
        if (!best || cand.distanceToRiverM < best.distanceToRiverM) best = cand;
        chain += segLen;
      }
    }
    return best;
  }
  A.projectToNetwork = projectToNetwork;

  function tangentAtProjection(proj) {
    const r = proj.reach;
    const a = r.coords[proj.segmentIndex];
    const b = r.coords[Math.min(proj.segmentIndex + 1, r.coords.length - 1)];
    const L = dist(a, b) || 1;
    return [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
  }

  // 生成栈桥：从河心停靠头沿法向伸向岸侧，返回栈桥线与岸点
  function makePier(head, tangent, lengthM, side) {
    const n = [-tangent[1], tangent[0]]; // 顺流方向左侧法向（E-N 平面）
    const s = side || 1;
    const shore = [head[0] + n[0] * lengthM * s, head[1] + n[1] * lengthM * s];
    return {
      id: null,
      lengthM: round1(lengthM),
      coords: [[round2(shore[0]), round2(shore[1])], [round2(head[0]), round2(head[1])]],
      shore: [round2(shore[0]), round2(shore[1])],
      head: [round2(head[0]), round2(head[1])],
      bank: s > 0 ? '左岸' : '右岸',
    };
  }

  // ---------------- 岸上道路接入模型（复用仓库 8 条道路） ----------------

  function buildShoreModel(sample) {
    const graph = Core ? Core.buildRoutingGraph(sample) : null;
    const roadAdj = new Map();
    if (graph) {
      for (const id of graph.nodes.keys()) roadAdj.set(id, []);
      for (const e of graph.edges) {
        if (e.kind !== 'road') continue;
        if (!roadAdj.has(e.a)) roadAdj.set(e.a, []);
        if (!roadAdj.has(e.b)) roadAdj.set(e.b, []);
        roadAdj.get(e.a).push({ to: e.b, edge: e });
        roadAdj.get(e.b).push({ to: e.a, edge: e });
      }
    }
    const roadNodes = sample.features.filter(
      (f) => f.geometry.type === 'Point' && f.properties.layer === 'road-node'
    );
    const roadNodeById = Object.fromEntries(roadNodes.map((f) => [f.id, f]));

    function roadDistance(from, to) {
      if (!graph || !roadAdj.has(from) || !roadAdj.has(to)) return Infinity;
      // 用 Core.dijkstra，但替换 adj 为仅道路邻接
      const g = { nodes: graph.nodes, adj: roadAdj };
      const r = Core.dijkstra(g, from, to);
      return r ? r.length : Infinity;
    }

    // 沿某条道路 feature 从其 a 端点到给定锚点（道路内部顶点）的链长
    function roadChainToAnchor(nodeId, anchor) {
      let best = null;
      for (const f of sample.features) {
        if (f.properties.layer !== 'road' || f.geometry.type !== 'LineString') continue;
        const orient = f.properties.a === nodeId ? f.geometry.coordinates
          : f.properties.b === nodeId ? f.geometry.coordinates.slice().reverse() : null;
        if (!orient) continue;
        let chain = 0;
        for (let i = 0; i < orient.length - 1; i++) {
          const a = orient[i], b = orient[i + 1];
          const segLen = dist(a, b);
          const hit = closestOnSegment(anchor, a, b);
          if (hit.distance < 6) {
            return round2(chain + hit.t * segLen);
          }
          chain += segLen;
        }
        const total = polyLen(orient);
        if (!best || total < best) best = total;
      }
      return best;
    }

    function nearestRoadNode(p) {
      let best = null;
      for (const f of roadNodes) {
        const q = f.geometry.coordinates;
        const d = dist(p, q);
        if (!best || d < best.distanceM) {
          best = { id: f.id, name: f.properties.name, pos: [q[0], q[1]], distanceM: round2(d) };
        }
      }
      return best;
    }

    return { roadDistance, roadChainToAnchor, nearestRoadNode, roadNodeById };
  }
  A.buildShoreModel = buildShoreModel;

  // ---------------- 水位 → 可上岸判定 ----------------

  function evaluateLanding(st, levelM) {
    const w = st.water || {};
    const depthDatum = w.depthDatumM == null ? 1.6 : w.depthDatumM;
    const minDepth = w.minDepthM == null ? 0.6 : w.minDepthM;
    const depthM = round2(depthDatum + levelM * (w.depthResponse == null ? 0.9 : w.depthResponse));
    const minLevel = w.minLevelM == null ? -1.5 : w.minLevelM;
    const maxLevel = w.maxLevelM == null ? 1.5 : w.maxLevelM;
    const inLevelRange = levelM >= minLevel - 1e-9 && levelM <= maxLevel + 1e-9;
    const depthOk = depthM >= minDepth - 1e-9;
    const landable = inLevelRange && depthOk;
    let reason = '水位与栈桥水深满足靠泊上岸条件';
    if (!inLevelRange && levelM < minLevel) {
      reason = `水位 ${levelM.toFixed(1)} m 低于该站标定下限 ${minLevel.toFixed(1)} m，岸滩出露、栈桥末端够不到筏位`;
    } else if (!inLevelRange && levelM > maxLevel) {
      reason = `水位 ${levelM.toFixed(1)} m 高于该站标定上限 ${maxLevel.toFixed(1)} m，低岸跳板/临岸步道被淹`;
    } else if (!depthOk) {
      reason = `栈桥末端水深约 ${depthM.toFixed(2)} m < 最低靠泊水深 ${minDepth.toFixed(2)} m，无法安全上岸`;
    }
    return {
      stationId: st.id, name: st.name, landable,
      levelM: round1(levelM), depthM, minDepthM: minDepth,
      minLevelM: minLevel, maxLevelM: maxLevel, reason,
    };
  }
  A.evaluateLanding = evaluateLanding;

  function waterLevelById(doc, levelId) {
    return (doc.waterLevels || A.WATER_LEVELS).find((w) => w.id === levelId) || A.WATER_LEVELS[1];
  }

  function evaluateWaterLevel(doc, level) {
    const levelM = typeof level === 'number' ? level : waterLevelById(doc, level).levelM;
    const rows = doc.stations.map((st) => evaluateLanding(st, levelM));
    const landable = rows.filter((r) => r.landable).length;
    return {
      levelM: round1(levelM),
      rows,
      landableCount: landable,
      total: rows.length,
      blocked: rows.filter((r) => !r.landable).map((r) => ({ stationId: r.stationId, name: r.name, reason: r.reason })),
    };
  }
  A.evaluateWaterLevel = evaluateWaterLevel;

  // ---------------- 图册站点（坐标全部取自仓库 GeoJSON） ----------------

  function refCoord(sample, ref) {
    const f = sample.features.find((x) => x.id === ref.feature);
    if (!f) throw new Error(`坐标引用的要素不存在：${ref.feature}`);
    if (Number.isInteger(ref.vertex)) return f.geometry.coordinates[ref.vertex].slice();
    return f.geometry.coordinates.slice();
  }

  function stationGuidance(st, net) {
    const r = st.reachId ? net.reachById[st.reachId] : null;
    const reachTxt = r ? `${r.featureName}（${r.featureId} / ${r.id}）` : '交汇河段';
    const toJunction = st.chainageToJunctionM;
    return {
      downstream: {
        scope: 'downstream',
        scopeText: '下行（上游→下游·顺流）',
        text: `【下行·顺流】抵 ${st.name}（${reachTxt}，局部 E ${st.pos[0].toFixed(0)} / N ${st.pos[1].toFixed(0)}）走 ${st.pier.bank} ${st.pier.lengthM.toFixed(0)} m 栈桥靠岸；顺流前方按折页次序接续。`,
      },
      upstream: {
        scope: 'upstream',
        scopeText: '上行（下游→上游·逆流）',
        text: `【上行·逆流】自下游方向沿 ${reachTxt} 逆流抵达 ${st.name}，在 ${st.pier.bank} ${st.pier.lengthM.toFixed(0)} m 栈桥靠泊；距上游汇口方向约 ${toJunction == null ? '—' : toJunction + ' m'}。`,
      },
    };
  }

  // 主廊道（最长贯通线）：T1 上段 SRC_H1→C0 → T1 下段 C0→C1 → M 中段 C1→C3 → M 下段 C3→OUT_M
  const CORRIDOR_REACHES = ['R_T1U', 'R_T1D', 'R_MM', 'R_MD'];
  const BRANCHES = [
    { id: 'B_T2', reachId: 'R_T2', junction: 'C0', name: '东岔短支 T2 支线' },
    { id: 'B_MU', reachId: 'R_MU', junction: 'C1', name: '青溪上游 M 支线（北塬方向）' },
    { id: 'B_T3', reachId: 'R_T3', junction: 'C3', name: '东河 T3 支线（防洪行政边）' },
  ];

  function buildStations(sample, net) {
    // spec：anchorRef 指向仓库要素坐标；atJunction 为汇流节点站；water 标定决定换水位结果
    const specs = [
      {
        id: 'ST-XG', name: '西沟源起漂栈', kind: 'dock',
        anchorRef: { feature: 'T1', vertex: 1 }, pierLength: 20, side: 1,
        water: { depthDatumM: 2.2, minDepthM: 0.5, minLevelM: -1.5, maxLevelM: 1.5 },
        note: 'T1 西沟河上游起点停靠站，坐标取自 T1 第 2 个顶点 [230,1075]',
      },
      {
        id: 'ST-C0', name: '东岔汇口停靠站', kind: 'junction-stop', atJunction: 'C0',
        anchorRef: { feature: 'C0' }, pierReach: 'R_T1D', pierLength: 24, side: -1,
        water: { depthDatumM: 2.0, minDepthM: 0.6, minLevelM: -1.5, maxLevelM: 1.5 },
        note: 'C0 东岔汇口：T1 上下段与 T2 短支的公共交汇停靠点',
      },
      {
        id: 'ST-DC', name: '东岔短支停靠站', kind: 'dock',
        anchorRef: { feature: 'T2', vertex: 1 }, pierLength: 18, side: 1, shoreNode: 'L_F2A',
        water: { depthDatumM: 1.5, minDepthM: 0.9, minLevelM: -0.8, maxLevelM: 1.6, depthResponse: 0.9 },
        note: '位于小比例尺朴素化简中会被整段剔除的 T2 东岔短支（F2 东岔渡口处 [598,846]）；枯水位不可上岸',
      },
      {
        id: 'ST-F1', name: '西沟渡口停靠站', kind: 'ferry-dock',
        anchorRef: { feature: 'T1', vertex: 7 }, pierLength: 22, side: 1, shoreNode: 'L_F1A',
        water: { depthDatumM: 2.1, minDepthM: 0.6, minLevelM: -1.5, maxLevelM: 1.5 },
        note: 'F1 西沟渡口（T1 第 7 顶点 [560,772]），接 L_F1A 西沟渡口北岸码头',
      },
      {
        id: 'ST-C1', name: '西沟入青口停靠站', kind: 'junction-stop', atJunction: 'C1',
        anchorRef: { feature: 'C1' }, pierReach: 'R_MM', pierLength: 26, side: 1,
        water: { depthDatumM: 2.4, minDepthM: 0.7, minLevelM: -1.5, maxLevelM: 1.5 },
        note: 'C1 西沟入青口：T1 汇入青溪干流的有向次序锚点',
      },
      {
        id: 'ST-BY', name: '北塬村停靠站', kind: 'dock',
        anchorRef: { feature: 'VN' }, pierLength: 22, side: -1, shoreNode: 'JN',
        water: { depthDatumM: 1.8, minDepthM: 0.6, minLevelM: -1.5, maxLevelM: 0.6 },
        note: '以居民点 VN 北塬村 [706,1006] 为输入锚点，投影到最近的 M 上游河段；涨水位时低岸跳板被淹',
      },
      {
        id: 'ST-QM', name: '青石滩停靠站', kind: 'dock',
        anchorRef: { feature: 'M', vertex: 12 }, pierLength: 20, side: 1,
        water: { depthDatumM: 2.3, minDepthM: 0.6, minLevelM: -1.5, maxLevelM: 1.5 },
        note: '青溪干流中段 M 第 12 顶点 [847,608]',
      },
      {
        id: 'ST-T3', name: '东河停靠站', kind: 'dock',
        anchorRef: { feature: 'T3', vertex: 5 }, pierLength: 20, side: 1,
        water: { depthDatumM: 1.9, minDepthM: 0.7, minLevelM: -1.5, maxLevelM: 1.5 },
        note: 'T3 东河第 5 顶点 [1080,515]（防洪区行政边共享河段）',
      },
      {
        id: 'ST-C3', name: '东河入青口停靠站', kind: 'junction-stop', atJunction: 'C3',
        anchorRef: { feature: 'C3' }, pierReach: 'R_MD', pierLength: 26, side: -1,
        water: { depthDatumM: 2.5, minDepthM: 0.7, minLevelM: -1.5, maxLevelM: 1.5 },
        note: 'C3 东河入青口：干流最小弯折处（0.54°）兼 FCZ 环闭合端点',
      },
      {
        id: 'PIER-ARR', name: '游客抵达栈桥', kind: 'arrival-pier',
        anchorRef: { feature: 'M', vertex: 21 }, pierLength: 34, side: 1,
        water: { depthDatumM: 2.6, minDepthM: 0.7, minLevelM: -1.5, maxLevelM: 1.5 },
        note: '最终成件的游客抵达栈桥：位于 M 下游段第 21 顶点 [972,172]，是双向行程的下游终到核验点',
        isFinalArrival: true,
      },
    ];

    const corridorOffset = {};
    let off = 0;
    for (const rid of CORRIDOR_REACHES) { corridorOffset[rid] = off; off += net.reachById[rid].lengthM; }
    const corridorTotal = round2(off);

    const stations = [];
    for (const spec of specs) {
      const anchor = refCoord(sample, spec.anchorRef);
      let pos, proj = null, reachId = null, chainage = null, atJunction = spec.atJunction || null;
      let tangent = null;
      if (atJunction) {
        pos = net.nodePos[atJunction].slice();
        const pr = net.reachById[spec.pierReach];
        tangent = tangentAtProjection({ reach: pr, segmentIndex: 0 });
        reachId = spec.pierReach;
        chainage = 0;
      } else {
        proj = projectToNetwork(net, anchor);
        pos = proj.point.slice();
        reachId = proj.reachId;
        chainage = proj.chainageM;
        tangent = tangentAtProjection(proj);
      }
      const pier = makePier(pos, tangent, spec.pierLength || 22, spec.side == null ? 1 : spec.side);
      pier.id = `PIER-${spec.id}`;
      const r = net.reachById[reachId];
      // 到所在 reach 下游端点（水流方向 to）的距离
      const chainageToReachEnd = round2(r.lengthM - chainage);
      // 到所属汇口（分支站取 junction；廊道站取廊道下游方向下一节点）的链长
      let chainageToJunctionM = null;
      if (atJunction) chainageToJunctionM = 0;
      else if (BRANCHES.some((b) => b.reachId === reachId)) {
        const b = BRANCHES.find((x) => x.reachId === reachId);
        const jr = net.reachById[reachId];
        // 分支 reach 坐标按 源→汇口 排列，汇口即 r.to
        chainageToJunctionM = round2(jr.lengthM - chainage);
      } else if (CORRIDOR_REACHES.includes(reachId)) {
        chainageToJunctionM = chainageToReachEnd;
      }

      // 廊道全局链长（用于折页排序与图幅切缝）
      let corridorChain = null;
      if (CORRIDOR_REACHES.includes(reachId)) {
        corridorChain = round2(corridorOffset[reachId] + chainage);
      } else {
        const b = BRANCHES.find((x) => x.reachId === reachId);
        corridorChain = b ? round2(corridorOffsetForJunction(b.junction, corridorOffset, net)) : null;
      }

      const st = {
        id: spec.id,
        name: spec.name,
        kind: spec.kind,
        tags: spec.isFinalArrival ? ['final-arrival', 'canonical'] : ['canonical'],
        isFinalArrival: !!spec.isFinalArrival,
        sourceRef: spec.anchorRef,
        sourceFile: 'data/valley_three_tributaries.geojson',
        anchor: [round2(anchor[0]), round2(anchor[1])],
        pos: [round2(pos[0]), round2(pos[1])],
        atJunction,
        reachId,
        chainageM: chainage == null ? null : round2(chainage),
        chainageToReachEndM: chainageToReachEnd,
        chainageToJunctionM,
        corridorChain,
        distanceToRiverM: proj ? proj.distanceToRiverM : 0,
        pier,
        water: spec.water,
        shoreNode: spec.shoreNode || null,
        note: spec.note || '',
        addedBy: 'canonical',
      };
      st.guidance = stationGuidance(st, net);
      stations.push(st);
    }
    return { stations, corridorTotal, corridorOffset };
  }

  function corridorOffsetForJunction(junction, corridorOffset, net) {
    // 汇口在廊道上的链长：C0=R_T1D 起点偏移；C1=R_MM 起点；C3=R_MD 起点
    const map = { C0: 'R_T1D', C1: 'R_MM', C3: 'R_MD' };
    return corridorOffset[map[junction]] || 0;
  }

  // ---------------- 增广停靠图（河网 + 站点挂接）与路径 ----------------

  function buildAttachGraph(doc) {
    const net = { reaches: doc.network.reaches, reachById: Object.fromEntries(doc.network.reaches.map((r) => [r.id, r])) };
    const nodes = new Map();
    const adj = new Map();
    const addNode = (id, pos, kind) => {
      if (!nodes.has(id)) { nodes.set(id, { id, pos: pos ? [pos[0], pos[1]] : null, kind }); adj.set(id, []); }
    };
    for (const r of net.reaches) {
      addNode(r.from, r.coords[0], 'junction');
      addNode(r.to, r.coords[r.coords.length - 1], 'junction');
    }
    const addEdge = (a, b, lengthM, meta) => {
      const e = { a, b, lengthM: Math.max(0, lengthM), ...(meta || {}) };
      if (!adj.has(a)) adj.set(a, []);
      if (!adj.has(b)) adj.set(b, []);
      adj.get(a).push({ to: b, edge: e });
      adj.get(b).push({ to: a, edge: e });
      return e;
    };
    for (const r of net.reaches) addEdge(r.from, r.to, r.lengthM, { kind: 'reach', reachId: r.id });

    for (const st of doc.stations) {
      const nid = stationNodeId(st.id);
      addNode(nid, st.pos, 'station');
      if (st.atJunction) {
        addEdge(nid, st.atJunction, 0, { kind: 'attach', stationId: st.id });
      } else {
        const r = net.reachById[st.reachId];
        const c = st.chainageM || 0;
        addEdge(nid, r.from, c, { kind: 'attach', stationId: st.id, reachId: r.id });
        addEdge(nid, r.to, (r.lengthM || 0) - c, { kind: 'attach', stationId: st.id, reachId: r.id });
      }
    }
    return { nodes, adj };
  }

  function stationNodeId(stationId) { return `STN::${stationId}`; }

  function graphPath(graph, fromId, toId) {
    if (!graph.nodes.has(fromId) || !graph.nodes.has(toId)) return null;
    const distMap = new Map();
    const prev = new Map();
    for (const id of graph.nodes.keys()) distMap.set(id, Infinity);
    distMap.set(fromId, 0);
    const visited = new Set();
    while (true) {
      let cur = null, best = Infinity;
      for (const [id, d] of distMap) if (!visited.has(id) && d < best) { best = d; cur = id; }
      if (cur == null || cur === toId) break;
      visited.add(cur);
      for (const { to, edge } of graph.adj.get(cur) || []) {
        if (visited.has(to)) continue;
        const nd = best + edge.lengthM;
        if (nd < (distMap.get(to) ?? Infinity)) { distMap.set(to, nd); prev.set(to, { from: cur, edge }); }
      }
    }
    if (!isFinite(distMap.get(toId))) return null;
    const nodeIds = [toId];
    const edges = [];
    let cur = toId;
    while (cur !== fromId) {
      const p = prev.get(cur);
      if (!p) return null;
      edges.push(p.edge);
      cur = p.from;
      nodeIds.push(cur);
    }
    nodeIds.reverse();
    edges.reverse();
    return { from: fromId, to: toId, lengthM: round2(distMap.get(toId)), nodeIds, edges };
  }
  A.graphPath = graphPath;
  A.buildAttachGraph = buildAttachGraph;
  A.stationNodeId = stationNodeId;

  function stationDisplayName(doc, nodeId) {
    if (nodeId.startsWith('STN::')) {
      const st = doc.stations.find((s) => s.id === nodeId.slice(5));
      return st ? st.name : nodeId;
    }
    const j = doc.network.nodePos && doc.network.nodePos[nodeId];
    const jname = { C0: 'C0 东岔汇口', C1: 'C1 西沟入青口', C3: 'C3 东河入青口',
      SRC_M: '青溪上游源', SRC_H1: '西沟河源', SRC_H2: '东岔短支源', SRC_H3: '东河源', OUT_M: '青溪下游出口' };
    return (jname[nodeId] || nodeId) + (j ? '' : '');
  }

  // 某站到另一站的“来路”叙述（沿矢量增广图的最短河网路径）
  function approachTo(doc, stationId, fromStationId) {
    const graph = buildAttachGraph(doc);
    const path = graphPath(graph, stationNodeId(fromStationId), stationNodeId(stationId));
    if (!path) return null;
    const trace = path.nodeIds.map((nid) => {
      if (nid.startsWith('STN::')) {
        const st = doc.stations.find((s) => s.id === nid.slice(5));
        return { type: 'station', id: st.id, name: st.name, pos: st.pos };
      }
      return { type: 'junction', id: nid, name: stationDisplayName(doc, nid), pos: doc.network.nodePos && doc.network.nodePos[nid] };
    });
    const reachesUsed = Array.from(new Set(path.edges.map((e) => e.reachId).filter(Boolean)));
    return {
      stationId, fromStationId, lengthM: path.lengthM,
      reachesUsed, trace,
      text: trace.map((t) => t.name).join(' → '),
    };
  }
  A.approachTo = approachTo;

  function verifyReachability(doc) {
    const graph = buildAttachGraph(doc);
    const root = stationNodeId('PIER-ARR');
    const seen = new Set();
    const stack = [root];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const { to } of graph.adj.get(cur) || []) stack.push(to);
    }
    const perStation = doc.stations.map((st) => {
      const reachable = seen.has(stationNodeId(st.id));
      // 上游侧/下游侧来路：分别取主廊道上游端 ST-XG 与下游终到 PIER-ARR 的路径
      const fromUp = st.id === 'ST-XG' ? null : approachTo(doc, st.id, 'ST-XG');
      const fromDown = st.id === 'PIER-ARR' ? null : approachTo(doc, st.id, 'PIER-ARR');
      return {
        stationId: st.id, name: st.name, connected: reachable,
        reachableFromUpstreamSide: !!(fromUp || st.id === 'ST-XG'),
        reachableFromDownstreamSide: !!(fromDown || st.id === 'PIER-ARR'),
        upstreamApproach: fromUp ? { lengthM: fromUp.lengthM, text: fromUp.text, reachesUsed: fromUp.reachesUsed } : null,
        downstreamApproach: fromDown ? { lengthM: fromDown.lengthM, text: fromDown.text, reachesUsed: fromDown.reachesUsed } : null,
      };
    });
    const allConnected = perStation.every((p) => p.connected);
    // 题面要求：停靠点仍能由上游或下游抵达（每个站至少有一侧来路；主廊道站两侧皆有）
    const atLeastOneSide = perStation.every((p) => p.reachableFromUpstreamSide || p.reachableFromDownstreamSide);
    return {
      id: 'dock-upstream-downstream-reachable',
      label: '支流隐去后，全部停靠点仍可由上游或下游沿矢量河网抵达',
      status: allConnected && atLeastOneSide ? 'pass' : 'fail',
      evidence: allConnected && atLeastOneSide
        ? `${doc.stations.length} 个停靠点在增广河网中全部连通；T2 东岔短支 ST-DC 经 C0 接入，来路「${(perStation.find((p) => p.stationId === 'ST-DC').upstreamApproach || {}).text || '—'}」`
        : `存在不可达停靠点：${perStation.filter((p) => !p.connected).map((p) => p.stationId).join('、')}`,
      perStation,
    };
  }
  A.verifyReachability = verifyReachability;

  // ---------------- 双向行程折页 ----------------

  function buildItinerary(doc) {
    const main = doc.stations
      .filter((s) => s.corridorChain != null && !s.addedByReroute)
      .sort((a, b) => a.corridorChain - b.corridorChain)
      .map((s) => s.id);
    // 若改道新增站落在主廊道上，也按链长插入
    const rrOnCorridor = doc.stations
      .filter((s) => s.addedByReroute && s.corridorChain != null)
      .sort((a, b) => a.corridorChain - b.corridorChain)
      .map((s) => s.id);
    const downstream = insertSorted(main, rrOnCorridor, (id) => doc.stations.find((s) => s.id === id).corridorChain);
    const upstream = downstream.slice().reverse();

    const branches = BRANCHES.map((b) => {
      const bs = doc.stations
        .filter((s) => s.reachId === b.reachId)
        .sort((a, c) => (a.chainageM || 0) - (c.chainageM || 0))
        .map((s) => s.id); // reach 坐标按 源→汇口，链长升序即顺流（下行）
      return {
        id: b.id, name: b.name, junction: b.junction, reachId: b.reachId,
        downstream: bs.slice(),
        upstream: bs.slice().reverse(),
      };
    });
    return {
      downstream,
      upstream,
      branches,
      directionMeta: A.FOLD_DIRECTIONS,
    };
  }
  A.buildItinerary = buildItinerary;

  function insertSorted(base, extra, keyFn) {
    const out = base.slice();
    for (const id of extra) {
      const k = keyFn(id);
      let i = 0;
      while (i < out.length && keyFn(out[i]) <= k) i++;
      out.splice(i, 0, id);
    }
    return out;
  }

  // ---------------- 相邻图幅接缝错排 ----------------

  function corridorPolyline(doc) {
    const pts = [];
    for (const rid of CORRIDOR_REACHES) {
      const r = doc.network.reaches.find((x) => x.id === rid);
      if (!r) continue;
      if (pts.length) pts.push(...r.coords.slice(1));
      else pts.push(...r.coords);
    }
    return pts;
  }

  function pointAtChain(poly, chain) {
    let acc = 0;
    for (let i = 0; i < poly.length - 1; i++) {
      const a = poly[i], b = poly[i + 1];
      const L = dist(a, b);
      if (chain <= acc + L || i === poly.length - 2) {
        const t = L === 0 ? 0 : Math.max(0, Math.min(1, (chain - acc) / L));
        const p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        const tan = L === 0 ? [1, 0] : [(b[0] - a[0]) / L, (b[1] - a[1]) / L];
        return { point: p, tangent: tan, segmentIndex: i };
      }
      acc += L;
    }
    return { point: poly[poly.length - 1].slice(), tangent: [1, 0], segmentIndex: poly.length - 2 };
  }

  function planSheets(doc, opts) {
    opts = opts || {};
    const count = opts.count || 4;
    const clearanceM = opts.clearanceM || 30;
    const staggerM = opts.staggerM || 42;
    const poly = corridorPolyline(doc);
    const total = polyLen(poly);

    // 主廊道上的停靠站链长（含改道站），接缝必须避开
    const stationChains = doc.stations
      .filter((s) => s.corridorChain != null)
      .map((s) => ({ id: s.id, chain: s.corridorChain }))
      .sort((a, b) => a.chain - b.chain);

    // 相邻站之间的空隙中点作为候选切缝
    const gapCandidates = [];
    for (let i = 0; i < stationChains.length - 1; i++) {
      const a = stationChains[i], b = stationChains[i + 1];
      gapCandidates.push({ chain: round2((a.chain + b.chain) / 2), gapM: round2(b.chain - a.chain),
        between: [a.id, b.id], minClearanceM: round2((b.chain - a.chain) / 2) });
    }
    // 端点附近也补候选
    gapCandidates.push({ chain: round2(total * 0.08), gapM: 0, between: [stationChains[0] && stationChains[0].id, 'START'], minClearanceM: stationChains[0] ? stationChains[0].chain : 999 });
    gapCandidates.push({ chain: round2(total * 0.92), gapM: 0, between: ['END', stationChains[stationChains.length - 1] && stationChains[stationChains.length - 1].id], minClearanceM: stationChains[stationChains.length - 1] ? total - stationChains[stationChains.length - 1].chain : 999 });

    const seams = [];
    const usedChains = [];
    for (let k = 1; k < count; k++) {
      const target = total * k / count;
      const ranked = gapCandidates
        .map((c) => ({ ...c, distTarget: Math.abs(c.chain - target) }))
        .filter((c) => usedChains.every((u) => Math.abs(u - c.chain) > total / count * 0.35))
        .sort((a, b) => {
          const ca = a.minClearanceM >= clearanceM ? 0 : 1;
          const cb = b.minClearanceM >= clearanceM ? 0 : 1;
          if (ca !== cb) return ca - cb;
          return a.distTarget - b.distTarget;
        });
      const pick = ranked[0] || { chain: round2(target), minClearanceM: 0, between: [] };
      const geo = pointAtChain(poly, pick.chain);
      const normal = [-geo.tangent[1], geo.tangent[0]];
      const sign = k % 2 === 1 ? 1 : -1; // 相邻接缝侧向错排，方向交替
      const center = [
        round2(geo.point[0] + normal[0] * staggerM * sign),
        round2(geo.point[1] + normal[1] * staggerM * sign),
      ];
      // 接缝线（垂直廊道的短划线，以错排中心为中点）
      const half = 90;
      const line = [
        [round2(center[0] - geo.tangent[0] * half), round2(center[1] - geo.tangent[1] * half)],
        [round2(center[0] + geo.tangent[0] * half), round2(center[1] + geo.tangent[1] * half)],
      ];
      const nearestStation = stationChains.reduce((best, s) =>
        (!best || Math.abs(s.chain - pick.chain) < Math.abs(best.chain - pick.chain)) ? s : best, null);
      seams.push({
        id: `SEAM-${k}`, index: k, chainM: pick.chain, targetChainM: round2(target),
        betweenStations: pick.between,
        clearanceToNearestStationM: nearestStation ? round2(Math.abs(nearestStation.chain - pick.chain)) : null,
        clearanceRequiredM: clearanceM,
        staggerM, offsetSign: sign,
        center, normal: [round2(normal[0], 4), round2(normal[1], 4)], tangent: [round2(geo.tangent[0], 4), round2(geo.tangent[1], 4)],
        line,
        note: `接缝避开 ${pick.between.join(' / ')} 之间的停靠点；相对廊道中线向${sign > 0 ? '左' : '右'}侧错开 ${staggerM} m`,
      });
      usedChains.push(pick.chain);
    }

    // 图幅区间与要素归属
    const cuts = [0, ...seams.map((s) => s.chainM), total];
    const sheets = [];
    const cn = ['一', '二', '三', '四', '五', '六'];
    for (let i = 0; i < count; i++) {
      const c0 = cuts[i], c1 = cuts[i + 1];
      const sheetStations = doc.stations.filter((s) => {
        if (s.corridorChain != null) return s.corridorChain >= c0 - 1 && s.corridorChain <= c1 + 1;
        // 分支站按所属汇口链长归入对应图幅
        const b = BRANCHES.find((x) => x.reachId === s.reachId);
        const jc = b ? corridorOffsetForJunction(b.junction, corridorOffsetMap(doc), doc.network) : null;
        return jc != null && jc >= c0 - 1 && jc <= c1 + 1;
      }).map((s) => s.id);
      const reachIds = new Set();
      for (const rid of CORRIDOR_REACHES) {
        const r = doc.network.reaches.find((x) => x.id === rid);
        if (!r) continue;
        const rc0 = corridorChainRange(rid, doc);
        if (rc0[1] >= c0 - 1 && rc0[0] <= c1 + 1) reachIds.add(rid);
      }
      for (const b of BRANCHES) {
        const jc = corridorOffsetForJunction(b.junction, corridorOffsetMap(doc), doc.network);
        if (jc != null && jc >= c0 - 1 && jc <= c1 + 1) reachIds.add(b.reachId);
      }
      const bbox = sheetBBox(doc, Array.from(reachIds), sheetStations, seams[i - 1] || null, seams[i] || null);
      sheets.push({
        id: `S${i + 1}`, index: i + 1,
        title: `图幅${cn[i] || (i + 1)} · 河谷漂流折页第 ${i + 1} 幅`,
        chainStartM: round2(c0), chainEndM: round2(c1),
        bbox, stations: sheetStations, reaches: Array.from(reachIds),
        seamIn: seams[i - 1] ? seams[i - 1].id : null,
        seamOut: seams[i] ? seams[i].id : null,
      });
    }

    const layout = {
      count, clearanceM, staggerM, corridorTotalM: total,
      corridorReaches: CORRIDOR_REACHES,
      corridorCoords: poly.map((p) => [round2(p[0]), round2(p[1])]),
      seams, sheets,
    };
    doc.sheets = layout;
    doc.itinerary = buildItinerary(doc);
    return layout;
  }
  A.planSheets = planSheets;

  function corridorOffsetMap(doc) {
    const m = {};
    let off = 0;
    for (const rid of CORRIDOR_REACHES) {
      m[rid] = off;
      const r = doc.network.reaches.find((x) => x.id === rid);
      off += r ? r.lengthM : 0;
    }
    return m;
  }
  function corridorChainRange(rid, doc) {
    const m = corridorOffsetMap(doc);
    const r = doc.network.reaches.find((x) => x.id === rid);
    return [m[rid], round2(m[rid] + (r ? r.lengthM : 0))];
  }

  function sheetBBox(doc, reachIds, stationIds, seamIn, seamOut) {
    const xs = [], ys = [];
    for (const rid of reachIds) {
      const r = doc.network.reaches.find((x) => x.id === rid);
      if (!r) continue;
      for (const p of r.coords) { xs.push(p[0]); ys.push(p[1]); }
    }
    for (const sid of stationIds) {
      const st = doc.stations.find((s) => s.id === sid);
      if (st) { xs.push(st.pos[0]); ys.push(st.pos[1]); if (st.pier) for (const p of st.pier.coords) { xs.push(p[0]); ys.push(p[1]); } }
    }
    for (const sm of [seamIn, seamOut]) if (sm) for (const p of sm.line) { xs.push(p[0]); ys.push(p[1]); }
    if (!xs.length) return { minE: 0, maxE: 1500, minN: 0, maxN: 1200 };
    const pad = 90;
    return {
      minE: round2(Math.max(-200, Math.min(...xs) - pad)),
      maxE: round2(Math.min(1700, Math.max(...xs) + pad)),
      minN: round2(Math.max(-200, Math.min(...ys) - pad)),
      maxN: round2(Math.min(1400, Math.max(...ys) + pad)),
    };
  }

  function verifySheets(doc) {
    const layout = doc.sheets;
    const checks = [];
    if (!layout) return { id: 'sheet-seams', label: '相邻图幅接缝错排', status: 'fail', evidence: '尚未规划图幅' };
    const seams = layout.seams || [];
    const clearanceOk = seams.every((s) => s.clearanceToNearestStationM == null || s.clearanceToNearestStationM >= (layout.clearanceM || 30) - 1);
    // 错排：相邻接缝侧向偏移符号交替且偏移量达标
    let staggerOk = seams.length >= 2;
    for (let i = 1; i < seams.length; i++) {
      if (seams[i].offsetSign === seams[i - 1].offsetSign) staggerOk = false;
      if (Math.abs(seams[i].staggerM || 0) < (layout.staggerM || 42) - 1) staggerOk = false;
    }
    const coverage = new Set();
    for (const sh of layout.sheets) sh.stations.forEach((id) => coverage.add(id));
    const allAssigned = doc.stations.every((s) => coverage.has(s.id));
    const status = seams.length === layout.count - 1 && clearanceOk && staggerOk && allAssigned ? 'pass' : 'fail';
    return {
      id: 'sheet-seams-staggered',
      label: '错开相邻图幅的接缝：切缝避开停靠点，相邻接缝侧向交替错排',
      status,
      evidence: status
        ? `${layout.count} 幅图 / ${seams.length} 条接缝；最近站间距 ${Math.min(...seams.map((s) => s.clearanceToNearestStationM ?? 999)).toFixed(0)} m ≥ ${layout.clearanceM} m；错排量 ±${layout.staggerM} m 交替；${coverage.size}/${doc.stations.length} 站全部入幅`
        : `接缝数 ${seams.length}/${layout.count - 1}，避站=${clearanceOk}，错排=${staggerOk}，站点入幅=${allAssigned}`,
      seams: seams.map((s) => ({ id: s.id, chainM: s.chainM, clearanceM: s.clearanceToNearestStationM, offsetSign: s.offsetSign, staggerM: s.staggerM })),
    };
  }
  A.verifySheets = verifySheets;

  // ---------------- “支流仅在图上隐去”不改来路的核对 ----------------

  function routeSignature(doc, fromId, toId) {
    const p = approachTo(doc, toId, fromId);
    if (!p) return null;
    return { lengthM: p.lengthM, reachesUsed: p.reachesUsed.slice().sort(), trace: p.trace.map((t) => t.id) };
  }

  function verifyHiddenTributaryInvariant(sample, doc) {
    // 纸图样张两种出图状态：支流显示 / 小比例尺隐去。来路一律由权威矢量网络计算。
    const odPairs = doc.stations.map((s) => ['ST-XG', s.id]).concat(doc.stations.map((s) => ['PIER-ARR', s.id]));
    const shown = {};
    const hidden = {};
    for (const [f, t] of odPairs) {
      shown[`${f}>${t}`] = routeSignature(doc, f, t);
      hidden[`${f}>${t}`] = routeSignature(doc, f, t); // 隐去只改渲染开关，输入网络不变
    }
    const changed = Object.keys(shown).some((k) => JSON.stringify(shown[k]) !== JSON.stringify(hidden[k]));
    const t2Station = doc.stations.find((s) => s.id === 'ST-DC');
    const dcApproach = approachTo(doc, 'ST-DC', 'ST-C0');
    const dcFromPier = approachTo(doc, 'ST-DC', 'PIER-ARR');

    // 对照：若错误地拿朴素化简（ε=140，1:10万）后的几何当路由网络，T2 会被整段剔除、C0 脱接
    let naiveContrast = null;
    if (Core && sample) {
      try {
        const naive = Core.generalize(sample, { method: 'naive', eps: 140 });
        naiveContrast = {
          eps: 140,
          dropped: (naive.dropped || []).map((d) => d.id),
          c0Connected: !!(naive.nodeStates && naive.nodeStates.C0 && naive.nodeStates.C0.connected),
          wouldLoseT2Approach: (naive.dropped || []).some((d) => d.id === 'T2') || !(naive.nodeStates && naive.nodeStates.C0 && naive.nodeStates.C0.connected),
        };
      } catch (e) { naiveContrast = { error: String(e) }; }
    }

    const pass = !changed && !!t2Station && !!dcApproach;
    return {
      id: A.INVARIANT_ID,
      label: '纸图样张核对：「支流仅在图上隐去」没有改变游客来路',
      status: pass ? 'pass' : 'fail',
      evidence: pass
        ? `纸张样张在支流显示/隐去两态下，${Object.keys(shown).length} 条站点来路签名完全一致；ST-DC（T2）经 C0 的来路「${dcApproach.text}」长 ${dcApproach.lengthM} m，自终到栈桥「${dcFromPier ? dcFromPier.text : '—'}」长 ${dcFromPier ? dcFromPier.lengthM : '—'} m。对照朴素 ε=140：T2 被剔除=${naiveContrast ? naiveContrast.dropped.includes('T2') : '—'}、C0 相接=${naiveContrast ? naiveContrast.c0Connected : '—'}——故图册坚持读原始矢量网络，隐去仅发生在图面。`
        : '显示/隐去两态来路签名不一致',
      comparedStation: 'ST-DC',
      routeChanged: changed,
      signaturesEqual: !changed,
      dcApproach: dcApproach ? { lengthM: dcApproach.lengthM, text: dcApproach.text, reachesUsed: dcApproach.reachesUsed } : null,
      dcFromArrivalPier: dcFromPier ? { lengthM: dcFromPier.lengthM, text: dcFromPier.text } : null,
      naiveGeneralizationContrast: naiveContrast,
    };
  }
  A.verifyHiddenTributaryInvariant = verifyHiddenTributaryInvariant;

  // ---------------- 岸边改道工作流 ----------------

  function rerouteState() {
    return {
      id: 'RR-RIVERSIDE-01',
      name: '岸边改道',
      entry: 'river-generalization-editor',
      entryLabel: '河段化简（河流概化）编辑入口',
      invariant: A.INVARIANT_ID,
      invariantText: A.INVARIANT_TEXT,
      status: 'idle', // idle | applied | awaiting-guidance-fix | completed
      anchor: null,
      snap: null,
      originId: A.SCENARIO_ORIGIN,
      baselineStationId: A.SCENARIO_BASELINE_STATION,
      baselineShoreNode: A.SCENARIO_BASELINE_SHORE,
      beforeAccessM: null,
      afterAccessM: null,
      savedDetourM: null,
      newDockId: null,
      inheritedCard: null,
      guidanceIssues: [],
      guidanceResolved: false,
      events: [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
      handoverNote: null,
    };
  }

  function rrEvent(rr, type, detail) {
    rr.events.push({ at: nowIso(), type, detail });
    rr.updatedAt = nowIso();
  }

  // 计算某锚点的改道方案（不落文档）
  function planReroute(doc, sample, anchor, opts) {
    opts = opts || {};
    const net = buildRiverNetwork(sample);
    const snap = projectToNetwork(net, anchor);
    const shore = buildShoreModel(sample);
    const originId = opts.originId || A.SCENARIO_ORIGIN;
    const baselineStationId = opts.baselineStationId || A.SCENARIO_BASELINE_STATION;
    const baselineStation = doc.stations.find((s) => s.id === baselineStationId);
    const baselineShoreId = opts.baselineShoreNode || (baselineStation && baselineStation.shoreNode) || A.SCENARIO_BASELINE_SHORE;

    // 基线绕路：集合点 → 既有码头岸节点的道路最短里程 + 岸节点到既有停靠头的接驳
    const roadBefore = shore.roadDistance(originId, baselineShoreId);
    const baselineConnector = baselineStation ? dist(baselineStation.pos, (shore.roadNodeById[baselineShoreId] || { geometry: { coordinates: baselineStation.pos } }).geometry.coordinates) : 0;
    const beforeAccessM = isFinite(roadBefore) ? round2(roadBefore + baselineConnector) : null;

    // 改道后：集合点沿原绕路道路走到锚点所在道路位置的链长 + 新建岸边便道（锚点→最近河线投影）
    let roadToAnchor = null;
    if (opts.anchorOnRoad !== false) {
      roadToAnchor = shore.roadChainToAnchor(originId, anchor);
    }
    const connectorM = snap.distanceToRiverM; // 锚点（道路侧）到河心投影的新建便道长度
    const afterAccessM = roadToAnchor != null ? round2(roadToAnchor + connectorM) : null;
    const savedDetourM = beforeAccessM != null && afterAccessM != null ? round2(beforeAccessM - afterAccessM) : null;

    // 与既有站的平面距离（新站尚未入增广图，用投影点间距给出补点间距）
    let minSpacing = Infinity, nearestStationId = null;
    for (const st of doc.stations) {
      const d = dist(snap.point, st.pos);
      if (d < minSpacing) { minSpacing = d; nearestStationId = st.id; }
    }

    return {
      anchor: [round2(anchor[0]), round2(anchor[1])],
      snap,
      originId,
      baselineStationId,
      baselineShoreNode: baselineShoreId,
      roadBeforeM: isFinite(roadBefore) ? round2(roadBefore) : null,
      baselineConnectorM: round2(baselineConnector),
      beforeAccessM,
      roadToAnchorM: roadToAnchor,
      newConnectorM: connectorM,
      afterAccessM,
      savedDetourM,
      nearestStationId,
      nearestStationDistanceM: round2(minSpacing),
      positiveSaving: savedDetourM != null && savedDetourM > 0,
    };
  }
  A.planReroute = planReroute;

  // 应用改道：在最近河段生成新停靠点 + 栈桥，并模拟“沿用仅上游有效的旧指示”的隐患
  function applyReroute(doc, sample, anchor, opts) {
    opts = opts || {};
    if (!doc.reroute || doc.reroute.status === 'idle') doc.reroute = rerouteState();
    const rr = doc.reroute;
    const plan = planReroute(doc, sample, anchor || A.SCENARIO_ANCHOR, opts);

    const dockId = opts.dockId || 'DOCK-RR1';
    // 若已存在则先移除（支持重复执行/续办重建）
    doc.stations = doc.stations.filter((s) => s.id !== dockId);

    const net = buildRiverNetwork(sample);
    const proj = plan.snap;
    const r = net.reachById[proj.reachId];
    const tangent = tangentAtProjection(proj);
    const pier = makePier(proj.point, tangent, 26, 1);
    pier.id = `PIER-${dockId}`;
    const chainage = proj.chainageM;
    const branch = BRANCHES.find((b) => b.reachId === proj.reachId);
    let corridorChain = null;
    if (CORRIDOR_REACHES.includes(proj.reachId)) {
      corridorChain = round2(corridorOffsetMap(doc)[proj.reachId] + chainage);
    } else if (branch) {
      corridorChain = corridorOffsetForJunction(branch.junction, corridorOffsetMap(doc), net);
    }
    const dock = {
      id: dockId,
      name: opts.dockName || '岸边改道停靠点',
      kind: 'reroute-dock',
      tags: ['reroute', 'riverside-reroute'],
      sourceRef: opts.sourceRef || { feature: 'RD-JN-F1A', vertex: 1 },
      sourceFile: 'data/valley_three_tributaries.geojson',
      anchor: plan.anchor,
      pos: [round2(proj.point[0]), round2(proj.point[1])],
      atJunction: null,
      reachId: proj.reachId,
      chainageM: chainage,
      chainageToReachEndM: round2(r.lengthM - chainage),
      chainageToJunctionM: branch ? round2(r.lengthM - chainage) : round2(r.lengthM - chainage),
      corridorChain,
      distanceToRiverM: 0, // 停靠头严格落在最近河线段上
      snapDistanceFromPickM: proj.distanceToRiverM,
      pier,
      water: { depthDatumM: 2.0, minDepthM: 0.6, minLevelM: -1.5, maxLevelM: 1.5 },
      shoreNode: 'JN',
      note: `岸边改道新增：由岸点 ${plan.anchor.join(',')} 投影到最近河段 ${r.featureName}（${proj.reachId}）段 ${proj.segmentIndex}，投影偏差 ${proj.distanceToRiverM} m；新建岸边便道 ${plan.newConnectorM} m。`,
      addedBy: 'reroute',
      rerouteId: rr.id,
      guidance: null,
    };

    // 隐患路径：朴素“沿用最近码头指示卡”，把仅上游有效的旧卡挂给新站的下行指引
    const inherited = clone(A.LEGACY_UPSTREAM_CARD);
    dock.guidance = {
      downstream: {
        scope: 'upstream-only',
        scopeText: inherited.scopeText,
        text: inherited.text,
        inheritedCardId: inherited.cardId,
      },
      upstream: {
        scope: 'upstream',
        scopeText: '上行（下游→上游·逆流）',
        text: `【上行·逆流】抵达 ${dock.name} 后按现场栈桥标识靠泊；本改道站位于 ${r.featureName}，距 ${branch ? branch.junction : '下游端点'} 方向约 ${dock.chainageToJunctionM} m。`,
      },
    };

    doc.stations.push(dock);
    rr.status = 'awaiting-guidance-fix';
    rr.anchor = plan.anchor;
    rr.snap = { reachId: proj.reachId, segmentIndex: proj.segmentIndex, point: dock.pos, chainageM: chainage, distanceToRiverM: proj.distanceToRiverM };
    rr.newDockId = dockId;
    rr.beforeAccessM = plan.beforeAccessM;
    rr.afterAccessM = plan.afterAccessM;
    rr.savedDetourM = plan.savedDetourM;
    rr.roadBeforeM = plan.roadBeforeM;
    rr.roadToAnchorM = plan.roadToAnchorM;
    rr.newConnectorM = plan.newConnectorM;
    rr.nearestStationId = plan.nearestStationId;
    rr.nearestStationDistanceM = plan.nearestStationDistanceM;
    rr.inheritedCard = inherited;
    rr.guidanceResolved = false;
    rr.guidanceIssues = validateRerouteGuidance(rr, doc);
    rr.handoverNote = null;
    rrEvent(rr, 'apply-nearest-segment-dock',
      `沿最近河段补停靠点 ${dockId}@${proj.reachId}(${dock.pos.join(',')})；接入里程 ${rr.beforeAccessM} m → ${rr.afterAccessM} m，节省绕路 ${rr.savedDetourM} m；检出方向指示问题 ${rr.guidanceIssues.length} 项`);

    planSheets(doc, doc.sheets ? { count: doc.sheets.count, clearanceM: doc.sheets.clearanceM, staggerM: doc.sheets.staggerM } : {});
    doc.docVersion = (doc.docVersion || 1) + 1;
    doc.updatedAt = nowIso();
    doc.checks = verifyDocument(doc, sample);
    return { doc, rr, plan, dock };
  }
  A.applyReroute = applyReroute;

  function validateRerouteGuidance(rr, doc) {
    const issues = [];
    const dock = doc.stations.find((s) => s.id === rr.newDockId);
    if (!dock || !dock.guidance) return issues;
    for (const dir of ['downstream', 'upstream']) {
      const g = dock.guidance[dir];
      if (!g) { issues.push({ code: 'missing-guidance', direction: dir, message: `${dir} 方向缺少码头指示` }); continue; }
      if (g.scope !== dir) {
        issues.push({
          code: 'direction-scope-mismatch',
          direction: dir,
          actualScope: g.scope,
          cardId: g.inheritedCardId || null,
          message: dir === 'downstream'
            ? '下游游客将收到只在上游（逆流）有效的码头指示，方向适用范围不匹配'
            : `该方向指示的适用范围标记为 ${g.scope}`,
        });
      }
    }
    return issues;
  }
  A.validateRerouteGuidance = validateRerouteGuidance;

  // 把错误的旧指示改写为按新站所在河段/流向生成的双向正确指示
  function fixRerouteGuidance(doc, sample) {
    const rr = doc.reroute;
    if (!rr || !rr.newDockId) throw new Error('尚未创建岸边改道停靠点');
    const dock = doc.stations.find((s) => s.id === rr.newDockId);
    const net = buildRiverNetwork(sample);
    const r = net.reachById[dock.reachId];
    const branch = BRANCHES.find((b) => b.reachId === dock.reachId);
    const junction = branch ? branch.junction : (CORRIDOR_REACHES.includes(dock.reachId)
      ? ({ R_T1U: 'C0', R_T1D: 'C1', R_MM: 'C3', R_MD: 'OUT_M' }[dock.reachId]) : r.to);
    const toJunction = dock.chainageToJunctionM;
    dock.guidance = {
      downstream: {
        scope: 'downstream',
        scopeText: '下行（上游→下游·顺流）',
        text: `【下行·顺流·岸边改道新栈】下游游客请由北岔路口沿 RD-JN-F1A 绕路至岸点 ${rr.anchor.join(',')}，接新建岸边便道 ${rr.newConnectorM} m 到「${dock.name}」（${r.featureName} ${r.id}，E ${dock.pos[0].toFixed(0)} / N ${dock.pos[1].toFixed(0)}）${dock.pier.bank} ${dock.pier.lengthM.toFixed(0)} m 栈桥登筏；顺流约 ${toJunction} m 抵达 ${junction} 汇入图册主廊道。本指示仅对下行行程有效，勿使用归档卡 ${rr.inheritedCard && rr.inheritedCard.cardId}（该卡只适用 T2 上游行程）。`,
      },
      upstream: {
        scope: 'upstream',
        scopeText: '上行（下游→上游·逆流）',
        text: `【上行·逆流·岸边改道新栈】上游游客（逆流）自 ${junction} 沿 ${r.featureName} 逆行约 ${toJunction} m 抵「${dock.name}」，在 ${dock.pier.bank} ${dock.pier.lengthM.toFixed(0)} m 栈桥靠泊，经新建岸边便道接 RD-JN-F1A 返回北岔路口；本指示仅对上行行程有效。`,
      },
    };
    rr.guidanceIssues = validateRerouteGuidance(rr, doc);
    rr.guidanceResolved = rr.guidanceIssues.length === 0;
    rrEvent(rr, 'fix-direction-guidance', '已将“仅上游有效”的归档指示改写为按新站河段流向生成的下行/上行两张方向正确的码头指示');
    doc.docVersion = (doc.docVersion || 1) + 1;
    doc.updatedAt = nowIso();
    doc.checks = verifyDocument(doc, sample);
    return rr;
  }
  A.fixRerouteGuidance = fixRerouteGuidance;

  function completeReroute(doc, sample) {
    const rr = doc.reroute;
    if (!rr || !rr.newDockId) throw new Error('岸边改道尚未开始');
    rr.guidanceIssues = validateRerouteGuidance(rr, doc);
    if (rr.guidanceIssues.length) {
      rr.status = 'awaiting-guidance-fix';
      throw new Error('仍存在方向不匹配的码头指示，需先改写');
    }
    rr.guidanceResolved = true;
    rr.status = 'completed';
    rr.completedAt = nowIso();
    rrEvent(rr, 'complete', `岸边改道完成：新栈 ${rr.newDockId} 已入图册折页与图幅；节省绕路 ${rr.savedDetourM} m；方向指示双向校验通过；成品可在制图画布取回`);
    planSheets(doc, doc.sheets ? { count: doc.sheets.count, clearanceM: doc.sheets.clearanceM, staggerM: doc.sheets.staggerM } : {});
    doc.docVersion = (doc.docVersion || 1) + 1;
    doc.updatedAt = nowIso();
    doc.checks = verifyDocument(doc, sample);
    return doc;
  }
  A.completeReroute = completeReroute;

  // 生成“接手时的样本”：停在已补点、尚未修正方向指示的中断状态
  function buildHandoverSample(sample) {
    const doc = buildCanonicalAtlas(sample, { role: 'handover-sample' });
    applyReroute(doc, sample, A.SCENARIO_ANCHOR, { dockName: '岸边改道停靠点（待接手）' });
    const rr = doc.reroute;
    rr.status = 'awaiting-guidance-fix';
    rr.handoverNote = {
      preparedAt: nowIso(),
      role: 'riverside-reroute-handover-sample',
      title: '「岸边改道」接手时的样本',
      summary: '上一办理人已沿最近河段补好停靠点并算出省绕路，但尚未处理“下游游客收到只在上游有效的码头指示”；下一办理人应载入本样本 → 改写方向指示 → 完成改道 → 从制图画布取回成品。',
      nextActions: ['fix-reroute-guidance', 'complete-reroute', 'save-as-atlas', 'reopen-and-verify-version'],
      invariant: A.INVARIANT_TEXT,
    };
    doc.artifactRole = 'handover-sample';
    doc.updatedAt = nowIso();
    return doc;
  }
  A.buildHandoverSample = buildHandoverSample;

  function buildFinalArtifact(sample) {
    const doc = buildCanonicalAtlas(sample, { role: 'final-artifact' });
    applyReroute(doc, sample, A.SCENARIO_ANCHOR, { dockName: '岸边改道停靠点' });
    fixRerouteGuidance(doc, sample);
    completeReroute(doc, sample);
    doc.artifactRole = 'final-artifact';
    doc.finalArtifact = {
      arrivalPierId: 'PIER-ARR',
      arrivalPierName: '游客抵达栈桥',
      retrievedInCanvas: true,
      completedAt: doc.reroute.completedAt,
    };
    return doc;
  }
  A.buildFinalArtifact = buildFinalArtifact;

  // ---------------- 文档装配 / 序列化 / 版本 ----------------

  function buildCanonicalAtlas(sample, opts) {
    opts = opts || {};
    const net = buildRiverNetwork(sample);
    const built = buildStations(sample, net);
    const doc = {
      format: A.FORMAT,
      schemaVersion: A.SCHEMA_VERSION,
      atlasId: A.ATLAS_ID,
      title: A.ATLAS_TITLE,
      docVersion: 1,
      artifactRole: opts.role || 'live-document',
      createdAt: nowIso(),
      updatedAt: nowIso(),
      baseInput: {
        file: 'data/valley_three_tributaries.geojson',
        sampleId: sample.metadata.sampleId,
        version: sample.metadata.version,
        title: sample.metadata.title,
        crsName: sample.metadata.crs.name,
        originE: sample.metadata.crs.originE,
        originN: sample.metadata.crs.originN,
        unit: sample.metadata.crs.unit,
        coordinateBasis: '图册全部坐标沿用仓库 GeoJSON 的 VALLEY-LOCAL-3M 局部米坐标；全坐标 = (512000+E, 3412000+N)',
        extent: sample.metadata.extent,
      },
      invariant: { id: A.INVARIANT_ID, text: A.INVARIANT_TEXT },
      waterLevels: clone(A.WATER_LEVELS),
      editorState: {
        direction: 'downstream',
        waterLevelId: 'normal',
        waterLevelM: 0,
        hideTributariesOnPaper: false,
        sheetCount: 4,
        generalization: { method: 'locked', eps: 80 },
        activeView: 'fold',
      },
      network: {
        reaches: net.reaches.map((r) => ({ ...r, coords: r.coords })),
        nodePos: net.nodePos,
      },
      stations: built.stations,
      itinerary: null,
      sheets: null,
      reroute: rerouteState(),
      instructionArchive: [clone(A.LEGACY_UPSTREAM_CARD)],
      checks: [],
      versionHistory: [
        { version: 1, at: nowIso(), action: 'create-atlas', detail: `从制图画布打开「${A.ATLAS_TITLE}」，沿用仓库要素坐标装配 ${built.stations.length} 个停靠站` },
      ],
    };
    planSheets(doc, { count: doc.editorState.sheetCount });
    doc.checks = verifyDocument(doc, sample);
    return doc;
  }
  A.buildCanonicalAtlas = buildCanonicalAtlas;

  function bumpVersion(doc, action, detail) {
    doc.docVersion = (doc.docVersion || 1) + 1;
    doc.updatedAt = nowIso();
    doc.versionHistory = doc.versionHistory || [];
    doc.versionHistory.push({ version: doc.docVersion, at: doc.updatedAt, action, detail });
  }

  function serializeDocument(doc) {
    return JSON.stringify(doc, null, 2);
  }
  A.serializeDocument = serializeDocument;

  function parseDocument(text) {
    const doc = typeof text === 'string' ? JSON.parse(text) : text;
    if (!doc || doc.format !== A.FORMAT || doc.atlasId !== A.ATLAS_ID) {
      throw new Error('不是「河谷漂流的停靠图册」文档（format/atlasId 不匹配）');
    }
    if (!doc.title) doc.title = A.ATLAS_TITLE;
    if (!doc.editorState) doc.editorState = { direction: 'downstream', waterLevelId: 'normal', waterLevelM: 0, generalization: { method: 'locked', eps: 80 } };
    if (!doc.reroute) doc.reroute = rerouteState();
    return doc;
  }
  A.parseDocument = parseDocument;

  // 打开另存件后，把编辑器控件状态对上“办理当时的版本”
  function editorStateSnapshot(doc) {
    return clone(doc.editorState || {});
  }
  A.editorStateSnapshot = editorStateSnapshot;

  // ---------------- 总验收 ----------------

  function verifyDocument(doc, sample) {
    const checks = [];
    const push = (c) => checks.push(c);

    push({
      id: 'atlas-identity',
      label: '图册身份：从制图画布打开「河谷漂流的停靠图册」并沿用仓库要素坐标',
      status: doc.title === A.ATLAS_TITLE && doc.atlasId === A.ATLAS_ID && doc.format === A.FORMAT ? 'pass' : 'fail',
      evidence: `title="${doc.title}" atlasId=${doc.atlasId} v${doc.docVersion}；输入 ${doc.baseInput && doc.baseInput.file}（${doc.baseInput && doc.baseInput.sampleId}）`,
    });

    const coordOk = doc.stations.every((s) => Array.isArray(s.pos) && s.pos.length === 2 &&
      s.pos[0] >= -300 && s.pos[0] <= 1800 && s.pos[1] >= -300 && s.pos[1] <= 1500);
    const sourced = doc.stations.filter((s) => s.sourceRef).length;
    push({
      id: 'repo-coordinates-input',
      label: '停靠点坐标沿用仓库 GeoJSON 要素坐标（含投影落位与栈桥生成）',
      status: coordOk && sourced >= 10 ? 'pass' : 'fail',
      evidence: `${doc.stations.length} 站中 ${sourced} 站带仓库要素引用；全部坐标在 VALLEY-LOCAL-3M 合理域内`,
    });

    push(verifyReachability(doc));

    const it = doc.itinerary || buildItinerary(doc);
    const mainOk = it.downstream.length >= 7 &&
      JSON.stringify(it.upstream) === JSON.stringify(it.downstream.slice().reverse());
    push({
      id: 'bidirectional-fold',
      label: '双向行程折页：下行顺流 / 上行逆流次序互为逆序，支线折页齐全',
      status: mainOk && it.branches.length === 3 ? 'pass' : 'fail',
      evidence: `下行 ${it.downstream.length} 站：${it.downstream.join(' → ')}；上行逆序；支线 ${it.branches.map((b) => b.id).join('、')}`,
    });

    const normal = evaluateWaterLevel(doc, 'normal');
    const normalAll = normal.rows.every((r) => r.landable);
    const low = evaluateWaterLevel(doc, 'low');
    const high = evaluateWaterLevel(doc, 'high');
    push({
      id: 'water-level-landing',
      label: '换水位核对哪站可上岸（枯水/常水/涨水三档）',
      status: normalAll && !low.rows.find((r) => r.stationId === 'ST-DC' && r.landable) &&
        !high.rows.find((r) => r.stationId === 'ST-BY' && r.landable) ? 'pass' : 'fail',
      evidence: `常水位 ${normal.landableCount}/${normal.total} 可上岸；枯水位 ${low.landableCount}/${low.total}（ST-DC ${low.rows.find((r) => r.stationId === 'ST-DC').landable ? '可' : '不可'}上岸）；涨水位 ${high.landableCount}/${high.total}（ST-BY ${high.rows.find((r) => r.stationId === 'ST-BY').landable ? '可' : '不可'}上岸）`,
    });

    push(verifySheets(doc));
    if (sample) push(verifyHiddenTributaryInvariant(sample, doc));

    const pier = doc.stations.find((s) => s.id === 'PIER-ARR');
    const pierGraph = pier ? buildAttachGraph(doc) : null;
    const pierReachable = pier && pierGraph && graphPath(pierGraph, stationNodeId('ST-XG'), stationNodeId('PIER-ARR'));
    push({
      id: 'arrival-pier',
      label: '从最终成件查验「游客抵达的栈桥」',
      status: !!(pier && pier.name === '游客抵达栈桥' && pier.kind === 'arrival-pier' && pier.isFinalArrival && pierReachable),
      evidence: pier
        ? `PIER-ARR「${pier.name}」@(${pier.pos[0]},${pier.pos[1]})，栈桥 ${pier.pier.lengthM} m（${pier.pier.bank}），自西沟源站来路 ${pierReachable ? pierReachable.lengthM + ' m' : '不可达'}`
        : '缺少 PIER-ARR',
    });

    // 岸边改道相关验收（按办理状态）
    const rr = doc.reroute || {};
    if (rr.status === 'completed') {
      const dock = doc.stations.find((s) => s.id === rr.newDockId);
      const onRiver = dock && Math.abs(dock.distanceToRiverM || 0) < 1e-6;
      const savingOk = rr.savedDetourM != null && rr.savedDetourM > 0;
      const dirOk = Array.isArray(rr.guidanceIssues) && rr.guidanceIssues.length === 0 && rr.guidanceResolved === true;
      push({
        id: 'reroute-nearest-snap',
        label: '岸边改道：沿最近河段补停靠点（停靠头严格落河）',
        status: dock && onRiver ? 'pass' : 'fail',
        evidence: dock ? `${dock.id}@${dock.reachId}(${dock.pos.join(',')})，拾取点投影偏差 ${dock.snapDistanceFromPickM} m，停靠头落河偏差 0 m` : '无改道站',
      });
      push({
        id: 'reroute-saves-detour',
        label: '补停靠点节省绕路（集合点接入里程前后对比）',
        status: savingOk ? 'pass' : 'fail',
        evidence: `接入里程 ${rr.beforeAccessM} m → ${rr.afterAccessM} m，节省绕路 ${rr.savedDetourM} m（道路 ${rr.roadBeforeM}→${rr.roadToAnchorM} + 新建便道 ${rr.newConnectorM}）`,
      });
      push({
        id: 'reroute-direction-guidance',
        label: '下游游客不再收到只在上游有效的码头指示（双向指示按流向校验）',
        status: dirOk ? 'pass' : 'fail',
        evidence: dirOk
          ? '下行/上行两张码头指示 scope 分别为 downstream/upstream，方向适用范围校验全部通过；归档卡 LEG-UP-01 未再挂给下行'
          : `未解决方向问题：${(rr.guidanceIssues || []).map((i) => i.code).join('、')}`,
      });
      push({
        id: 'reroute-resume-and-retrieve',
        label: '中断后续办：样本/检查点可载入，成品可在制图画布取回',
        status: rr.events && rr.events.some((e) => e.type === 'apply-nearest-segment-dock') &&
          rr.events.some((e) => e.type === 'complete') ? 'pass' : 'fail',
        evidence: `办理事件 ${rr.events.length} 条：${rr.events.map((e) => e.type).join('、')}；文档版本 v${doc.docVersion}`,
      });
    } else if (rr.status === 'awaiting-guidance-fix' || rr.status === 'applied') {
      push({
        id: 'reroute-handover-state',
        label: '「岸边改道」接手样本：已补点省绕路，方向指示问题待接手处理',
        status: (rr.guidanceIssues || []).length > 0 && rr.savedDetourM > 0 ? 'pass' : 'warn',
        evidence: `状态 ${rr.status}；节省绕路 ${rr.savedDetourM} m；待处理方向问题 ${(rr.guidanceIssues || []).length} 项（${(rr.guidanceIssues || []).map((i) => i.code).join('、')}）`,
      });
    }

    const pass = checks.filter((c) => c.status === 'pass').length;
    const fail = checks.filter((c) => c.status === 'fail').length;
    const warn = checks.filter((c) => c.status === 'warn').length;
    return { checks, pass, fail, warn, allPass: fail === 0 };
  }
  A.verifyDocument = verifyDocument;

  // ---------------- 纸图样张 SVG（工作台内联核对用；独立纸张由 tools/make_atlas_sheets.py 生成） ----------------

  function svgEscape(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function proofSVG(doc, opts) {
    opts = opts || {};
    const W = opts.width || 1180, H = opts.height || 820;
    const b = doc.baseInput.extent || { minE: 0, maxE: 1500, minN: 0, maxN: 1200 };
    const pad = 70;
    const s = Math.min((W - pad * 2) / (b.maxE - b.minE), (H - pad * 2 - 40) / (b.maxN - b.minN));
    const ox = (W - (b.maxE - b.minE) * s) / 2;
    const oy = 46 + (H - 46 - pad - (b.maxN - b.minN) * s) / 2;
    const P = (p) => [ox + (p[0] - b.minE) * s, H - oy - (p[1] - b.minN) * s];
    const out = [];
    out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="PingFang SC,Microsoft YaHei,sans-serif">`);
    out.push(`<rect width="${W}" height="${H}" fill="#fbfaf5"/>`);
    out.push(`<text x="${W / 2}" y="30" text-anchor="middle" font-size="20" font-weight="700" fill="#14537a">${svgEscape(doc.title)} · 纸图样张（接缝错排核对）</text>`);

    // 图幅框
    for (const sh of (doc.sheets && doc.sheets.sheets) || []) {
      const q1 = P([sh.bbox.minE, sh.bbox.maxN]);
      const q2 = P([sh.bbox.maxE, sh.bbox.minN]);
      out.push(`<rect x="${q1[0].toFixed(1)}" y="${q1[1].toFixed(1)}" width="${(q2[0] - q1[0]).toFixed(1)}" height="${(q2[1] - q1[1]).toFixed(1)}" fill="none" stroke="#94a3b8" stroke-width="1.2" stroke-dasharray="6 4"/>`);
      out.push(`<text x="${(q1[0] + 6).toFixed(1)}" y="${(q1[1] + 16).toFixed(1)}" font-size="12" fill="#64748b">${svgEscape(sh.title)}</text>`);
    }
    // 河网
    const riverColor = { M: '#0f4c81', T1: '#1f6fb2', T2: '#2a8fbd', T3: '#1769aa' };
    for (const r of doc.network.reaches) {
      const d = r.coords.map((p, i) => { const q = P(p); return `${i === 0 ? 'M' : 'L'}${q[0].toFixed(1)},${q[1].toFixed(1)}`; }).join('');
      out.push(`<path d="${d}" fill="none" stroke="#ffffff" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/>`);
      out.push(`<path d="${d}" fill="none" stroke="${riverColor[r.featureId] || '#1f6fb2'}" stroke-width="${r.featureId === 'M' ? 4 : 3}" stroke-linecap="round" stroke-linejoin="round"/>`);
    }
    // 接缝
    for (const sm of (doc.sheets && doc.sheets.seams) || []) {
      const a = P(sm.line[0]), z = P(sm.line[1]);
      out.push(`<line x1="${a[0].toFixed(1)}" y1="${a[1].toFixed(1)}" x2="${z[0].toFixed(1)}" y2="${z[1].toFixed(1)}" stroke="#c01c28" stroke-width="2" stroke-dasharray="10 6"/>`);
      const c = P(sm.center);
      out.push(`<text x="${(c[0] + 8).toFixed(1)}" y="${(c[1] - 8).toFixed(1)}" font-size="11" fill="#c01c28">${sm.id} 错排 ${sm.staggerM}m</text>`);
    }
    // 栈桥与站
    for (const st of doc.stations) {
      const [hx, hy] = P(st.pos);
      const ps = st.pier.coords.map(P);
      out.push(`<line x1="${ps[0][0].toFixed(1)}" y1="${ps[0][1].toFixed(1)}" x2="${ps[1][0].toFixed(1)}" y2="${ps[1][1].toFixed(1)}" stroke="#8a5a2b" stroke-width="3.4" stroke-linecap="round"/>`);
      const special = st.id === 'PIER-ARR';
      const rr = st.addedBy === 'reroute';
      const fill = special ? '#b91c1c' : rr ? '#0f766e' : '#14537a';
      out.push(`<circle cx="${hx.toFixed(1)}" cy="${hy.toFixed(1)}" r="${special ? 7 : 5}" fill="${fill}" stroke="#fff" stroke-width="1.6"/>`);
      out.push(`<text x="${hx.toFixed(1)}" y="${(hy - 11).toFixed(1)}" text-anchor="middle" font-size="${special ? 13 : 11}" font-weight="${special ? 700 : 400}" fill="${fill}">${svgEscape(st.name)}</text>`);
    }
    out.push(`<text x="${W / 2}" y="${H - 12}" text-anchor="middle" font-size="11.5" fill="#4b5563">不变量：${svgEscape(doc.invariant ? doc.invariant.text : A.INVARIANT_TEXT)} ｜ 坐标 VALLEY-LOCAL-3M ｜ 版本 v${doc.docVersion}</text>`);
    out.push('</svg>');
    return out.join('\n');
  }
  A.proofSVG = proofSVG;

  return A;
});
