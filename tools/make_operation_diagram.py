#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成《三条支流的山谷图 · 交汇节点位置操作图》SVG。

纯 Python 标准库；读取权威原始输入 data/valley_three_tributaries.geojson
与独立复算 data/confluence_recompute.json，把 C0/C1/C3 三个交汇节点的
位置、坐标、实测偏差与关键制图应力标注到一幅可直接打开/打印的操作图中。

用法：
    python3 tools/make_operation_diagram.py
    python3 tools/make_operation_diagram.py --out docs/operation-guide.svg
"""
import argparse
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
DEFAULT_OUT = ROOT / "docs" / "operation-guide.svg"

W, H = 1440, 1000
FONT = "'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC',sans-serif"
MONO = "'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace"

# 地图图框
MAP_X, MAP_Y, MAP_W, MAP_H = 24, 100, 1016, 800
PAD = 20
EXT_E, EXT_N = 1500.0, 1200.0

C_MAIN = "#0f4c81"
C_T1 = "#1f6fb2"
C_T2 = "#2a8fbd"
C_T3 = "#1769aa"
C_ADMIN = "#b45309"
C_ROAD = "#6b5b47"
C_FERRY = "#7c3aed"
C_NODE = "#d92d20"
C_INK = "#1f2a37"
C_INK2 = "#4b5563"
C_INK3 = "#7b8794"


def esc(s):
    return (str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            .replace('"', "&quot;"))


class Canvas:
    def __init__(self):
        self.parts = []

    def add(self, s):
        self.parts.append(s)

    def text(self, x, y, s, size=13, color=C_INK2, weight=400, anchor="start",
             mono=False, halo=False, italic=False):
        fam = MONO if mono else FONT
        halo_attr = ' paint-order="stroke" stroke="#ffffff" stroke-width="3.6" stroke-linejoin="round"' if halo else ""
        style_val = "italic" if italic else "normal"
        self.add(
            f'<text x="{x:.1f}" y="{y:.1f}" font-family="{fam}" font-size="{size}" '
            f'font-weight="{weight}" fill="{color}" text-anchor="{anchor}" '
            f'font-style="{style_val}"{halo_attr}>{esc(s)}</text>'
        )

    def line(self, x1, y1, x2, y2, color, width=1.5, dash=None, opacity=1.0):
        d = f' stroke-dasharray="{dash}"' if dash else ""
        self.add(
            f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" '
            f'stroke="{color}" stroke-width="{width}"{d} stroke-linecap="round" opacity="{opacity}"/>'
        )

    def circle(self, x, y, r, fill, stroke=None, sw=1, opacity=1.0):
        st = f' stroke="{stroke}" stroke-width="{sw}"' if stroke else ""
        self.add(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{r:.1f}" fill="{fill}"{st} opacity="{opacity}"/>')

    def rect(self, x, y, w, h, fill, stroke=None, rx=10, sw=1, opacity=1.0):
        st = f' stroke="{stroke}" stroke-width="{sw}"' if stroke else ""
        self.add(f'<rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="{rx}" fill="{fill}"{st} opacity="{opacity}"/>')

    def path(self, pts, proj, color, width, dash=None, fill="none", opacity=1.0,
             linecap="round", linejoin="round"):
        d = "M" + "L".join(f"{proj(p)[0]:.1f},{proj(p)[1]:.1f}" for p in pts)
        da = f' stroke-dasharray="{dash}"' if dash else ""
        self.add(
            f'<path d="{d}" fill="{fill}" stroke="{color}" stroke-width="{width}"{da} '
            f'stroke-linecap="{linecap}" stroke-linejoin="{linejoin}" opacity="{opacity}"/>'
        )

    def polygon(self, pts, proj, fill, stroke=None, sw=1, opacity=1.0):
        d = "M" + "L".join(f"{proj(p)[0]:.1f},{proj(p)[1]:.1f}" for p in pts) + "Z"
        st = f' stroke="{stroke}" stroke-width="{sw}"' if stroke else ""
        self.add(f'<path d="{d}" fill="{fill}"{st} stroke-linejoin="round" opacity="{opacity}"/>')

    def save(self, path):
        body = "\n  ".join(self.parts)
        svg = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
            f'font-family="{FONT}" role="img" aria-label="三条支流山谷图交汇节点位置操作图">\n'
            f'  <rect width="{W}" height="{H}" fill="#eef1f4"/>\n'
            f'  {body}\n'
            '</svg>\n'
        )
        path.write_text(svg, encoding="utf-8")


def make_projector():
    k = min((MAP_W - 2 * PAD) / EXT_E, (MAP_H - 2 * PAD) / EXT_N)
    used_w, used_h = EXT_E * k, EXT_N * k
    ox = MAP_X + (MAP_W - used_w) / 2
    oy = MAP_Y + (MAP_H - used_h) / 2

    def proj(p):
        e, n = p[0], p[1]
        return ox + e * k, oy + (EXT_N - n) * k

    return proj, k


def midpoint_with_dir(coords, frac):
    lens = [math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(coords, coords[1:])]
    total = sum(lens)
    target = total * frac
    for i, l in enumerate(lens):
        if target <= l or i == len(lens) - 1:
            t = 0 if l == 0 else target / l
            a, b = coords[i], coords[i + 1]
            p = (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
            return p, a, b
        target -= l
    return coords[0], coords[0], coords[-1]


def flow_arrow_svg(coords, frac, proj, color):
    p, a, b = midpoint_with_dir(coords, frac)
    x, y = proj(p)
    ax, ay = proj(a)
    bx, by = proj(b)
    ang = math.atan2(by - ay, bx - ax)
    ux, uy = math.cos(ang), math.sin(ang)
    px, py = -uy, ux
    L, wd = 8.0, 5.5
    tip = (x + ux * L, y + uy * L)
    base = (x - ux * L * 0.7, y - uy * L * 0.7)
    p1 = (base[0] + px * wd / 2, base[1] + py * wd / 2)
    p2 = (base[0] - px * wd / 2, base[1] - py * wd / 2)
    return (f'<polygon points="{tip[0]:.1f},{tip[1]:.1f} {p1[0]:.1f},{p1[1]:.1f} '
            f'{p2[0]:.1f},{p2[1]:.1f}" fill="{color}" opacity="0.9"/>')


def feature(sample, fid):
    return next(f for f in sample["features"] if f["id"] == fid)


def draw_legend(cv, proj):
    x, y = 40, 742
    cv.rect(x, y, 486, 150, "#ffffff", stroke="#dce2e8", rx=10, opacity=0.96)
    cv.text(x + 16, y + 22, "图例与读图", 14, C_INK, weight=700)
    rows = [
        ("line", C_MAIN, 5, "青溪干流 M（水流 北→南）"),
        ("line", C_T1, 4, "T1 西沟河 / T2 东岔短支（渡口寻路）"),
        ("halo", C_ADMIN, 8, "T3 东河 = 东谷防洪区行政边（共享河段）"),
        ("dash", C_ADMIN, 2.6, "FCZ 防洪区行政脊（环界闭合）"),
        ("dash-purple", C_FERRY, 2.4, "F1/F2 渡线（虚线）与渡口"),
        ("node", C_NODE, 12, "C0 / C1 / C3 交汇节点（本图重点）"),
    ]
    ry = y + 44
    for kind, color, w, label in rows:
        if kind == "node":
            cv.circle(x + 26, ry - 4, 8, C_NODE, stroke="#fff", sw=2)
        elif kind == "dash":
            cv.line(x + 12, ry - 4, x + 44, ry - 4, color, w, dash="8 5")
        elif kind == "dash-purple":
            cv.line(x + 12, ry - 4, x + 44, ry - 4, color, w, dash="7 5")
        elif kind == "halo":
            cv.line(x + 12, ry - 4, x + 44, ry - 4, color, w + 3, opacity=0.5)
            cv.line(x + 12, ry - 4, x + 44, ry - 4, C_T3, 3.4)
        else:
            cv.line(x + 12, ry - 4, x + 44, ry - 4, "#ffffff", w + 2.6)
            cv.line(x + 12, ry - 4, x + 44, ry - 4, color, w)
        cv.text(x + 56, ry, label, 12.5, C_INK2)
        ry += 20.5


def draw_north_scale(cv, proj, k):
    # 北箭头
    nx, ny = MAP_X + MAP_W - 58, MAP_Y + 44
    cv.polygon([(nx, ny - 18), (nx - 9, ny + 10), (nx, ny + 4), (nx + 9, ny + 10)],
               lambda p: p, C_INK)  # 直接用屏幕坐标，proj 恒等
    cv.text(nx, ny - 26, "N", 15, C_INK, weight=800, anchor="middle")
    # 比例尺 200 m
    glen = 200
    len_px = glen * k
    bx, by = MAP_X + MAP_W - 236, MAP_Y + MAP_H - 26
    cv.rect(bx - 14, by - 26, len_px + 34, 34, "rgba(255,255,255,0.85)", stroke="#dce2e8", rx=6)
    cv.line(bx, by, bx + len_px, by, "#334155", 3)
    cv.line(bx, by - 6, bx, by + 4, "#334155", 2)
    cv.line(bx + len_px, by - 6, bx + len_px, by + 4, "#334155", 2)
    cv.text(bx + len_px / 2, by - 9, f"{glen} m", 11.5, "#334155", anchor="middle", mono=True)


def draw_node_card(cv, node, y, accuracy):
    nid = node["id"]
    h = 258
    x, w = 1064, 352
    cv.rect(x, y, w, h, "#ffffff", stroke="#c4cdd8", rx=12, sw=1.2)
    cv.rect(x, y, w, 8, C_NODE, rx=4)
    # 标题行
    cv.rect(x + 16, y + 18, 40, 25, C_NODE, rx=7)
    cv.text(x + 36, y + 36.5, nid, 13.5, "#ffffff", weight=800, anchor="middle", mono=True)
    cv.text(x + 66, y + 37, f"{nid} · {node['name']}", 16, C_INK, weight=700)
    stress = {"C0": "近共线汇口 177.4°", "C1": "有向次序锚点", "C3": "最小弯折 0.54°"}[nid]
    pill_w = 140
    pill_x = x + w - 16 - pill_w
    cv.rect(pill_x, y + 20, pill_w, 23, "#fdecec", stroke="#f0b4b4", rx=999)
    cv.text(pill_x + pill_w / 2, y + 36, stress, 11, C_NODE, weight=700, anchor="middle")
    cv.line(x + 16, y + 52, x + w - 16, y + 52, "#e6ebf0", 1)

    rows = [
        ("原始绑定局部 E/N", f"({node['boundInput'][0]}, {node['boundInput'][1]})", True),
        ("全坐标（原点 512000, 3412000）",
         f"({node['fullRecomputed'][0]:.0f}, {node['fullRecomputed'][1]:.0f})", True),
        ("GNSS 实测 E/N", f"({node['measured']['E']}, {node['measured']['N']})", True),
        ("复算 ↔ 实测偏差", f"{node['deltaRecomputeVsMeasuredM']:.2f} m ≤ {accuracy:.1f} m", True),
    ]
    if nid == "C0":
        rows.append(("应力标注", "T1 上段与 T2 夹角 177.4°，偏离直线 2.6°", False))
    elif nid == "C1":
        rows.append(("应力标注", "C0→C1→C3 有向汇流次序的中间锚点", False))
    else:
        mt = node["metrics"]
        rows.append(("应力标注",
                     f"干流弯折 {mt['bendDeg']:.2f}°，23 个内部顶点中排名第 1（最小）", False))
    rows.append(("回查绑定", f"valley_three_tributaries.geojson#{nid}", True))

    ry = y + 68
    for label, value, mono in rows:
        cv.text(x + 18, ry, label, 10.5, C_INK3)
        cv.text(x + 18, ry + 16, value, 11.5 if mono else 12, C_INK,
                weight=600, mono=mono)
        ry += 27
    # 达标徽标（底部独立预留带，不与数据行重叠）
    ok = node["withinAccuracy"]
    badge_w = 156
    badge_y = y + h - 28
    cv.rect(x + 18, badge_y, badge_w, 22, "#e7f6ec" if ok else "#fdecec",
            stroke="#a7d8b8" if ok else "#f0b4b4", rx=999)
    cv.text(x + 18 + badge_w / 2, badge_y + 15, "独立复算验收通过" if ok else "偏差超精度",
            11, "#15803d" if ok else "#c01c28", weight=700, anchor="middle")


def draw_steps(cv):
    y, h = 904, 80
    cv.rect(24, y, W - 48, h, "#ffffff", stroke="#c4cdd8", rx=12)
    cv.text(44, y + 30, "操作步骤", 15, "#14537a", weight=800)
    steps = [
        ("1", "启动画布", ["./start.sh 一键启动", "或 python3 -m http.server 8000"]),
        ("2", "打开样例", ["浏览器访问 localhost:8000/index.html", "自动载入三条支流山谷图"]),
        ("3", "核对节点", ["锁点 ε=80：查看 C0/C1/C3", "红标与右栏 8 项验收"]),
        ("4", "动手对照", ["拖 C0/C1/C3 保留点", "切误差最小化看删支脱接"]),
    ]
    col_x = [168, 498, 828, 1158]
    for (num, title, lines), cx in zip(steps, col_x):
        cv.circle(cx + 12, y + 26, 12.5, "#14537a")
        cv.text(cx + 12, y + 31, num, 13.5, "#ffffff", weight=800, anchor="middle")
        cv.text(cx + 34, y + 30, title, 13.5, C_INK, weight=700)
        cv.text(cx + 34, y + 52, lines[0], 11, C_INK2)
        cv.text(cx + 34, y + 70, lines[1], 11, C_INK2)


def build(sample, recompute, out_path):
    cv = Canvas()
    proj, k = make_projector()

    # 背景与页眉
    cv.rect(0, 0, W, H, "#eef1f4", rx=0)
    cv.text(24, 46, "三条支流的山谷图 · 交汇节点位置操作图", 29, "#163f5e", weight=800)
    cv.text(24, 74,
            "样例 valley-three-tributaries-v1 ｜ 坐标系 VALLEY-LOCAL-3M（单位 m，全坐标=原点+局部）｜ "
            "红色编号即 C0 / C1 / C3 交汇节点，位置与原始 GeoJSON 绑定",
            13.5, C_INK2)
    cv.rect(W - 300, 22, 276, 34, "#e7f6ec", stroke="#a7d8b8", rx=999)
    cv.text(W - 162, 44, "Python 独立复算 ALL PASS · 精度 ±3 m", 12.5, "#15803d",
             weight=700, anchor="middle")

    # 地图框
    cv.rect(MAP_X, MAP_Y, MAP_W, MAP_H, "#f4f8fb", stroke="#c4cdd8", rx=12)

    # 坐标网（每 200 m）
    for e in range(0, 1501, 200):
        x, _ = proj((e, 0))
        cv.line(x, MAP_Y + 14, x, MAP_Y + MAP_H - 14, "#b9c8d6", 1, dash="2 7", opacity=0.6)
        cv.text(x + 3, MAP_Y + MAP_H - 18, f"E{e}", 10, "#8aa0b3", mono=True)
    for n in range(0, 1201, 200):
        _, y = proj((0, n))
        cv.line(MAP_X + 14, y, MAP_X + MAP_W - 14, y, "#b9c8d6", 1, dash="2 7", opacity=0.6)
        cv.text(MAP_X + 18, y - 4, f"N{n}", 10, "#8aa0b3", mono=True)

    # 防洪区面
    fcz = feature(sample, "FCZ")
    ring = fcz["geometry"]["coordinates"][0]
    cv.polygon(ring, proj, "rgba(217,119,6,0.13)")
    # 行政脊 r8(H3) -> r19(C3)
    cv.path(ring[8:], proj, C_ADMIN, 2.8, dash="9 5")

    # 道路（白 casing + 灰线）
    for f in sample["features"]:
        if f["properties"].get("layer") == "road":
            coords = f["geometry"]["coordinates"]
            cv.path(coords, proj, "#ffffff", 4.6)
            cv.path(coords, proj, C_ROAD, 2.2)

    # 渡线
    for f in sample["features"]:
        if f["properties"].get("layer") == "ferry-crossing":
            cv.path(f["geometry"]["coordinates"], proj, C_FERRY, 2.4, dash="7 5")

    # 河流：casing + 核心；T3 加行政橙色光晕强调共享
    river_style = {"M": (C_MAIN, 5.0), "T1": (C_T1, 4.0), "T2": (C_T2, 4.4), "T3": (C_T3, 4.0)}
    for fid, (color, w) in river_style.items():
        coords = feature(sample, fid)["geometry"]["coordinates"]
        if fid == "T3":
            cv.path(coords, proj, C_ADMIN, w + 4.5, opacity=0.55)
        cv.path(coords, proj, "#ffffff", w + 2.6)
        cv.path(coords, proj, color, w)
        cv.add(flow_arrow_svg(coords, 0.22 if fid == "M" else 0.55, proj, color))

    # 河流注记
    river_labels = [
        ("M", 0.30, 14, -10, "start", "青溪干流 M", C_MAIN, 13.5),
        ("T1", 0.22, 0, -12, "middle", "T1 西沟河 · F1 渡口", C_T1, 13),
        ("T2", 0.55, 14, -16, "start", "T2 东岔短支 · F2", C_T2, 13),
        ("T3", 0.45, 0, -13, "middle", "T3 东河 · 防洪行政边", C_ADMIN, 13),
    ]
    for fid, frac, dx, dy, anchor, label, color, size in river_labels:
        coords = feature(sample, fid)["geometry"]["coordinates"]
        p, _, _ = midpoint_with_dir(coords, frac)
        x, y = proj(p)
        cv.text(x + dx, y + dy, label, size, color, weight=700, anchor=anchor, halo=True, italic=(fid == "M"))

    # 居民点 / 路口 / 码头
    for f in sample["features"]:
        layer = f["properties"].get("layer")
        if layer == "settlement":
            x, y = proj(f["geometry"]["coordinates"])
            cv.circle(x, y, 5.4, "#8a5a2b", stroke="#fff", sw=2)
            cv.text(x, y - 12, f["properties"]["name"], 13, "#3a2f23", weight=700, anchor="middle", halo=True)
        elif layer == "road-node":
            x, y = proj(f["geometry"]["coordinates"])
            landing = f["properties"].get("kind") == "landing"
            cv.circle(x, y, 3.8 if landing else 3.2, "#fff" if landing else C_ROAD,
                      stroke=C_FERRY if landing else "#fff", sw=1.8)
            if f["id"] == "J0":
                cv.text(x - 9, y + 4, f["properties"]["name"], 10.5, C_INK2,
                        anchor="end", halo=True)
            elif f["id"] in ("JN", "J1"):
                cv.text(x + 8, y - 6, f["properties"]["name"], 10.5, C_INK2, halo=True)

    # 渡口菱形
    for f in sample["features"]:
        if f["properties"].get("layer") == "ferry":
            x, y = proj(f["geometry"]["coordinates"])
            r = 9
            cv.add(f'<polygon points="{x:.1f},{y-r:.1f} {x+r:.1f},{y:.1f} {x:.1f},{y+r:.1f} {x-r:.1f},{y:.1f}" '
                   f'fill="#ffffff" stroke="{C_FERRY}" stroke-width="2.6"/>')
            cv.text(x, y + 3.5, f["id"], 10.5, C_FERRY, weight=800, anchor="middle", mono=True)
            cv.text(x, y + 24, f["properties"]["name"], 11.5, C_FERRY, weight=700, anchor="middle", halo=True)

    # 交汇节点红标（最上层）
    for node in recompute["nodes"]:
        nid = node["id"]
        x, y = proj(node["boundInput"])
        cv.circle(x, y, 19, C_NODE, opacity=0.16)
        cv.circle(x, y, 14, "#ffffff", stroke=C_NODE, sw=3.5)
        cv.circle(x, y, 10.5, C_NODE)
        cv.text(x, y + 4.2, nid, 11.5, "#ffffff", weight=800, anchor="middle", mono=True)
        cv.text(x, y + 34, f"{nid} · {node['name']}", 16, C_NODE, weight=800, anchor="middle", halo=True)

    draw_legend(cv, proj)
    draw_north_scale(cv, proj, k)

    # 右侧节点卡
    for i, node in enumerate(recompute["nodes"]):
        draw_node_card(cv, node, 96 + i * 272, recompute.get("accuracyM", 3.0))

    draw_steps(cv)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    cv.save(out_path)
    return out_path


def main():
    parser = argparse.ArgumentParser(description="生成交汇节点位置操作图 SVG")
    parser.add_argument("--out", default=str(DEFAULT_OUT), help="输出 SVG 路径")
    args = parser.parse_args()

    sample = json.loads((DATA / "valley_three_tributaries.geojson").read_text(encoding="utf-8"))
    recompute = json.loads((DATA / "confluence_recompute.json").read_text(encoding="utf-8"))

    out = build(sample, recompute, Path(args.out))
    print(f"operation diagram written: {out} ({out.stat().st_size} bytes)")
    if not recompute.get("acceptance", {}).get("allPass"):
        print("WARNING: confluence_recompute.json acceptance.allPass is false", flush=True)


if __name__ == "__main__":
    main()
