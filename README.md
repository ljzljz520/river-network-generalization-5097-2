# 制图画布 · 三条支流的山谷图

一个**零构建、零框架依赖**的原生静态制图工作台：用三条支流的山谷小图演示
「改变地图用途而保持几何不动」「拓扑锁点化简 vs 误差最小化」「以有向汇流关系验收」
「交汇节点与绘制图层双向选择」「保留点拖动与坐标绑定回查」。

- 样例：`data/valley_three_tributaries.geojson`（valley-three-tributaries-v1.1.0）
- 坐标系：`VALLEY-LOCAL-3M` 局部米坐标（E 向东、N 向北），全坐标 = 原点 `(512000, 3412000)` + 局部坐标
- 操作图：[`docs/operation-guide.svg`](docs/operation-guide.svg)（由 `tools/make_operation_diagram.py` 从原始素材生成，标注 C0/C1/C3 位置）

---

## 1. 如何启动画布并打开三条支流山谷图

需要 Python 3（仅用于起静态服务器；浏览器端不依赖任何包）。

```bash
# 方式 A：一键脚本（默认端口 8000，只绑定 127.0.0.1；可传端口 ./start.sh 8123）
./start.sh

# 方式 B：手动启动
python3 -m http.server 8000

# 方式 C：npm（等价）
npm start
```

然后在浏览器打开：

```
http://localhost:8000/index.html
```

页面会**自动加载**三条支流山谷图与独立复算结果，无需点击导入。
> 不要直接双击 `index.html`（`file://` 下浏览器会阻止 `fetch` 读取 `data/*.json`）；
> 若加载失败，画布中央会显示同样的启动提示。

打开后首屏即处于「渡口寻路」用途、拓扑锁点法、ε=80 m（1:5 万级预设），
并自动叠加 北塬村→南川村 的最短渡口中转路线。

## 2. 操作图：交汇节点位置在哪里

打开 [`docs/operation-guide.svg`](docs/operation-guide.svg)，或在画布顶栏点
**「操作图」**（右栏「操作指南」页底部也有同一按钮）。图中用红色编号标出三个
交汇节点，并在右侧卡片给出绑定坐标、独立复算坐标与 GNSS 实测偏差：

| 节点 | 名称 | 局部 (E, N) | 全坐标 | 制图应力 |
|---|---|---|---|---|
| **C0** | 东岔汇口 | (520, 900) | (512520, 3412900) | 短支 T2 的独立汇水口；与 T1 上段近共线 **177.4°**（偏直线 2.6°） |
| **C1** | 西沟入青口 | (760, 780) | (512760, 3412780) | T1 汇入干流；有向次序 **C0→C1→C3** 锚点 |
| **C3** | 东河入青口 | (900, 470) | (512900, 3412470) | T3 汇入口兼防洪区环闭合端点；干流弯折最小处 **0.54°**（23 个内部顶点第 1） |

## 3. 画布操作速查

| 操作 | 方式 |
|---|---|
| 缩放流域 | 滚轮（以光标处地图点为锚）、双击、右上 ＋/－/⤢ |
| 平移 | 在空白处按住拖拽 |
| 双向选择 | 点地图红标 / 右侧节点卡 / 左栏图层行，三处联动高亮；节点卡「定位到图上」 |
| 拖动保留点 | 左栏点「拖动保留点」→ 按住 C0/C1/C3 拖动；坐标同步到河线顶点与区界环，卡片实时显示坐标/偏移，可单卡或「复位节点位置」 |
| 化简对照 | 左栏切换「拓扑锁点 / 误差最小化」、拖动 ε（0–160 m）或点比例尺预设；右栏「简化验收」看 8 项核对 |
| 改变用途 | 顶栏「渡口寻路 / 防洪行政 / 综合表达」——只改专题强调，**不重建几何** |
| 渡口寻路 | 右栏「渡口寻路」选 OD 与「最短 / 强制经 F1 / 强制经 F2」，路线叠加画布并出卡片 |
| 独立复算 | 右栏「独立复算」对照 Python 重算、实测值、偏差与几何审计 |
| 回查样例 | 节点卡「回查原始输入」或顶栏「原始输入」查看完整 GeoJSON |

建议的验收动线：默认锁点 ε=80 下 8/8 通过 → 切到「误差最小化」，可复现
**T2 短支（132.1 m）被整体剔除、C0 近共线汇口脱接（吸附距离 134 m > 30 m 容差）、
C3 在最小弯折处脱接（340 m）、有向次序断裂、FCZ 共享段不再逐点一致**；
再切回锁点法或把 ε 调到 0/20/45 观察梯度。

## 4. 需求与实现对照

- **山谷小图只留三段支流，分工明确**：T1 西沟河 + T2 东岔短支承担渡口寻路
  （F1@T1、F2@T2，含码头、渡线、8 条道路构成的图）；T3 东河是东谷防洪区
  FCZ 多边形环的共享行政边（环前 9 点与 T3 反向精确一致）。
- **改变用途而几何不动**：`purpose` 仅驱动 CSS 强调/路线/文案；几何模型只由
  `method/eps/overrides` 决定。
- **比较拓扑锁点与误差最小化、以有向汇流验收**：`js/core.js` 实现锚点切分区间
  DP 与纯 DP+短段剔除+顶点吸附基线；8 个固定验收项含
  `three-tributaries / short-mouth-C0 / independent-outlets / directed-order /
  near-collinear / min-bend-C3 / shared-admin-ring / ferry-trace`；
  次序以有向图可达性与 Kahn 序核对 `C0→C1→C3`，并附逆转检测器。
- **短支流独立汇水口 + 调粗线后从矢量网络核对**：C0 是 T2 唯一河口，锁点法
  强制保留 T2 全部端点/锚点；线宽仅为屏幕像素样式，验收直接读矢量坐标与入射
  reach，不依赖渲染。
- **缩放/拖动与节点位置留在操作区旁**：地图相机为地图坐标
  `{cx, cy, viewW}`，所有描边/字号为屏幕常量；拖动节点时右侧节点卡即时显示
  E/N、全坐标与偏移。
- **共享河段化简保持一致**：锁点模型中 FCZ 环由「化简后 T3 反向 + 行政脊独立
  锚点 DP」拼接，`sharedExact` 逐点校验；朴素基线则量化共享段最大漂移。
- **近共线仍相接 / 最小弯折保留连接**：由 C0、C3 强制锚点保证，并由独立 Python
  复算确认 177.4° 与 0.54° 排名。
- **地物身份与地图坐标保留、双向选择、绑定回查**：要素全部保留稳定 id
  （M/T1/T2/T3/FCZ/C0/C1/C3/F1/F2…），节点 `properties.binds.occurrences`
  记录其在河线/环上的全部出现位置；覆盖坐标经 `Core.applyOverrides` 深拷贝同步。
- **独立复算与实测对照**：`tools/recompute_confluences.py` 仅用 Python 标准库
  （线段求交、点到折线最近点、Kahn 拓扑、几何审计），与 `js/core.js` 零代码
  共享；产物 `data/confluence_recompute.json` 记录绑定/复算/实测三组坐标与偏差
  （均 ≤ ±3 m 精度），`acceptance.allPass=true`。

## 5. 「河谷漂流的停靠图册」子系统

顶栏 **🛶 河谷漂流 · 停靠图册**（`#btn-atlas`）、左栏「河段化简」卡内的
**岸边改道 · 停靠图册编辑**（`#btn-atlas-reroute`）或右栏第 5 个 tab
**行程折页**（`data-tab="atlas"`）都能打开全屏图册工作台
（`#atlas-workspace`，`js/atlas-ui.js` + 核心 `js/atlas.js`，同样零依赖 UMD）。
图册输入直接沿用 `data/valley_three_tributaries.geojson` 的
`VALLEY-LOCAL-3M` 坐标（10 个标准站，含精确取点的 ST-DC=[598,846] 与
PIER-ARR=[972,172]）。

建议验收动线（对应题面九项要求）：

1. **打开图册**：工作台标题/版本徽标显示「河谷漂流的停靠图册」v1，右栏折页
   与工作台折页均按全局链长排列双向次序（下行顺流 / 上行逆流严格逆序，
   T2 支线站 ST-DC 邻 C0 分组）。
2. **换水位核对上岸**：枯水位（−1.2 m）下 ST-DC 因低于标定下限 −0.8 m
   不可上岸；涨水位（+1.1 m）下 ST-BY 因超上限 +0.6 m 不可上岸；常水位
   11 站全部可上岸。三档按钮之外还有 −1.5～+1.6 m 连续滑块，逐站给出
   水深/上下限原因。
3. **隐去不改来路**：右栏/工作台「图册验收」中
   `tributary-hidden-on-map-only` 与 `dock-upstream-downstream-reachable`
   通过；纸图样张模态（**纸图样张**按钮）内联 `RaftAtlas.proofSVG`，
   `docs/atlas-sheets/atlas-paper-proof.svg` 为双态核对样张。Python 独立
   审计用自有 RDP(ε=140) 复现 T2（132.1 m）被剔除、C0 脱接，而同一矢量
   网络的 shown/hidden 两套 22 对来路签名完全一致（C0→ST-DC 94.88 m 仍走
   R_T2）。
4. **错开相邻图幅接缝**：默认 4 幅 / 3 缝，切缝取相邻站间隙中点并满足
   避站净距 ≥30 m（实测最小 104.3 m），相邻接缝法向 ±42 m 交错
   （符号序列 +1,−1,+1），11 站全部入幅；工作台可改 3/4/5 幅重排。
5. **岸边改道与方向陷阱**：右栏「岸边改道」面板点
   **沿最近河段补停靠点**：固定岸点 [700,900] 最近吸附到 R_T2 源端
   （投影偏差 104.69 m），新增 DOCK-RR1 与 26 m 栈桥；接入里程
   318 m（JN→L_F1A 道路 302.19 + 渡口接驳 15.81）→ 165.75 m
   （沿路 61.06 + 新便道 104.69），**省绕路 152.25 m**。apply 故意继承
   归档卡 `LEG-UP-01`（`scope=upstream-only`），面板立即亮出
   `direction-scope-mismatch`：下游游客会收到只在上游有效的指示；点
   **按新站河段流向改写双向码头指示**（v3）→ **完成改道**（v4）。
   也可在中央地图上**图上点选岸点**做任意锚点改道。
6. **中断后续办（接手样本）**：点顶栏或面板内 **载入接手样本**
   （`data/atlas/riverside-reroute.handover.json`，与
   `samples/riverside-reroute-handover.sample.json` 内容一致），文档停在
   v2 `awaiting-guidance-fix` 并带 `handoverNote.nextActions`；从该态
   依次 fix → complete 即续办到 v4。所有变更同时写入
   `localStorage["carto-atlas-checkpoint-v1"]`，刷新页面自动恢复检查点
   （版本/水位/方向/改道状态），可用「丢弃本地检查点」复位。
7. **成品取回制图画布**：每次变更后 `window.AtlasCanvasHook.collect`
   把接缝、栈桥、全部站点、红色 **游客抵达栈桥 PIER-ARR** 与 DOCK-RR1
   叠加到原 `#map`（左栏「绘制图层」卡底部新增守护注入的
   「停靠图册站点 / 栈桥 / 接缝」图层行，可开关叠加层）。点
   **← 回到制图画布**即可在原画布查验最终成件；点 **最终成件** 载入
   `data/atlas/river-valley-raft-dock-atlas.final.json`（v4 allPass，
   PIER-ARR `name=游客抵达栈桥`、`kind=arrival-pier`、可达）。
8. **另存再打开版本对齐**：**另存为图册 JSON** 下载
   `河谷漂流的停靠图册.atlas.json`（保存前把当前主画布的
   method/ε 并入 `editorState.generalization`）；**打开另存件**
   （`#aw-file-input`，FileReader → `RaftAtlas.parseDocument`）后，
   工作台徽标显示「已对上办理当时版本」，方向/水位/新增站/改道/版本号/
   概化 method+eps 与保存时深相等，并用 `CartoCanvas.setGeneralization`
   回写主画布化简入口。Node 测试以篡改 editorState 的 v4 文档做了
   serialize→parse 深比较 round-trip。

可编程接口：浏览器控制台可用 `window.CartoAtlas`
（`open/close/getDoc/setDirection/setWaterLevel/addNearestReroute/
addRerouteAt/fixGuidance/complete/loadHandover/loadFinal/saveAs/
loadFileText/loadDoc/openSheets/setOverlayVisible`）与
`window.RaftAtlas`（纯核心）；`window.CartoCanvas` 暴露原画布
`getState/setGeneralization/render/toast/getSample`。

图册子系统产物：

```
data/atlas/
├── river-valley-raft-dock-atlas.json          # live 文档 v1（启动优先读取）
├── riverside-reroute.handover.json             # 岸边改道接手样本 v2 中断态
├── river-valley-raft-dock-atlas.final.json     # 最终成件 v4（含 PIER-ARR/DOCK-RR1）
├── atlas_sheet_layout.json                     # 最终图幅/接缝/站点布局
├── atlas_build_report.json                      # 三份文档的 check 摘要
└── atlas_sheet_check.json                      # Python 独立审计 9 项结果
samples/
└── riverside-reroute-handover.sample.json       # 与 handover JSON 同源归档样本
docs/atlas-sheets/
├── atlas-sheet-01..04.svg                      # 四幅分幅纸张样张
├── atlas-imposition.svg                        # 2×2 拼版
└── atlas-paper-proof.svg                       # show/hide 双态来路核对样张
tools/
├── build_atlas_docs.js                         # 生成上述 JSON（Node 零依赖）
└── make_atlas_sheets.py                        # 独立河网/Dijkstra/RDP 审计 + 10 张 SVG
js/
├── atlas.js                                    # 图册核心（UMD，浏览器+Node）
└── atlas-ui.js                                 # 工作台/折页/地图/改道/模态/画布钩子
tests/run_atlas_checks.js                        # 111 条图册断言
```

## 6. 复跑验证

```bash
node tests/run_checks.js                 # 核心断言：ALL NODE CHECKS PASSED（退出码 0）
node tests/run_atlas_checks.js           # 图册 111 条断言：ATLAS CHECKS: 111 passed
npm run atlas:build                      # 重建 data/atlas 三份图册 JSON + 布局 + 报告
npm run atlas:sheets                     # Python 独立审计 + 生成 docs/atlas-sheets/*.svg
python3 tools/recompute_confluences.py   # 独立复算 + 几何审计，allPass 时退出码 0
python3 tools/make_operation_diagram.py  # 重新生成 docs/operation-guide.svg
```

或一次跑全部 Node 断言：`npm test`（基线 + 图册）。

当前证据：Node 基线 7 组断言全部通过（锁点 ε=0/20/45/80/140 全过；朴素基线在 ε=80
稳定复现五类拓扑丢失；寻路三种方案可算；Python 产物一致性通过）；图册 Node
111 条断言全过（身份/精确坐标、三水位+滑块、双向折页、可达性与不变量签名、
接缝数值与交替、改道计划数值与 v1→v4 状态机、handover 续办、round-trip 深相等、
磁盘产物）；Python 纸张审计 9 项全 pass（22 对 show/hide 签名一致、naive ε=140
对照 T2 删除且 C0 脱接、10 个 SVG 经 XML 解析）。

前端另用无头 Chromium（Playwright）跑通图册 47 项端到端断言且控制台 0 错误、
无 4xx：顶栏/左栏/tab 三入口、tab 与工作台双向折页、枯/常水位逐站状态、
apply 方向错配告警（LEG-UP-01）→fix v3→complete v4、主画布叠加 PIER-ARR/DOCK-RR1
与图层开关守护、纸张模态内联 SVG 与 Python 审计、handover 载入续办、最终成件
PIER-ARR 身份查验、另存下载的 editorState 深相等、刷新后 localStorage 检查点
恢复、真实文件输入重开对齐版本，以及基线画布 39 条 path 与验收页健康。

前端另用无头 Chromium（Playwright）跑通 39 项浏览器冒烟断言且控制台 0 错误：
首屏 8/8 验收与三节点卡、坐标读数/滚轮缩放、图层行↔节点卡↔地图标记双向选择、
四个面板切换、复算页 177.4°/0.54°/allPass、强制经 F1 路线、操作图与原始输入模态、
朴素法 7 项失败与红色剔除虚影、ε=140 梯度、锁点恢复 8/8、用途切换几何不动、
C0 拖动后卡片坐标/偏移实时更新并可一键复位、图层开关、900 px 窄屏布局。
操作图 SVG 经 XML 解析与浏览器渲染双重核对。

## 7. 目录结构

```
.
├── index.html                     # 画布页面（三栏工作台 + 图册工作台根 + 纸张模态）
├── start.sh                       # 一键静态服务器
├── package.json                   # npm 脚本（start/test/atlas:*/recompute/diagram）
├── assets/css/app.css             # 全部样式与地图 SVG 视觉（含 atlas-*/aw-* 图册样式）
├── js/
│   ├── core.js                    # 无 DOM 核心：DP/锁点、模型、验收、寻路（UMD，浏览器+Node）
│   ├── atlas.js                   # 停靠图册核心：河网/水位/折页/接缝/改道状态机/序列化/ProofSVG
│   ├── atlas-ui.js                # 图册 UI：全屏工作台、右栏折页、地图、改道面板、画布叠加钩子
│   └── app.js                     # 相机、SVG 渲染、交互、四个面板、CartoCanvas API
├── data/
│   ├── valley_three_tributaries.geojson   # 权威原始输入（单一事实源）
│   ├── measured_confluences.json          # GNSS-RTK 实测结果
│   ├── confluence_recompute.json          # Python 独立复算产物（画布「独立复算」页读取）
│   └── atlas/                             # 图册 live/handover/final JSON + 布局/报告/审计
├── samples/
│   └── riverside-reroute-handover.sample.json  # 岸边改道接手样本归档
├── tools/
│   ├── recompute_confluences.py   # 独立复算 + 几何审计
│   ├── make_operation_diagram.py  # 操作图 SVG 生成器
│   ├── build_atlas_docs.js        # 图册 JSON 成件生成器
│   └── make_atlas_sheets.py        # 图册纸张 SVG + 独立河网/Dijkstra/RDP 审计
├── docs/
│   ├── operation-guide.svg        # 交汇节点位置操作图（生成产物）
│   └── atlas-sheets/              # 四幅分幅 + 拼版 + 双态核对样张（生成产物）
└── tests/
    ├── run_checks.js              # Node 基线可复跑验收
    └── run_atlas_checks.js        # Node 图册 111 条验收
```

## 8. 技术说明

- 无构建步骤、无外部 CDN/字体/图片依赖；操作图为本地生成的 SVG。
- 地图采用地图坐标相机 + 手工逆变换，SVG 内所有线宽、字号、标记半径均为
  屏幕像素常量，缩放时制图符号不随比例尺变形（线宽滑块另乘 `strokeScale`）。
- 若需在无浏览器环境做冒烟，核心逻辑可直接 `node tests/run_checks.js`；
  前端交互建议用任意现代浏览器打开上述地址实测。
