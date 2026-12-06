#!/usr/bin/env node
/*
 * 制图画布核心逻辑的可复跑验收（Node 运行，不依赖浏览器）。
 * 用法：node tests/run_checks.js
 * 读取 data/valley_three_tributaries.geojson，对同一容差比较
 * 拓扑锁点化简与误差最小化基线，并以有向汇流关系验收。
 */
const fs = require('fs');
const path = require('path');
const Core = require('../js/core.js');

const ROOT = path.resolve(__dirname, '..');
const sample = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'valley_three_tributaries.geojson'), 'utf8'));
const recompute = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'confluence_recompute.json'), 'utf8'));

let failures = 0;
function assert(cond, msg) {
  if (cond) {
    console.log(`  PASS  ${msg}`);
  } else {
    failures++;
    console.log(`  FAIL  ${msg}`);
  }
}

function printChecks(title, model) {
  console.log(`\n[${title}] method=${model.method} eps=${model.eps}m`);
  for (const c of model.checks) {
    console.log(`  [${c.status.toUpperCase().padEnd(4)}] ${c.id}: ${c.evidence}`);
  }
  if (model.dropped && model.dropped.length) {
    for (const d of model.dropped) console.log(`  DROPPED ${d.id}: ${d.reason}`);
  }
  for (const [id, n] of Object.entries(model.nodeStates)) {
    console.log(`  NODE ${id}: connected=${n.connected} pos=(${n.pos[0].toFixed(1)},${n.pos[1].toFixed(1)})` +
      (n.snapDist != null && isFinite(n.snapDist) ? ` snapDist=${n.snapDist.toFixed(1)}m tol=${n.snapTol}` : ''));
  }
}

console.log('========== 1) 默认对照 eps=80m（1:5万级） ==========');
const { locked, naive } = Core.compareMethods(sample, { eps: 80 });
printChecks('拓扑锁点', locked);
printChecks('误差最小化基线', naive);

console.log('\n========== 2) 拓扑锁点流水线必须全部通过 ==========');
for (const c of locked.checks) assert(c.status === 'pass', `locked check ${c.id} = pass（实际 ${c.status}）`);
assert(locked.zone.closed, '防洪区环界闭合');
assert(locked.zone.sharedExact, 'T3 与防洪区环界共享化简几何逐点一致');
assert(locked.order.accepted, '有向汇流次序 C0→C1→C3 成立');
assert(locked.rivers.find((r) => r.id === 'T2').coords.length >= 3, '短支 T2 化简后仍有 >=3 个矢量顶点');

console.log('\n========== 3) 误差最小化基线必须暴露典型拓扑丢失 ==========');
const nmap = Object.fromEntries(naive.checks.map((c) => [c.id, c]));
assert(nmap['three-tributaries'].status === 'fail', 'naive 三段支流完整性失败（短支被剔除/合并）');
assert(nmap['short-mouth-C0'].status === 'fail', 'naive 下 C0 短支汇水口消失/脱接');
assert(nmap['near-collinear'].status === 'fail', 'naive 下近共线 C0 汇流点不再相接');
assert(nmap['min-bend-C3'].status === 'fail', 'naive 下最小弯折处 C3 脱接');
assert(nmap['directed-order'].status === 'fail', 'naive 下有向汇流关系不可验收');
assert(naive.dropped.some((d) => d.id === 'T2'), 'naive 实际剔除了短支流 T2（误删短支流复现）');

console.log('\n========== 4) 不同容差下的稳健性 ==========');
for (const eps of [0, 20, 45, 140]) {
  const L = Core.generalize(sample, { method: 'locked', eps });
  const N = Core.generalize(sample, { method: 'naive', eps });
  const lpass = L.checks.every((c) => c.status === 'pass');
  const t2 = L.rivers.find((r) => r.id === 'T2');
  console.log(`  eps=${eps.toString().padStart(3)}: locked all-pass=${lpass} T2顶点=${t2.coords.length} ` +
    `| naive C3connected=${N.nodeStates.C3.connected} C0connected=${N.nodeStates.C0.connected} ` +
    `dropped=[${N.dropped.map((d) => d.id).join(',')}]`);
  assert(lpass, `locked 在 eps=${eps} 全部验收通过`);
}

console.log('\n========== 5) 次序逆转检测器（合成夹具） ==========');
const rev = Core.detectOrderReversal(['C0', 'C1', 'C3'], ['C3', 'C1', 'C0']);
assert(!rev.ok && rev.reversed.length >= 2, '检测器识别完全逆转次序');
const okOrder = Core.detectOrderReversal(['C0', 'C1', 'C3'], ['C0', 'C1', 'C3']);
assert(okOrder.ok, '正常次序不误报');
const partial = Core.detectOrderReversal(['C0', 'C1', 'C3'], ['C0', 'C3', 'C1']);
assert(!partial.ok && partial.reversed.some((p) => p.upstream === 'C1' && p.downstream === 'C3'),
  '检测器识别 C1/C3 局部逆转（汇入次序反转）');

console.log('\n========== 6) 渡口寻路图 ==========');
const graph = Core.buildRoutingGraph(sample);
const route = Core.dijkstra(graph, 'VN', 'VS');
assert(!!route, 'Dijkstra 找到 北塬村→南川村 路线');
console.log(`  最短路线长度 ${route.length.toFixed(1)} m，经过渡口：${route.edges.filter((e) => e.kind === 'ferry').map((e) => e.id).join('、') || '无'}`);
const viaF2 = Core.routeViaFerry(graph, 'VN', 'VS', 'F2');
assert(!!viaF2 && viaF2.viaFerry === 'F2', '可计算强制经 F2（T2 东岔短支渡口）的路线');
console.log(`  经 F2 路线长度 ${viaF2.length.toFixed(1)} m，使用渡口：${viaF2.ferryIds.join('、')}`);
const viaF1 = Core.routeViaFerry(graph, 'VW', 'VN', 'F1');
assert(!!viaF1, '西坡村→北塬村 经 F1（T1 西沟河渡口）路线存在');
console.log(`  经 F1 路线长度 ${viaF1.length.toFixed(1)} m，使用渡口：${viaF1.ferryIds.join('、')}`);

console.log('\n========== 7) 独立复算产物一致性 ==========');
assert(recompute.acceptance.allPass === true, 'Python 独立复算 confluence_recompute.json allPass=true');
for (const n of recompute.nodes) {
  assert(n.withinAccuracy, `${n.id} 复算-实测偏差 ${n.deltaRecomputeVsMeasuredM}m ≤ ${recompute.accuracyM}m`);
  assert(n.deltaBoundVsRecomputeM < 0.01, `${n.id} 复算与原始输入绑定坐标一致`);
}
const c3 = recompute.nodes.find((n) => n.id === 'C3');
assert(c3.metrics.isMinimumBend === true, '独立复算确认 C3 为干流弯折最小处');
const c0 = recompute.nodes.find((n) => n.id === 'C0');
assert(c0.metrics.isNearCollinear === true, '独立复算确认 C0 近共线（177.4°）');
assert(recompute.directedOrder.accepted === true, '独立复算确认有向次序');

console.log(`\n========== 结果：${failures === 0 ? 'ALL NODE CHECKS PASSED' : failures + ' ASSERTION(S) FAILED'} ==========`);
process.exit(failures === 0 ? 0 : 1);
