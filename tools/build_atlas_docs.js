#!/usr/bin/env node
/*
 * 生成「河谷漂流的停靠图册」全部落盘成件：
 *   data/atlas/river-valley-raft-dock-atlas.json          初始 live 图册文档（v1，改道 idle）
 *   data/atlas/riverside-reroute.handover.json            「岸边改道」接手时样本（中断态）
 *   samples/riverside-reroute-handover.sample.json        同上样本的仓库级归档副本
 *   data/atlas/river-valley-raft-dock-atlas.final.json    办理完成的最终成件（v4，含游客抵达栈桥）
 *   data/atlas/atlas_sheet_layout.json                    图幅/接缝布局（供 Python 纸图样张独立复算）
 *   data/atlas/atlas_build_report.json                    三份文档的验收摘要
 *
 * 运行：node tools/build_atlas_docs.js   （零依赖，仅用 Node 标准库 + js/atlas.js）
 */
'use strict';
const fs = require('fs');
const path = require('path');
const A = require('../js/atlas.js');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data', 'atlas');
const SAMPLES_DIR = path.join(ROOT, 'samples');

function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }
function writeJson(relPath, obj) {
  const abs = path.join(ROOT, relPath);
  ensureDir(path.dirname(abs));
  fs.writeFileSync(abs, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  console.log('wrote', relPath, `(${(fs.statSync(abs).size / 1024).toFixed(1)} KiB)`);
}

const sample = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'valley_three_tributaries.geojson'), 'utf8'));

// 1) 初始 live 文档：从原画布打开图册，坐标全部来自仓库 GeoJSON
const live = A.buildCanonicalAtlas(sample, { role: 'live-document' });
writeJson('data/atlas/river-valley-raft-dock-atlas.json', live);

// 2) 接手时样本：已沿最近河段补点、省绕路已算、方向指示问题未处理（中断续办起点）
const handover = A.buildHandoverSample(sample);
writeJson('data/atlas/riverside-reroute.handover.json', handover);
writeJson('samples/riverside-reroute-handover.sample.json', handover);

// 3) 最终成件：apply(v2) -> fix guidance(v3) -> complete(v4)
const finalDoc = A.buildFinalArtifact(sample);
writeJson('data/atlas/river-valley-raft-dock-atlas.final.json', finalDoc);

// 4) 图幅布局（Python 纸张生成器与独立审计读取）
const layout = {
  generatedAt: new Date().toISOString(),
  generator: 'tools/build_atlas_docs.js',
  atlasId: A.ATLAS_ID,
  title: A.ATLAS_TITLE,
  sourceInput: 'data/valley_three_tributaries.geojson',
  crs: sample.metadata.crs.name,
  docVersion: finalDoc.docVersion,
  invariant: finalDoc.invariant,
  layout: finalDoc.sheets,
  stationIds: finalDoc.stations.map((s) => ({
    id: s.id, name: s.name, kind: s.kind, pos: s.pos, reachId: s.reachId,
    corridorChainM: s.corridorChain, pier: s.pier,
  })),
};
writeJson('data/atlas/atlas_sheet_layout.json', layout);

// 5) 构建报告
function summary(doc, label) {
  const v = A.verifyDocument(doc, sample);
  return {
    label,
    artifactRole: doc.artifactRole,
    docVersion: doc.docVersion,
    title: doc.title,
    stationCount: doc.stations.length,
    rerouteStatus: doc.reroute.status,
    reroute: doc.reroute && doc.reroute.savedDetourM != null ? {
      newDockId: doc.reroute.newDockId,
      beforeAccessM: doc.reroute.beforeAccessM,
      afterAccessM: doc.reroute.afterAccessM,
      savedDetourM: doc.reroute.savedDetourM,
      guidanceIssues: doc.reroute.guidanceIssues,
      guidanceResolved: doc.reroute.guidanceResolved,
    } : null,
    sheets: doc.sheets ? { count: doc.sheets.count, seams: doc.sheets.seams.length } : null,
    checks: v.checks.map((c) => ({ id: c.id, status: c.status, label: c.label })),
    allPass: v.allPass,
    failCount: v.fail,
    warnCount: v.warn,
  };
}
const report = {
  generatedAt: new Date().toISOString(),
  invariant: A.INVARIANT_TEXT,
  documents: [
    summary(live, 'live 初始图册（v1）'),
    summary(handover, '岸边改道接手样本（中断态 v2）'),
    summary(finalDoc, '最终成件（v4）'),
  ],
};
writeJson('data/atlas/atlas_build_report.json', report);

const bad = report.documents.filter((d) => d.label.startsWith('最终') && !d.allPass);
if (bad.length) {
  console.error('FINAL DOCUMENT CHECKS FAILED');
  process.exit(1);
}
const hand = report.documents.find((d) => d.label.startsWith('岸边改道接手'));
if (!hand || hand.rerouteStatus !== 'awaiting-guidance-fix' || hand.reroute.guidanceIssues.length === 0) {
  console.error('HANDOVER SAMPLE STATE INVALID');
  process.exit(1);
}
console.log('ATLAS DOCS BUILD OK：live v1 / handover v2(awaiting-guidance-fix) / final v4 allPass');
