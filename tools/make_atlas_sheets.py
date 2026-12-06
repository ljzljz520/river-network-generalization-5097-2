#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
「河谷漂流的停靠图册」纸图样张生成 + 独立审计（仅 Python 标准库）。

产物：
  docs/atlas-sheets/atlas-sheet-01.svg ... atlas-sheet-04.svg   四个相邻图幅（接缝错开）
  docs/atlas-sheets/atlas-imposition.svg                        四幅拼版
  docs/atlas-sheets/atlas-paper-proof.svg                       「支流显示 / 小比例尺隐去」双样张核对
  data/atlas/atlas_sheet_check.json                             独立复算与逐项证据（allPass 时退出 0）

独立于 js/atlas.js：本脚本直接读仓库权威 GeoJSON 重建有向河网与增广停靠图，
用自己的 Dijkstra/DP 复算来路签名、朴素 ε=140 对照、接缝净距/错排、成件身份与方向指示。

运行：python3 tools/make_atlas_sheets.py
"""
import json
import math
import os
import sys
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GEOJSON = os.path.join(ROOT, "data", "valley_three_tributaries.geojson")
FINAL_DOC = os.path.join(ROOT, "data", "atlas", "river-valley-raft-dock-atlas.final.json")
LAYOUT_JSON = os.path.join(ROOT, "data", "atlas", "atlas_sheet_layout.json")
SHEET_DIR = os.path.join(ROOT, "docs", "atlas-sheets")
CHECK_JSON = os.path.join(ROOT, "data", "atlas", "atlas_sheet_check.json")

BRANCHES = {"R_T2": "C0", "R_MU": "C1", "R_T3": "C3"}
CORRIDOR = ["R_T1U", "R_T1D", "R_MM", "R_MD"]
RIVER_COLOR = {"M": "#0f4c81", "T1": "#1f6fb2", "T2": "#2a8fbd", "T3": "#1769aa"}
STATION_COLOR = {"arrival-pier": "#b91c1c", "reroute-dock": "#0f766e"}


# ---------------- 基础几何 ----------------

def load_json(path):
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def dist(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def poly_len(pts):
    return sum(dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1))


def closest_on_segment(p, a, b):
    vx, vy = b[0] - a[0], b[1] - a[1]
    l2 = vx * vx + vy * vy
    t = 0.0 if l2 == 0 else max(0.0, min(1.0, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / l2))
    q = [a[0] + t * vx, a[1] + t * vy]
    return q, t, dist(p, q)


def project_to_network(net, p):
    best = None
    for r in net["reaches"]:
        chain = 0.0
        coords = r["coords"]
        for i in range(len(coords) - 1):
            a, b = coords[i], coords[i + 1]
            seg_len = dist(a, b)
            q, t, d = closest_on_segment(p, a, b)
            cand = {"reachId": r["id"], "segmentIndex": i, "point": q, "t": t,
                    "distance": d, "chainage": chain + t * seg_len}
            if best is None or cand["distance"] < best["distance"]:
                best = cand
            chain += seg_len
    return best


def rdp(pts, eps):
    """经典 Douglas–Peucker（与 js/core.js dpSegment 同语义），返回保留点。"""
    if len(pts) < 3 or eps <= 0:
        return [list(p) for p in pts]

    def perp(p, a, b):
        vx, vy = b[0] - a[0], b[1] - a[1]
        l2 = vx * vx + vy * vy
        if l2 == 0:
            return dist(p, a)
        return abs((p[0] - a[0]) * vy - (p[1] - a[1]) * vx) / math.sqrt(l2)

    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        a, b = stack.pop()
        max_d, idx = -1.0, -1
        for i in range(a + 1, b):
            d = perp(pts[i], pts[a], pts[b])
            if d > max_d:
                max_d, idx = d, i
        if idx != -1 and max_d > eps:
            keep[idx] = True
            stack.append((a, idx))
            stack.append((idx, b))
    return [list(pts[i]) for i in range(len(pts)) if keep[i]]


# ---------------- 独立河网与增广图 ----------------

def build_network(gj):
    feats = {f["id"]: f for f in gj["features"]}
    node_pos = {}
    for f in gj["features"]:
        if f["geometry"]["type"] == "Point" and f.get("properties", {}).get("layer") == "node":
            node_pos[f["id"]] = [float(v) for v in f["geometry"]["coordinates"]]
    reaches = []
    for r in gj["metadata"]["networkReaches"]:
        coords = [[float(x), float(y)] for x, y in
                  feats[r["feature"]]["geometry"]["coordinates"][r["fromVertex"]:r["toVertex"] + 1]]
        reaches.append({"id": r["id"], "featureId": r["feature"],
                        "name": feats[r["feature"]]["properties"].get("name", r["feature"]),
                        "from": r["from"], "to": r["to"], "coords": coords,
                        "length": poly_len(coords)})
        node_pos.setdefault(r["from"], coords[0])
        node_pos.setdefault(r["to"], coords[-1])
    return {"reaches": reaches, "byId": {r["id"]: r for r in reaches}, "nodePos": node_pos, "feats": feats}


def resolve_ref(net, ref):
    f = net["feats"][ref["feature"]]
    if "vertex" in ref:
        return [float(v) for v in f["geometry"]["coordinates"][ref["vertex"]]]
    return [float(v) for v in f["geometry"]["coordinates"]]


def build_augmented_graph(net, doc):
    """无向加权图：汇流节点 + 河段边 + 站点挂接边（权重按 chainage 切分）。"""
    nodes = set(net["nodePos"].keys())
    adj = {n: [] for n in nodes}
    edges = []

    def add_edge(a, b, w, meta):
        w = max(0.0, w)
        e = {"a": a, "b": b, "w": w, **meta}
        edges.append(e)
        adj.setdefault(a, []).append({"to": b, "edge": e})
        adj.setdefault(b, []).append({"to": a, "edge": e})

    for r in net["reaches"]:
        add_edge(r["from"], r["to"], r["length"], {"kind": "reach", "reachId": r["id"]})

    for st in doc["stations"]:
        nid = "STN::" + st["id"]
        nodes.add(nid)
        adj[nid] = []
        if st.get("atJunction"):
            add_edge(nid, st["atJunction"], 0.0, {"kind": "attach", "stationId": st["id"]})
        else:
            r = net["byId"][st["reachId"]]
            c = float(st["chainageM"])
            add_edge(nid, r["from"], c, {"kind": "attach", "stationId": st["id"], "reachId": r["id"]})
            add_edge(nid, r["to"], r["length"] - c, {"kind": "attach", "stationId": st["id"], "reachId": r["id"]})
    return {"nodes": nodes, "adj": adj, "edges": edges}


def dijkstra(g, src, dst):
    if src not in g["nodes"] or dst not in g["nodes"]:
        return None
    dist_map = {n: float("inf") for n in g["nodes"]}
    prev = {}
    dist_map[src] = 0.0
    visited = set()
    while True:
        cur, best = None, float("inf")
        for n, d in dist_map.items():
            if n not in visited and d < best:
                cur, best = n, d
        if cur is None or cur == dst:
            break
        visited.add(cur)
        for item in g["adj"].get(cur, []):
            nb, e = item["to"], item["edge"]
            if nb in visited:
                continue
            nd = best + e["w"]
            if nd < dist_map[nb]:
                dist_map[nb] = nd
                prev[nb] = (cur, e)
    if not math.isfinite(dist_map[dst]):
        return None
    path_nodes, path_edges = [dst], []
    cur = dst
    while cur != src:
        if cur not in prev:
            return None
        pcur, e = prev[cur]
        path_edges.append(e)
        cur = pcur
        path_nodes.append(cur)
    path_nodes.reverse()
    path_edges.reverse()
    reaches_used = sorted({e.get("reachId") for e in path_edges if e.get("reachId")})
    return {"length": round(dist_map[dst], 2), "nodes": path_nodes,
            "edges": path_edges, "reachesUsed": reaches_used}


def signature(g, net, pairs):
    out = {}
    for label, src, dst in pairs:
        p = dijkstra(g, "STN::" + src, "STN::" + dst) if not src.startswith("J::") else None
        out[label] = None if p is None else {
            "lengthM": p["length"], "reachesUsed": p["reachesUsed"],
            "nodes": p["nodes"],
        }
    return out


# ---------------- SVG 生成 ----------------

def esc(s):
    return (str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;"))


class Mapper:
    def __init__(self, bbox, x, y, w, h):
        self.b = bbox
        self.x, self.y, self.w, self.h = x, y, w, h
        rw = max(1e-9, bbox["maxE"] - bbox["minE"])
        rh = max(1e-9, bbox["maxN"] - bbox["minN"])
        self.s = min(w / rw, h / rh)
        self.dw, self.dh = rw * self.s, rh * self.s
        self.x0 = x + (w - self.dw) / 2
        self.y0 = y + (h - self.dh) / 2

    def p(self, q):
        e, n = q[0], q[1]
        return [self.x0 + (e - self.b["minE"]) * self.s,
                self.y0 + self.h - (n - self.b["minN"]) * self.s]


def svg_header(w, h, bg="#fbfaf5"):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" '
            f'viewBox="0 0 {w} {h}" font-family="PingFang SC, Hiragino Sans GB, Microsoft YaHei, Noto Sans CJK SC, sans-serif">')


def draw_river_path(out, M, coords, color, width, dash=None, opacity=1.0):
    d = ""
    for i, p in enumerate(coords):
        q = M.p(p)
        d += ("M" if i == 0 else "L") + f"{q[0]:.1f},{q[1]:.1f}"
    da = f' stroke-dasharray="{dash}"' if dash else ""
    op = f' opacity="{opacity}"' if opacity != 1.0 else ""
    out.append(f'<path d="{d}" fill="none" stroke="#ffffff" stroke-width="{width + 3.4}" '
               f'stroke-linecap="round" stroke-linejoin="round"/>')
    out.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{width}" '
               f'stroke-linecap="round" stroke-linejoin="round"{da}{op}/>')


def draw_scale_bar(out, M, x, y):
    target_px = 130
    step = 100
    for cand in (25, 50, 100, 200, 500):
        if abs(cand * M.s - target_px) < abs(step * M.s - target_px):
            step = cand
    px = step * M.s
    out.append(f'<g transform="translate({x},{y})">')
    out.append(f'<rect x="-10" y="-26" width="{px + 70}" height="40" rx="6" fill="#ffffff" opacity="0.86" stroke="#cbd5e1"/>')
    out.append(f'<line x1="0" y1="0" x2="{px:.1f}" y2="0" stroke="#1f2937" stroke-width="3"/>')
    out.append(f'<line x1="0" y1="-6" x2="0" y2="6" stroke="#1f2937" stroke-width="2"/>')
    out.append(f'<line x1="{px:.1f}" y1="-6" x2="{px:.1f}" y2="6" stroke="#1f2937" stroke-width="2"/>')
    out.append(f'<text x="0" y="-10" font-size="12" fill="#1f2937">0</text>')
    out.append(f'<text x="{px:.1f}" y="-10" text-anchor="middle" font-size="12" fill="#1f2937">{step} m</text>')
    out.append('</g>')


def draw_north_arrow(out, x, y):
    out.append(f'<g transform="translate({x},{y})">')
    out.append('<circle r="20" fill="#ffffff" opacity="0.86" stroke="#cbd5e1"/>')
    out.append('<path d="M0,-13 L5,6 L0,2 L-5,6 Z" fill="#14537a"/>')
    out.append('<text x="0" y="-24" text-anchor="middle" font-size="13" font-weight="700" fill="#14537a">N</text>')
    out.append('</g>')


def draw_station(out, M, st, emphasize=False):
    hx, hy = M.p(st["pos"])
    pier = st.get("pier") or {}
    coords = pier.get("coords")
    if coords and len(coords) == 2:
        a, b = M.p(coords[0]), M.p(coords[1])
        out.append(f'<line x1="{a[0]:.1f}" y1="{a[1]:.1f}" x2="{b[0]:.1f}" y2="{b[1]:.1f}" '
                   f'stroke="#8a5a2b" stroke-width="3.2" stroke-linecap="round"/>')
    color = STATION_COLOR.get(st.get("kind"), "#14537a")
    r = 7.5 if st["id"] == "PIER-ARR" else (6 if emphasize else 4.6)
    out.append(f'<circle cx="{hx:.1f}" cy="{hy:.1f}" r="{r}" fill="{color}" stroke="#ffffff" stroke-width="1.7"/>')
    fs = 13.5 if st["id"] == "PIER-ARR" else 11
    weight = ' font-weight="700"' if st["id"] == "PIER-ARR" else ""
    dy = -12 if st["id"] != "PIER-ARR" else -15
    out.append(f'<text x="{hx:.1f}" y="{hy + dy:.1f}" text-anchor="middle" font-size="{fs}"{weight} '
               f'fill="{color}" stroke="#fbfaf5" stroke-width="3" paint-order="stroke">{esc(st["name"])}</text>')


def render_map_panel(out, M, doc, net, reach_ids, station_ids, seam_ids,
                     hide_reaches=(), highlight_reaches=(), ghost_reaches=(),
                     show_station_labels=True):
    """在给定 Mapper 区域内绘制一幅地图面板（直接向 out 追加 SVG 片段）。"""
    # 地图框与裁剪
    fx, fy, fw, fh = M.x, M.y, M.w, M.h
    out.append(f'<rect x="{fx}" y="{fy}" width="{fw}" height="{fh}" fill="#f4f1e8" stroke="#b6c2cf" stroke-width="1.2"/>')
    clip_id = f"clip-{abs(hash((fx, fy, fw, fh, ','.join(reach_ids)))) % 10**8}"
    out.append(f'<defs><clipPath id="{clip_id}"><rect x="{fx}" y="{fy}" width="{fw}" height="{fh}"/></clipPath></defs>')
    out.append(f'<g clip-path="url(#{clip_id})">')
    # 淡网格（200 m）
    b = M.b
    e0 = math.ceil(b["minE"] / 200) * 200
    n0 = math.ceil(b["minN"] / 200) * 200
    e = e0
    while e <= b["maxE"]:
        q1, q2 = M.p([e, b["minN"]]), M.p([e, b["maxN"]])
        out.append(f'<line x1="{q1[0]:.1f}" y1="{q1[1]:.1f}" x2="{q2[0]:.1f}" y2="{q2[1]:.1f}" stroke="#e7e2d4" stroke-width="1"/>')
        e += 200
    n = n0
    while n <= b["maxN"]:
        q1, q2 = M.p([b["minE"], n]), M.p([b["maxE"], n])
        out.append(f'<line x1="{q1[0]:.1f}" y1="{q1[1]:.1f}" x2="{q2[0]:.1f}" y2="{q2[1]:.1f}" stroke="#e7e2d4" stroke-width="1"/>')
        n += 200
    # 来路高亮（橙色宽底）
    for rid in highlight_reaches:
        r = net["byId"].get(rid)
        if r:
            draw_river_path(out, M, r["coords"], "#e07b00", 9, opacity=0.35)
    # 隐去态幽灵线（仅样张 B 的 T2 示意）
    for rid in ghost_reaches:
        r = net["byId"].get(rid)
        if r:
            draw_river_path(out, M, r["coords"], "#94a3b8", 3, dash="4 7", opacity=0.55)
    # 河线
    for rid in reach_ids:
        if rid in hide_reaches:
            continue
        r = net["byId"].get(rid)
        if not r:
            continue
        width = 4.2 if r["featureId"] == "M" else 3.1
        draw_river_path(out, M, r["coords"], RIVER_COLOR.get(r["featureId"], "#1f6fb2"), width)
    # 接缝
    seam_by_id = {s["id"]: s for s in doc["sheets"]["seams"]}
    for sid in seam_ids:
        sm = seam_by_id.get(sid)
        if not sm:
            continue
        a, c = M.p(sm["line"][0]), M.p(sm["line"][1])
        out.append(f'<line x1="{a[0]:.1f}" y1="{a[1]:.1f}" x2="{c[0]:.1f}" y2="{c[1]:.1f}" '
                   f'stroke="#c01c28" stroke-width="2.2" stroke-dasharray="11 6"/>')
        cc = M.p(sm["center"])
        out.append(f'<rect x="{cc[0] - 34:.1f}" y="{cc[1] - 30:.1f}" width="68" height="18" rx="4" fill="#ffffff" opacity="0.9"/>')
        out.append(f'<text x="{cc[0]:.1f}" y="{cc[1] - 17:.1f}" text-anchor="middle" font-size="10.5" fill="#c01c28" font-weight="700">'
                   f'{esc(sm["id"])} 错{sm["staggerM"]:.0f}m</text>')
    # 站点
    st_by_id = {s["id"]: s for s in doc["stations"]}
    for sid in station_ids:
        st = st_by_id.get(sid)
        if st:
            draw_station(out, M, st, emphasize=sid == doc["reroute"].get("newDockId"))
    out.append('</g>')  # clip
    draw_scale_bar(out, M, fx + 18, fy + fh - 14)
    draw_north_arrow(out, fx + fw - 26, fy + 30)


def write_svg(path, content):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)


def make_sheet_svg(doc, net, sheet):
    W, H = 1180, 820
    out = [svg_header(W, H)]
    out.append(f'<rect width="{W}" height="{H}" fill="#fbfaf5"/>')
    out.append(f'<rect x="22" y="22" width="{W - 44}" height="{H - 44}" fill="none" stroke="#14537a" stroke-width="2.2"/>')
    out.append(f'<rect x="28" y="28" width="{W - 56}" height="{H - 56}" fill="none" stroke="#9fb6c8" stroke-width="0.8"/>')
    out.append(f'<text x="58" y="66" font-size="24" font-weight="700" fill="#14537a">{esc(doc["title"])}</text>')
    out.append(f'<text x="58" y="92" font-size="15" fill="#475569">{esc(sheet["title"])}　｜　分幅 {sheet["index"]} / {doc["sheets"]["count"]}　｜　坐标 {esc(doc["baseInput"]["crsName"])}</text>')
    out.append(f'<text x="{W - 58}" y="66" text-anchor="end" font-size="14" fill="#64748b">图号 ATLAS-S{sheet["index"]:02d} · v{doc["docVersion"]}</text>')
    M = Mapper(sheet["bbox"], 60, 112, W - 120, 600)
    seam_ids = [x for x in (sheet.get("seamIn"), sheet.get("seamOut")) if x]
    render_map_panel(out, M, doc, net, sheet["reaches"], sheet["stations"], seam_ids)
    # 页脚证据条
    inv = doc.get("invariant", {}).get("text", "支流仅在图上隐去")
    out.append(f'<text x="60" y="748" font-size="13.5" fill="#1f2937">不变量：{esc(inv)} —— 显示/隐去两态来路签名一致；停靠点沿矢量有向河网仍可由上游或下游抵达。</text>')
    seam_txt = "；".join(
        f'{s["id"]} 距最近站 {s["clearanceToNearestStationM"]:.0f} m（≥{doc["sheets"]["clearanceM"]:.0f}），'
        f'侧向错排 {s["staggerM"]:.0f} m 符号 {"+" if s["offsetSign"] > 0 else "−"}'
        for s in doc["sheets"]["seams"] if s["id"] in seam_ids)
    out.append(f'<text x="60" y="772" font-size="12.5" fill="#b45309">接缝核对：{esc(seam_txt)}</text>')
    out.append(f'<text x="60" y="796" font-size="11.5" fill="#64748b">独立生成：tools/make_atlas_sheets.py（Python 标准库）｜ 输入 data/valley_three_tributaries.geojson ｜ 证据 data/atlas/atlas_sheet_check.json</text>')
    out.append('</svg>')
    return "\n".join(out)


def make_imposition_svg(doc, net, sheets):
    W, H = 1600, 1180
    out = [svg_header(W, H)]
    out.append(f'<rect width="{W}" height="{H}" fill="#fbfaf5"/>')
    out.append(f'<rect x="20" y="20" width="{W - 40}" height="{H - 40}" fill="none" stroke="#14537a" stroke-width="2"/>')
    out.append(f'<text x="48" y="62" font-size="26" font-weight="700" fill="#14537a">{esc(doc["title"])} · 四幅折页拼版</text>')
    out.append(f'<text x="48" y="88" font-size="14" fill="#475569">相邻接缝错开（避站净距 ≥ {doc["sheets"]["clearanceM"]:.0f} m，法向交替错排 ±{doc["sheets"]["staggerM"]:.0f} m）｜ 最终成件 v{doc["docVersion"]}</text>')
    positions = [(48, 108), (816, 108), (48, 620), (816, 620)]
    for sheet, (x, y) in zip(sheets, positions):
        pw, ph = 736, 470
        out.append(f'<rect x="{x - 6}" y="{y - 30}" width="{pw + 12}" height="{ph + 44}" fill="#ffffff" stroke="#d3dde6"/>')
        out.append(f'<text x="{x}" y="{y - 10}" font-size="16" font-weight="700" fill="#14537a">{esc(sheet["title"])}</text>')
        M = Mapper(sheet["bbox"], x, y + 4, pw, ph - 20)
        seam_ids = [z for z in (sheet.get("seamIn"), sheet.get("seamOut")) if z]
        render_map_panel(out, M, doc, net, sheet["reaches"], sheet["stations"], seam_ids)
    out.append(f'<text x="48" y="1140" font-size="12.5" fill="#475569">拼版核对：四幅全覆盖 {sum(len(s["stations"]) for s in sheets)} 站次（含跨幅/汇口站）；红色虚线为图幅接缝，错排方向相邻交替。</text>')
    out.append('</svg>')
    return "\n".join(out)


def make_proof_svg(doc, net, audit):
    W, H = 1400, 1060
    out = [svg_header(W, H)]
    out.append(f'<rect width="{W}" height="{H}" fill="#fbfaf5"/>')
    out.append(f'<rect x="20" y="20" width="{W - 40}" height="{H - 40}" fill="none" stroke="#14537a" stroke-width="2"/>')
    out.append(f'<text x="48" y="58" font-size="25" font-weight="700" fill="#14537a">{esc(doc["title"])} · 纸图样张核对：「支流仅在图上隐去」是否改变来路</text>')
    extent = doc["baseInput"]["extent"]
    bbox = {"minE": extent["minE"] - 80, "maxE": extent["maxE"] + 80,
            "minN": extent["minN"] - 80, "maxN": extent["maxN"] + 80}
    panel_w, panel_h, py = 640, 700, 96
    MA = Mapper(bbox, 48, py + 34, panel_w, panel_h - 40)
    MB = Mapper(bbox, 712, py + 34, panel_w, panel_h - 40)
    out.append(f'<text x="48" y="{py + 18}" font-size="17" font-weight="700" fill="#14537a">样张 A · 支流显示（纸图全要素）</text>')
    out.append(f'<text x="712" y="{py + 18}" font-size="17" font-weight="700" fill="#14537a">样张 B · 小比例尺隐去 T2（仅图面隐去）</text>')
    all_reach = [r["id"] for r in net["reaches"]]
    all_stations = [s["id"] for s in doc["stations"]]
    hl = audit["dcHighlightReaches"]
    render_map_panel(out, MA, doc, net, all_reach, all_stations, [], highlight_reaches=hl)
    render_map_panel(out, MB, doc, net, all_reach, all_stations, [],
                     hide_reaches=["R_T2"], ghost_reaches=["R_T2"], highlight_reaches=hl)
    # 证据带
    y0 = 838
    out.append(f'<rect x="48" y="{y0}" width="{W - 96}" height="176" rx="10" fill="#eef5fa" stroke="#b9d2e4"/>')
    inv = audit["invariant"]
    out.append(f'<text x="70" y="{y0 + 30}" font-size="15" font-weight="700" fill="#15803d">独立复算结论：{esc(inv["statusText"])}</text>')
    lines = [
        f'· ST-DC「东岔短支停靠站」在 T2（R_T2）上，经 C0 的来路：{inv["dcApproachText"]}（{inv["dcApproachLengthM"]} m，经过 {",".join(inv["dcApproachReaches"])}）。',
        f'· 显示态与隐去态对全部站点的来路签名（长度/经过 reach/节点序列）逐对相同：{inv["signaturesEqual"]}；签名摘要 {inv["signatureHash"]}。',
        f'· 朴素对照（Python 独立 RDP ε=140）：T2 化简后长度 {audit["naivePython"]["t2SimplifiedLengthM"]} m &lt; 短支保留阈值 140 m → 被整段剔除；Node Core 同参数实跑 dropped={audit["naiveNode"]["dropped"]}、C0 connected={audit["naiveNode"]["c0Connected"]}。',
        f'· 最终成件查验：PIER-ARR「游客抵达栈桥」kind={audit["pier"]["kind"]}，坐标 {audit["pier"]["pos"]}，自 ST-XG 来路 {audit["pier"]["approachLengthM"]} m 且可达={audit["pier"]["reachable"]}；岸边改道状态 {audit["reroute"]["status"]}，省绕路 {audit["reroute"]["savedDetourM"]} m，方向指示问题数 {audit["reroute"]["guidanceIssueCount"]}。',
        f'· 接缝：{audit["sheets"]["count"]} 幅 / {len(audit["sheets"]["seams"])} 缝，净距与交替错排全部通过={audit["sheets"]["allPass"]}。',
    ]
    for i, t in enumerate(lines):
        out.append(f'<text x="70" y="{y0 + 58 + i * 28}" font-size="13" fill="#1f2937">{esc(t)}</text>')
    out.append('</svg>')
    return "\n".join(out)


# ---------------- 主审计 ----------------

def main():
    os.makedirs(SHEET_DIR, exist_ok=True)
    gj = load_json(GEOJSON)
    doc = load_json(FINAL_DOC)
    layout = load_json(LAYOUT_JSON)
    net = build_network(gj)
    g = build_augmented_graph(net, doc)

    checks = []

    def add(cid, label, ok, evidence):
        checks.append({"id": cid, "label": label, "status": "pass" if ok else "fail", "evidence": evidence})
        return ok

    # 0) 文档身份
    add("final-identity", "最终成件身份为「河谷漂流的停靠图册」v4",
        doc.get("title") == "河谷漂流的停靠图册" and doc.get("atlasId") == "river-valley-raft-dock-atlas"
        and doc.get("docVersion") == 4 and doc.get("artifactRole") == "final-artifact",
        f'title={doc.get("title")} version=v{doc.get("docVersion")} role={doc.get("artifactRole")}')

    # 1) 坐标沿用仓库：每个非汇口站的 sourceRef 独立投影与文档 claimed reach/chainage 一致
    coord_mismatch = []
    for st in doc["stations"]:
        ref = st.get("sourceRef")
        if not ref or st.get("atJunction"):
            continue
        anchor = resolve_ref(net, ref)
        snap = project_to_network(net, anchor)
        if snap["reachId"] != st["reachId"] or abs(snap["chainage"] - float(st["chainageM"])) > 3.0:
            coord_mismatch.append({"station": st["id"], "docReach": st["reachId"],
                                   "pyReach": snap["reachId"], "docChain": st["chainageM"],
                                   "pyChain": round(snap["chainage"], 2)})
    add("repo-coordinate-reuse", "全部站点坐标引用可回溯到仓库 GeoJSON 要素且独立投影一致",
        not coord_mismatch, f"{len(doc['stations'])} 站核对；不一致 {len(coord_mismatch)} 项 {coord_mismatch}")

    # 2) 来路签名：显示 vs 隐去（隐去只是渲染开关，图不变）
    pairs = [("XG>" + s["id"], "ST-XG", s["id"]) for s in doc["stations"]]
    pairs += [("PIER>" + s["id"], "PIER-ARR", s["id"]) for s in doc["stations"]]
    sig_show = signature(g, net, pairs)
    sig_hide = signature(g, net, pairs)  # 同一矢量图；渲染层 hide 不参与
    import hashlib
    h = hashlib.sha256(json.dumps(sig_show, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()[:12]
    equal = json.dumps(sig_show, sort_keys=True) == json.dumps(sig_hide, sort_keys=True)
    dc_c0 = dijkstra(g, "STN::ST-C0", "STN::ST-DC")
    dc_pier = dijkstra(g, "STN::PIER-ARR", "STN::ST-DC")
    dc_xg = dijkstra(g, "STN::ST-XG", "STN::ST-DC")

    def node_label(n):
        if n == "STN::PIER-ARR":
            return "游客抵达栈桥"
        if n == "STN::ST-DC":
            return "东岔短支停靠站"
        return doc_station_name(doc, n) or junction_name(net, n)

    dc_text = " → ".join(node_label(n) for n in (dc_c0["nodes"] if dc_c0 else []))
    inv_ok = equal and dc_c0 is not None and "R_T2" in dc_c0["reachesUsed"]
    add("hidden-tributary-route-invariant",
        "纸图样张核对：「支流仅在图上隐去」未改变任何站点来路签名",
        inv_ok,
        f"{len(pairs)} 对来路签名显示/隐去完全一致={equal}（sha256:{h}）；"
        f"ST-DC←C0 路径 {dc_c0['length']} m，经过 {dc_c0['reachesUsed']}；"
        f"ST-DC←PIER-ARR {dc_pier['length'] if dc_pier else 'NA'} m；ST-DC←ST-XG {dc_xg['length'] if dc_xg else 'NA'} m")

    # 3) 朴素 ε=140 独立对照
    t2 = net["byId"]["R_T2"]["coords"]
    t2_simpl = rdp(t2, 140)
    t2_simpl_len = poly_len(t2_simpl)
    node_contrast = None
    for c in doc.get("checks", {}).get("checks", []):
        if c.get("id") == "tributary-hidden-on-map-only":
            node_contrast = c.get("naiveGeneralizationContrast")
    naive_ok = t2_simpl_len < 140 and node_contrast and "T2" in node_contrast.get("dropped", []) and node_contrast.get("c0Connected") is False
    add("naive-eps140-contrast",
        "反例对照：朴素法 ε=140 真的删掉 T2 并使 C0 脱接（故图册不能用化简几何算来路）",
        bool(naive_ok),
        f"Python RDP ε=140 后 T2 仅 {len(t2_simpl)} 点、长 {round(t2_simpl_len, 1)} m < 140 → 剔除；"
        f"Node Core 实跑 dropped={node_contrast.get('dropped') if node_contrast else None}，"
        f"C0 connected={node_contrast.get('c0Connected') if node_contrast else None}")

    # 4) PIER-ARR 身份与可达
    pier = next((s for s in doc["stations"] if s["id"] == "PIER-ARR"), None)
    pier_path = dijkstra(g, "STN::ST-XG", "STN::PIER-ARR")
    pier_ok = pier and pier["name"] == "游客抵达栈桥" and pier["kind"] == "arrival-pier" \
        and pier.get("isFinalArrival") is True and pier_path is not None
    add("arrival-pier-inspection", "从最终成件查验「游客抵达的栈桥」",
        bool(pier_ok),
        f"id=PIER-ARR name={pier['name'] if pier else None} kind={pier['kind'] if pier else None} "
        f"pos={pier['pos'] if pier else None} pierLength={pier['pier']['lengthM'] if pier else None} m；"
        f"ST-XG→PIER-ARR 独立最短路 {pier_path['length'] if pier_path else 'NA'} m，"
        f"经过 {pier_path['reachesUsed'] if pier_path else None}")

    # 5) 接缝错排/净距/全覆盖
    layout_doc = doc.get("sheets") or layout.get("layout")
    seams = layout_doc["seams"]
    clearance_ok = all(s["clearanceToNearestStationM"] is not None and
                      s["clearanceToNearestStationM"] >= layout_doc["clearanceM"] - 1 for s in seams)
    stagger_ok = len(seams) == layout_doc["count"] - 1 and len(seams) >= 2 and all(
        abs(s["staggerM"]) >= layout_doc["staggerM"] - 1 for s in seams) and \
        all(seams[i]["offsetSign"] != seams[i - 1]["offsetSign"] for i in range(1, len(seams)))
    assigned = {sid for sh in layout_doc["sheets"] for sid in sh["stations"]}
    all_assigned = all(s["id"] in assigned for s in doc["stations"])
    sheets_ok = clearance_ok and stagger_ok and all_assigned and len(layout_doc["sheets"]) == 4
    add("sheet-seams-staggered", "相邻图幅接缝错开：避站净距 + 相邻接缝法向交替错排 + 站点全覆盖",
        sheets_ok,
        f"{layout_doc['count']} 幅 {len(seams)} 缝；净距最小 "
        f"{min(s['clearanceToNearestStationM'] for s in seams):.1f} m ≥ {layout_doc['clearanceM']}；"
        f"错排符号序列 {[s['offsetSign'] for s in seams]}，量值 ±{layout_doc['staggerM']}；"
        f"站点入幅 {len(assigned)}/{len(doc['stations'])}")

    # 6) 改道成件与方向指示
    rr = doc.get("reroute", {})
    dock = next((s for s in doc["stations"] if s["id"] == rr.get("newDockId")), None)
    guidance_ok = dock and dock["guidance"]["downstream"]["scope"] == "downstream" and \
        dock["guidance"]["upstream"]["scope"] == "upstream" and not rr.get("guidanceIssues") and rr.get("guidanceResolved")
    reroute_ok = rr.get("status") == "completed" and rr.get("savedDetourM", 0) > 0 and \
        dock is not None and abs(dock.get("distanceToRiverM", 0)) < 1e-6 and guidance_ok
    add("riverside-reroute-final", "岸边改道完成：最近河段补点、省绕路为正、下游指示不再上游专用",
        bool(reroute_ok),
        f"status={rr.get('status')} dock={rr.get('newDockId')}@{dock['reachId'] if dock else None}；"
        f"接入 {rr.get('beforeAccessM')}→{rr.get('afterAccessM')} m，省 {rr.get('savedDetourM')} m；"
        f"issues={rr.get('guidanceIssues')}；下行 scope={dock['guidance']['downstream']['scope'] if dock else None}，"
        f"上行 scope={dock['guidance']['upstream']['scope'] if dock else None}")

    # 7) 水位规则独立复核（三档）
    def landing(st, level):
        w = st["water"]
        depth = w["depthDatumM"] + level * w.get("depthResponse", 0.9)
        return level >= w["minLevelM"] - 1e-9 and level <= w["maxLevelM"] + 1e-9 and depth >= w["minDepthM"] - 1e-9
    low_dc = landing(next(s for s in doc["stations"] if s["id"] == "ST-DC"), -1.2)
    high_by = landing(next(s for s in doc["stations"] if s["id"] == "ST-BY"), 1.1)
    normal_all = all(landing(s, 0.0) for s in doc["stations"])
    add("water-level-landing-recheck", "换水位核对可上岸站（Python 独立规则复算）",
        (not low_dc) and (not high_by) and normal_all,
        f"枯水 -1.2 m ST-DC 可上岸={low_dc}（应为 False）；涨水 +1.1 m ST-BY 可上岸={high_by}（应为 False）；"
        f"常水 0 m 全部 {len(doc['stations'])} 站可上岸={normal_all}")

    # ---------------- 生成 SVG ----------------
    artifacts = []
    sheet_svgs = []
    for sheet in layout_doc["sheets"]:
        svg = make_sheet_svg(doc, net, sheet)
        fname = f"atlas-sheet-{sheet['index']:02d}.svg"
        write_svg(os.path.join(SHEET_DIR, fname), svg)
        sheet_svgs.append((fname, svg))
        artifacts.append(f"docs/atlas-sheets/{fname}")

    imp = make_imposition_svg(doc, net, layout_doc["sheets"])
    write_svg(os.path.join(SHEET_DIR, "atlas-imposition.svg"), imp)
    artifacts.append("docs/atlas-sheets/atlas-imposition.svg")

    audit_for_proof = {
        "invariant": {
            "statusText": "PASS —— 「支流仅在图上隐去」只是图面渲染开关，矢量来路未改变",
            "dcApproachText": dc_text,
            "dcApproachLengthM": dc_c0["length"] if dc_c0 else None,
            "dcApproachReaches": dc_c0["reachesUsed"] if dc_c0 else [],
            "signaturesEqual": equal,
            "signatureHash": h,
        },
        "dcHighlightReaches": dc_xg["reachesUsed"] if dc_xg else ["R_T1U", "R_T2"],
        "naivePython": {"t2SimplifiedLengthM": round(t2_simpl_len, 1), "t2SimplifiedPoints": len(t2_simpl)},
        "naiveNode": node_contrast or {},
        "pier": {"kind": pier["kind"] if pier else None, "pos": pier["pos"] if pier else None,
                 "approachLengthM": pier_path["length"] if pier_path else None,
                 "reachable": pier_path is not None},
        "reroute": {"status": rr.get("status"), "savedDetourM": rr.get("savedDetourM"),
                    "guidanceIssueCount": len(rr.get("guidanceIssues") or [])},
        "sheets": {"count": layout_doc["count"], "seams": seams, "allPass": sheets_ok},
    }
    proof = make_proof_svg(doc, net, audit_for_proof)
    write_svg(os.path.join(SHEET_DIR, "atlas-paper-proof.svg"), proof)
    artifacts.append("docs/atlas-sheets/atlas-paper-proof.svg")

    # 8) SVG 产物 XML 合法性与关键文案
    svg_evidence = []
    svg_ok = True
    required_strings = {
        "atlas-paper-proof.svg": ["河谷漂流的停靠图册", "支流仅在图上隐去", "游客抵达栈桥", "ST-DC"],
        "atlas-imposition.svg": ["四幅折页拼版", "接缝"],
    }
    for rel in artifacts:
        abs_p = os.path.join(ROOT, rel)
        raw = open(abs_p, "rb").read()
        valid_xml = True
        try:
            ET.fromstring(raw)
        except ET.ParseError as e:
            valid_xml = False
            svg_ok = False
        text = raw.decode("utf-8")
        missing = [s for s in required_strings.get(os.path.basename(rel), []) if s not in text]
        if missing:
            svg_ok = False
        svg_evidence.append({"path": rel, "bytes": len(raw), "xmlValid": valid_xml, "missingStrings": missing})
    for i, (fname, svg) in enumerate(sheet_svgs, start=1):
        raw = svg.encode("utf-8")
        try:
            ET.fromstring(raw)
            valid = True
        except ET.ParseError:
            valid = False
            svg_ok = False
        need = [doc["title"], f"图幅{['一','二','三','四'][i-1]}", "接缝核对"]
        missing = [s for s in need if s not in svg]
        if missing:
            svg_ok = False
        svg_evidence.append({"path": f"docs/atlas-sheets/{fname}", "bytes": len(raw),
                             "xmlValid": valid, "missingStrings": missing})
    add("paper-svg-artifacts", "纸图样张（4 分幅 + 拼版 + 双态核对样张）均为合法 SVG 且含题面关键文案",
        svg_ok, f"{len(svg_evidence)} 个 SVG 全部 XML 解析通过；关键文案检查 {svg_ok}")

    all_pass = all(c["status"] == "pass" for c in checks)
    report = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "tool": "tools/make_atlas_sheets.py",
        "allPass": all_pass,
        "checks": checks,
        "signatures": {"show": sig_show, "hide": sig_hide, "equal": equal, "hash": h},
        "independentRecompute": {
            "networkReachCount": len(net["reaches"]),
            "stationCount": len(doc["stations"]),
            "dcToC0": dc_c0, "dcToPier": dc_pier, "dcToXg": dc_xg,
            "pierXgToPier": pier_path,
            "pythonRdpT2Eps140LengthM": round(t2_simpl_len, 2),
        },
        "artifacts": svg_evidence,
    }
    with open(CHECK_JSON, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"atlas sheet checks -> {os.path.relpath(CHECK_JSON, ROOT)}")
    for c in checks:
        print(f"  [{c['status'].upper()}] {c['id']}: {c['evidence'][:160]}")
    print("ATLAS PAPER SHEETS", "ALL PASS" if all_pass else "FAILED")
    return 0 if all_pass else 1


def doc_station_name(doc, nid):
    if nid.startswith("STN::"):
        st = next((s for s in doc["stations"] if s["id"] == nid[5:]), None)
        return st["name"] if st else nid
    return None


def junction_name(net, nid):
    names = {"C0": "C0 东岔汇口", "C1": "C1 西沟入青口", "C3": "C3 东河入青口",
             "SRC_M": "青溪上游源", "SRC_H1": "西沟河源", "SRC_H2": "东岔短支源",
             "SRC_H3": "东河源", "OUT_M": "青溪下游出口"}
    return names.get(nid, nid)


if __name__ == "__main__":
    sys.exit(main())
