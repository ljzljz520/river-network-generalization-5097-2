#!/usr/bin/env node
/*
 * 「河谷漂流的停靠图册」核心与落盘成件验收（Node 断言，零依赖）。
 * 运行：node tests/run_atlas_checks.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const A = require('../js/atlas.js');

const ROOT = path.join(__dirname, '..');
const failures = [];
let passes = 0;

function ok(cond, msg) {
  if (cond) { passes++; }
  else { failures.push(msg); console.error('  ✗ FAIL:', msg); }
}
function eq(actual, expected, msg) {
  ok(JSON.stringify(actual) === JSON.stringify(expected),
    `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`);
}
function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

const sample = readJson('data/valley_three_tributaries.geojson');

// ---------- 1. 身份与输入坐标 ----------
const doc = A.buildCanonicalAtlas(sample);
ok(A.ATLAS_TITLE === '河谷漂流的停靠图册', '图册标题常量必须为题面原名');
ok(A.ATLAS_ID === 'river-valley-raft-dock-atlas', 'atlasId 稳定');
eq(doc.docVersion, 1, '初始图册版本 v1');
ok(doc.baseInput.file === 'data/valley_three_tributaries.geojson', '输入沿用仓库 GeoJSON 路径');
ok(doc.baseInput.crsName === 'VALLEY-LOCAL-3M', '坐标基准为 VALLEY-LOCAL-3M');
ok(doc.stations.length === 10, `标准停靠站 10 个（实际 ${doc.stations.length}）`);
const byId = Object.fromEntries(doc.stations.map((s) => [s.id, s]));
eq(byId['ST-DC'].pos, [598, 846], 'ST-DC 坐标严格取自 T2 第 2 顶点 F2 [598,846]');
eq(byId['PIER-ARR'].pos, [972, 172], 'PIER-ARR 坐标严格取自 M 第 21 顶点 [972,172]');
ok(byId['PIER-ARR'].name === '游客抵达栈桥', 'PIER-ARR 名称精确为「游客抵达栈桥」');
ok(byId['PIER-ARR'].kind === 'arrival-pier', 'PIER-ARR kind=arrival-pier');
ok(byId['PIER-ARR'].isFinalArrival === true, 'PIER-ARR 标记为最终抵达栈');
ok(byId['ST-DC'].reachId === 'R_T2', 'ST-DC 吸附在 R_T2（会被朴素小比例尺删除的短支）');
ok(byId['ST-XG'].sourceRef.feature === 'T1', 'ST-XG 引用仓库 T1 要素');

// ---------- 2. 总验收（canonical） ----------
const v0 = A.verifyDocument(doc, sample);
ok(v0.allPass, `canonical 文档全部 check 通过（fail=${v0.fail}：${v0.checks.filter(c => c.status === 'fail').map(c => c.id).join(',')}）`);
const checkIds = v0.checks.map((c) => c.id);
for (const id of ['atlas-identity', 'repo-coordinates-input', 'dock-upstream-downstream-reachable',
  'bidirectional-fold', 'water-level-landing', 'sheet-seams-staggered',
  'tributary-hidden-on-map-only', 'arrival-pier']) {
  ok(checkIds.includes(id), `验收包含 check ${id}`);
}

// ---------- 3. 水位与上岸核对 ----------
const low = A.evaluateWaterLevel(doc, 'low');
const normal = A.evaluateWaterLevel(doc, 'normal');
const high = A.evaluateWaterLevel(doc, 'high');
const lowDc = low.rows.find((r) => r.stationId === 'ST-DC');
const highBy = high.rows.find((r) => r.stationId === 'ST-BY');
ok(lowDc.landable === false, '枯水位 ST-DC 不可上岸（水深不足/低于下限）');
ok(/水深|水位|下限|淹没/.test(lowDc.reason), '枯水不可上岸给出原因');
ok(normal.rows.every((r) => r.landable), '常水位全部站点可上岸');
ok(highBy.landable === false, '涨水位 ST-BY 不可上岸（超标定上限）');
ok(high.blocked.some((b) => b.stationId === 'ST-BY'), '涨水位汇总列出 ST-BY');
const custom = A.evaluateWaterLevel(doc, -0.2);
ok(custom.levelM === -0.2 && custom.rows.length === 10, '连续水位滑块数值可评估');

// ---------- 4. 双向折页 ----------
const it = doc.itinerary;
ok(it.downstream.length === 10 && it.upstream.length === 10, '双向折页各 10 站');
eq(it.upstream, it.downstream.slice().reverse(), '上行次序严格为下行逆序');
const spine = ['ST-XG', 'ST-C0', 'ST-F1', 'ST-C1', 'ST-QM', 'ST-C3', 'PIER-ARR'];
let cursor = -1;
for (const id of spine) {
  const i = it.downstream.indexOf(id);
  ok(i > cursor, `主廊道脊线次序 ${id}（位置 ${i}，前一游标 ${cursor}）`);
  cursor = i;
}
const dcPos = it.downstream.indexOf('ST-DC');
const c0Pos = it.downstream.indexOf('ST-C0');
ok(Math.abs(dcPos - c0Pos) <= 2, 'ST-DC 在 C0 汇口邻接位置入折页');
ok(it.branches.length === 3 && it.branches.map((b) => b.reachId).sort().join(',') === ['R_MU', 'R_T2', 'R_T3'].sort().join(','),
  '三条支渠折页分组齐全');
eq(it.branches.find((b) => b.reachId === 'R_T2').downstream, ['ST-DC'], 'T2 支线下行组含 ST-DC');

// ---------- 5. 可达性与“隐去不改来路”不变量 ----------
const reach = A.verifyReachability(doc);
ok(reach.status === 'pass', '增广河网全部站点连通且至少一侧来路');
const dcApproachC0 = A.approachTo(doc, 'ST-DC', 'ST-C0');
ok(dcApproachC0 && dcApproachC0.reachesUsed.includes('R_T2'),
  `ST-DC 自 C0 来路经过 R_T2（实际 ${dcApproachC0 && dcApproachC0.reachesUsed}）`);
ok(dcApproachC0.lengthM > 90 && dcApproachC0.lengthM < 100, `C0→ST-DC 链长约 94.9 m（实际 ${dcApproachC0 && dcApproachC0.lengthM}）`);
const dcFromPier = A.approachTo(doc, 'ST-DC', 'PIER-ARR');
ok(dcFromPier && dcFromPier.reachesUsed.includes('R_MD') && dcFromPier.reachesUsed.includes('R_T2'),
  'ST-DC 自下游终到栈桥的来路穿过主廊道与 R_T2');
const inv = A.verifyHiddenTributaryInvariant(sample, doc);
ok(inv.status === 'pass' && inv.signaturesEqual === true && inv.routeChanged === false,
  '显示/隐去两态来路签名一致（支流仅在图上隐去）');
ok(inv.naiveGeneralizationContrast && inv.naiveGeneralizationContrast.dropped.includes('T2'),
  '对照：Core naive ε=140 剔除 T2');
ok(inv.naiveGeneralizationContrast.c0Connected === false, '对照：naive ε=140 下 C0 脱接');

// ---------- 6. 图幅接缝错排 ----------
const sh = A.verifySheets(doc);
ok(sh.status === 'pass', `接缝验收 pass（${sh.evidence}）`);
eq(doc.sheets.count, 4, '规划 4 幅图');
eq(doc.sheets.seams.length, 3, '3 条接缝');
for (const s of doc.sheets.seams) {
  ok(s.clearanceToNearestStationM >= 30, `${s.id} 距最近站 ${s.clearanceToNearestStationM} m ≥ 30`);
  ok(Math.abs(s.staggerM) >= 42, `${s.id} 错排量 ≥ 42 m`);
}
ok(doc.sheets.seams[0].offsetSign !== doc.sheets.seams[1].offsetSign &&
   doc.sheets.seams[1].offsetSign !== doc.sheets.seams[2].offsetSign, '相邻接缝侧向符号交替');
const assigned = new Set(doc.sheets.sheets.flatMap((s) => s.stations));
ok(doc.stations.every((s) => assigned.has(s.id)), '所有站点都被分配进某图幅');
ok(doc.sheets.sheets[0].seamOut === 'SEAM-1' && doc.sheets.sheets[3].seamIn === 'SEAM-3', '图幅接缝串联正确');

// ---------- 7. 岸边改道全流程 + 方向错配陷阱 ----------
const doc2 = A.buildCanonicalAtlas(sample);
const plan = A.planReroute(doc2, sample, A.SCENARIO_ANCHOR);
ok(plan.positiveSaving === true && plan.savedDetourM > 100,
  `固定情景省绕路为正且显著：before=${plan.beforeAccessM} after=${plan.afterAccessM} saved=${plan.savedDetourM}`);
ok(plan.roadBeforeM === 302.19, `基线道路 JN→L_F1A 约 302 m（实际 ${plan.roadBeforeM}）`);
ok(plan.roadToAnchorM === 61.06, `JN→锚点 [700,900] 沿 RD-JN-F1A 链长 61.06 m（实际 ${plan.roadToAnchorM}）`);

const applied = A.applyReroute(doc2, sample, A.SCENARIO_ANCHOR);
ok(doc2.docVersion === 2, 'apply 后版本 v2');
ok(doc2.reroute.status === 'awaiting-guidance-fix', 'apply 后状态为待方向修正');
const dock = doc2.stations.find((s) => s.id === 'DOCK-RR1');
ok(!!dock && dock.name === '岸边改道停靠点', '新停靠点 DOCK-RR1 已加入图册');
ok(Math.abs(dock.distanceToRiverM) < 1e-6, '停靠头严格落在最近河段上');
ok(dock.reachId === applied.plan.snap.reachId, '新站 reach 与吸附结果一致');
ok(doc2.reroute.guidanceIssues.length === 1 &&
   doc2.reroute.guidanceIssues[0].code === 'direction-scope-mismatch',
   '检出 1 项 direction-scope-mismatch（下游收到 upstream-only 指示）');
ok(dock.guidance.downstream.scope === 'upstream-only' && dock.guidance.downstream.inheritedCardId === 'LEG-UP-01',
  '隐患复现：新站下行指引被挂上 LEG-UP-01（仅上游有效）');
const vApplied = A.verifyDocument(doc2, sample);
ok(vApplied.checks.some((c) => c.id === 'reroute-handover-state' && c.status === 'pass'),
  '中断态产出 handover 验收项');

A.fixRerouteGuidance(doc2, sample);
ok(doc2.docVersion === 3, 'fix 后版本 v3');
ok(doc2.reroute.guidanceIssues.length === 0 && doc2.reroute.guidanceResolved === true, '方向指示已纠正');
ok(dock.guidance.downstream.scope === 'downstream' && dock.guidance.upstream.scope === 'upstream',
  '纠正后双向指示 scope 正确');
ok(!/仅上游行程专用/.test(dock.guidance.downstream.text) && /下行/.test(dock.guidance.downstream.text),
  '下行指示文本不再包含上游专用卡文案');

A.completeReroute(doc2, sample);
ok(doc2.reroute.status === 'completed' && doc2.docVersion === 4, 'complete 后 v4 completed');
const vFinal = A.verifyDocument(doc2, sample);
ok(vFinal.allPass, `改道完成后全部 check 通过（${vFinal.checks.filter(c => c.status === 'fail').map(c => c.id).join(',')}）`);
for (const id of ['reroute-nearest-snap', 'reroute-saves-detour', 'reroute-direction-guidance', 'reroute-resume-and-retrieve']) {
  ok(vFinal.checks.some((c) => c.id === id && c.status === 'pass'), `改道验收 ${id} pass`);
}
// 完成后折页/图幅包含新站
ok(doc2.itinerary.downstream.includes('DOCK-RR1'), '完成后双向折页包含改道新栈');
ok(doc2.sheets.sheets.some((s) => s.stations.includes('DOCK-RR1')), '完成后图幅包含改道新栈');

// ---------- 8. 接手样本：从中断态续办 ----------
const hand = A.buildHandoverSample(sample);
ok(hand.artifactRole === 'handover-sample' && hand.docVersion === 2, '接手样本为 v2 中断态');
ok(hand.reroute.status === 'awaiting-guidance-fix' && hand.reroute.guidanceIssues.length === 1,
  '接手样本保留方向错配问题');
ok(hand.reroute.handoverNote && hand.reroute.handoverNote.nextActions.includes('fix-reroute-guidance'),
  '样本带接手说明与下一步动作');
// 模拟“载入样本 → 续办”
const resumed = A.parseDocument(A.serializeDocument(hand));
A.fixRerouteGuidance(resumed, sample);
A.completeReroute(resumed, sample);
ok(resumed.reroute.status === 'completed' && resumed.docVersion === 4 && A.verifyDocument(resumed, sample).allPass,
  '载入接手样本后可续办到 v4 全通过');

// ---------- 9. 另存 / 打开 round-trip：版本与编辑状态对上办理当时 ----------
const finalDoc = A.buildFinalArtifact(sample);
finalDoc.editorState = {
  direction: 'upstream', waterLevelId: 'low', waterLevelM: -1.2,
  hideTributariesOnPaper: true, sheetCount: 4,
  generalization: { method: 'naive', eps: 140 }, activeView: 'workspace',
};
const text = A.serializeDocument(finalDoc);
const reopened = A.parseDocument(text);
eq(reopened.docVersion, 4, 'round-trip 保持 docVersion=4');
eq(reopened.editorState, finalDoc.editorState, 'round-trip 完全对上办理当时的制图编辑状态');
eq(reopened.reroute.status, 'completed', 'round-trip 保持改道完成状态');
eq(reopened.reroute.savedDetourM, finalDoc.reroute.savedDetourM, 'round-trip 保持省绕路数值');
eq(reopened.stations.map((s) => s.id), finalDoc.stations.map((s) => s.id), 'round-trip 保持站点集合（含 DOCK-RR1/PIER-ARR）');
eq(reopened.sheets.seams.map((s) => s.id), finalDoc.sheets.seams.map((s) => s.id), 'round-trip 保持接缝布局');
let rejected = false;
try { A.parseDocument(JSON.stringify({ format: 'wrong', title: 'x' })); } catch (e) { rejected = true; }
ok(rejected, 'parseDocument 拒绝非图册文档');

// ---------- 10. 落盘成件与证据文件 ----------
const liveFile = readJson('data/atlas/river-valley-raft-dock-atlas.json');
ok(liveFile.title === A.ATLAS_TITLE && liveFile.docVersion === 1 && liveFile.reroute.status === 'idle',
  '磁盘 live 文档为 v1 idle');
const handFile = readJson('data/atlas/riverside-reroute.handover.json');
const sampleFile = readJson('samples/riverside-reroute-handover.sample.json');
eq(handFile, sampleFile, 'handover JSON 与 samples 归档样本内容一致');
ok(handFile.reroute.status === 'awaiting-guidance-fix' && handFile.reroute.guidanceIssues[0].code === 'direction-scope-mismatch',
  '磁盘 handover 样本处于待接手状态且含方向错配');
const finalFile = readJson('data/atlas/river-valley-raft-dock-atlas.final.json');
ok(finalFile.docVersion === 4 && finalFile.artifactRole === 'final-artifact', '磁盘最终成件 v4 final-artifact');
ok(finalFile.checks.allPass === true, '磁盘最终成件 checks.allPass');
ok(finalFile.stations.some((s) => s.id === 'PIER-ARR' && s.name === '游客抵达栈桥'), '磁盘最终成件含游客抵达栈桥');
const layoutFile = readJson('data/atlas/atlas_sheet_layout.json');
ok(layoutFile.layout.seams.length === 3 && layoutFile.docVersion === 4, '磁盘图幅布局与最终成件一致');
const sheetCheck = readJson('data/atlas/atlas_sheet_check.json');
ok(sheetCheck.allPass === true, 'Python 纸图样张独立审计 allPass');
ok(sheetCheck.checks.length >= 8 && sheetCheck.checks.every((c) => c.status === 'pass'), 'Python 审计逐项 pass');
for (const f of ['atlas-sheet-01.svg', 'atlas-sheet-02.svg', 'atlas-sheet-03.svg', 'atlas-sheet-04.svg',
  'atlas-imposition.svg', 'atlas-paper-proof.svg']) {
  const p = path.join(ROOT, 'docs/atlas-sheets', f);
  ok(fs.existsSync(p) && fs.statSync(p).size > 1000, `纸图样张存在且非空：docs/atlas-sheets/${f}`);
}
const proofSvg = fs.readFileSync(path.join(ROOT, 'docs/atlas-sheets/atlas-paper-proof.svg'), 'utf8');
ok(proofSvg.includes('支流仅在图上隐去') && proofSvg.includes('游客抵达栈桥'), '核对样张含题面关键文案');
const report = readJson('data/atlas/atlas_build_report.json');
ok(report.documents.length === 3 && report.documents[2].allPass, '构建报告含三份文档且最终件全通过');

// ---------- 11. 工作台内联 SVG 证明可生成 ----------
const svgProof = A.proofSVG(finalFile);
ok(svgProof.startsWith('<svg') && svgProof.includes('游客抵达栈桥') && svgProof.includes('SEAM-1'),
  'RaftAtlas.proofSVG 可生成内联核对图');

console.log(`\nATLAS CHECKS: ${passes} passed, ${failures.length} failed`);
if (failures.length) {
  console.error('ATLAS NODE CHECKS FAILED');
  process.exit(1);
}
console.log('ALL ATLAS NODE CHECKS PASSED');
