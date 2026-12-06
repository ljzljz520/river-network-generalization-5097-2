#!/usr/bin/env python3
"""独立复算三条支流山谷图的交汇节点位置。

与制图画布内的 js/core.js 互不共享代码：本脚本只用 Python 标准库，
直接读取原始输入 data/valley_three_tributaries.geojson 的水系线几何，
用“支流河口端点 → 宿主线最近点 / 线段求交”的方法复算 C0/C1/C3，
再与 data/measured_confluences.json 的素材实测成果对照。

同时输出：
  - 弯折/近共线指标（C3 是否位于弯折最小处、C0 近共线夹角）
  - 有向汇流次序验收（C0 → C1 → C3）
  - 道路/河流、区界/河流的几何一致性审计
结果写入 data/confluence_recompute.json，供画布“复算对照”面板展示。

用法：python3 tools/recompute_confluences.py
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
GEOJSON = DATA / "valley_three_tributaries.geojson"
MEASURED = DATA / "measured_confluences.json"
OUT = DATA / "confluence_recompute.json"

ACCURACY_M = 3.0
EPS = 1e-9


# ---------- 基础几何 ----------

def dist(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])


def seg_closest(p, a, b):
    """点 p 到线段 ab 的最近点，返回 (point, t, distance)。"""
    vx, vy = b[0] - a[0], b[1] - a[1]
    wx, wy = p[0] - a[0], p[1] - a[1]
    l2 = vx * vx + vy * vy
    t = 0.0 if l2 == 0 else max(0.0, min(1.0, (wx * vx + wy * vy) / l2))
    q = (a[0] + t * vx, a[1] + t * vy)
    return q, t, dist(p, q)


def polyline_closest(p, pts):
    best = None
    for i in range(len(pts) - 1):
        q, t, d = seg_closest(p, pts[i], pts[i + 1])
        if best is None or d < best[2]:
            best = (q, t, d, i)
    return best


def seg_intersection(p1, p2, p3, p4):
    """返回线段交点（含端点），无交点返回 None。"""
    x1, y1 = p1
    x2, y2 = p2
    x3, y3 = p3
    x4, y4 = p4
    den = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
    if abs(den) < EPS:
        return None
    t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / den
    u = ((x1 - x3) * (y1 - y2) - (y1 - y3) * (x1 - x2)) / den
    if -EPS <= t <= 1 + EPS and -EPS <= u <= 1 + EPS:
        return (x1 + t * (x2 - x1), y1 + t * (y2 - y1))
    return None


def polyline_seg_crossings(a_pts, b_pts):
    """两条折线的全部线段交点（去重到 1e-6），返回 (points, pairs)。"""
    hits = []
    pairs = []
    for i in range(len(a_pts) - 1):
        for j in range(len(b_pts) - 1):
            pt = seg_intersection(a_pts[i], a_pts[i + 1], b_pts[j], b_pts[j + 1])
            if pt is not None:
                if not any(dist(pt, q) < 1e-6 for q in hits):
                    hits.append(pt)
                pairs.append((i, j, pt))
    return hits, pairs


def deflection(prev, cur, nxt):
    """折线在 cur 处的转折角（度）：直行=0，直角弯=90。"""
    v1 = (cur[0] - prev[0], cur[1] - prev[1])
    v2 = (nxt[0] - cur[0], nxt[1] - cur[1])
    d = math.hypot(*v1) * math.hypot(*v2)
    if d == 0:
        return 0.0
    cos = max(-1.0, min(1.0, (v1[0] * v2[0] + v1[1] * v2[1]) / d))
    return math.degrees(math.acos(cos))


def ray_angle(c, a, b):
    """从节点 c 出发的两条射线 c->a 与 c->b 的夹角（度，0..180）。"""
    va = (a[0] - c[0], a[1] - c[1])
    vb = (b[0] - c[0], b[1] - c[1])
    d = math.hypot(*va) * math.hypot(*vb)
    if d == 0:
        return 0.0
    cos = max(-1.0, min(1.0, (va[0] * vb[0] + va[1] * vb[1]) / d))
    return math.degrees(math.acos(cos))


def line_length(pts):
    return sum(dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1))


# ---------- 载入素材 ----------

def load():
    gj = json.loads(GEOJSON.read_text(encoding="utf-8"))
    measured = json.loads(MEASURED.read_text(encoding="utf-8"))
    feats = {f["id"]: f for f in gj["features"]}
    lines = {
        fid: f["geometry"]["coordinates"]
        for fid, f in feats.items()
        if f["geometry"]["type"] == "LineString"
    }
    points = {
        f["id"]: f["geometry"]["coordinates"]
        for f in gj["features"]
        if f["geometry"]["type"] == "Point"
    }
    polygons = {
        f["id"]: f["geometry"]["coordinates"][0]
        for f in gj["features"]
        if f["geometry"]["type"] == "Polygon"
    }
    return gj, measured, feats, lines, points, polygons


# ---------- 独立复算 ----------

def recompute_node(spec, lines, points):
    nid = spec["id"]
    host_id = spec["at"]["feature"]
    host_vertex = spec["at"]["vertex"]
    mouth_id = spec["mouthOf"]

    host = lines[host_id]
    trib = lines[mouth_id]
    mouth_endpoint = trib[-1]  # 素材中支流河口统一为最后一个顶点

    # 方法 A：河口端点投影到宿主线
    q, t, d_proj, seg_i = polyline_closest(mouth_endpoint, host)

    # 方法 B：河口末段与宿主各段求交
    mouth_seg = (trib[-2], trib[-1])
    intersections = []
    for i in range(len(host) - 1):
        pt = seg_intersection(mouth_seg[0], mouth_seg[1], host[i], host[i + 1])
        if pt is not None:
            intersections.append(pt)
    inter = min(intersections, key=lambda p: dist(p, mouth_endpoint)) if intersections else None

    recomputed = q if d_proj <= 1e-6 else (inter if inter is not None else q)
    bound = points[nid]

    metrics = {}
    # 宿主线弯折排名（C3 应位于弯折最小处）
    bends = []
    for i in range(1, len(host) - 1):
        bends.append((deflection(host[i - 1], host[i], host[i + 1]), i))
    ranked = sorted(bends)
    bend_at = deflection(host[host_vertex - 1], host[host_vertex], host[host_vertex + 1])
    rank = next(k + 1 for k, (_, i) in enumerate(ranked) if i == host_vertex)
    metrics["hostFeature"] = host_id
    metrics["bendDeg"] = round(bend_at, 3)
    metrics["bendRankAmongInteriorVertices"] = rank
    metrics["bendVertexCount"] = len(bends)
    metrics["isMinimumBend"] = rank == 1

    # C0 近共线对：T1 上段射线 与 T2 上段射线
    if spec.get("stress") == "near-collinear":
        t1 = lines["T1"]
        t2 = lines["T2"]
        c0 = points["C0"]
        ray_t1_up = t1[spec["pairOccurrences"][0][1] - 1]
        ray_t2_up = t2[spec["pairOccurrences"][1][1] - 1]
        angle = ray_angle(c0, ray_t1_up, ray_t2_up)
        metrics["nearCollinearAngleDeg"] = round(angle, 2)
        metrics["nearCollinearDeviationFromStraightDeg"] = round(180.0 - angle, 2)
        metrics["isNearCollinear"] = abs(angle - 180.0) <= 6.0

    return {
        "id": nid,
        "name": spec["name"],
        "stress": spec.get("stress", ""),
        "boundInput": [round(bound[0], 3), round(bound[1], 3)],
        "recomputed": [round(recomputed[0], 3), round(recomputed[1], 3)],
        "derive": {
            "method": "tributary-mouth-endpoint projection onto host polyline + last-segment intersection",
            "mouthEndpoint": [round(v, 3) for v in mouth_endpoint],
            "projectionDistanceM": round(d_proj, 4),
            "intersection": [round(v, 3) for v in inter] if inter else None,
            "hostSegmentIndex": seg_i,
        },
        "metrics": metrics,
    }


def compare_measured(nodes_rc, measured_doc):
    mby = {m["id"]: m for m in measured_doc["measured"]}
    origin_e = measured_doc["originE"]
    origin_n = measured_doc["originN"]
    for n in nodes_rc:
        m = mby[n["id"]]
        me = [m["E"], m["N"]]
        n["measured"] = {"E": m["E"], "N": m["N"], "fullE": m["fullE"], "fullN": m["fullN"],
                          "method": m.get("measurement", measured_doc["measurement"]),
                          "quality": m.get("quality", "")}
        n["deltaBoundVsRecomputeM"] = round(dist(n["boundInput"], n["recomputed"]), 4)
        n["deltaRecomputeVsMeasuredM"] = round(dist(n["recomputed"], me), 2)
        n["deltaBoundVsMeasuredM"] = round(dist(n["boundInput"], me), 2)
        n["fullRecomputed"] = [round(origin_e + n["recomputed"][0], 2),
                               round(origin_n + n["recomputed"][1], 2)]
        n["withinAccuracy"] = n["deltaRecomputeVsMeasuredM"] <= measured_doc["accuracyM"]
    return nodes_rc


# ---------- 有向汇流次序 ----------

def directed_order(gj):
    reaches = gj["metadata"]["networkReaches"]
    adj = {}
    indeg = {}
    for r in reaches:
        adj.setdefault(r["from"], []).append(r["to"])
        indeg.setdefault(r["from"], 0)
        indeg[r["to"]] = indeg.get(r["to"], 0) + 1
    # Kahn（邻接按文件顺序，保证确定性）
    queue = [n for n in indeg if indeg[n] == 0]
    order = []
    while queue:
        n = queue.pop(0)
        order.append(n)
        for m in adj.get(n, []):
            indeg[m] -= 1
            if indeg[m] == 0:
                queue.append(m)
    confluence_topo = [n for n in order if n in {"C0", "C1", "C3"}]

    def reachable(a, b):
        seen = set()
        stack = [a]
        while stack:
            cur = stack.pop()
            if cur == b:
                return True
            if cur in seen:
                continue
            seen.add(cur)
            stack.extend(adj.get(cur, []))
        return False

    expected = gj["metadata"]["expectedConfluenceOrder"]
    pair_ok = all(reachable(expected[i], expected[i + 1]) for i in range(len(expected) - 1))
    order_ok = confluence_topo == expected
    return {
        "expected": expected,
        "topologicalConfluenceOrder": confluence_topo,
        "kahnFullOrder": order,
        "pairwiseReachability": {f"{expected[i]}->{expected[i+1]}":
                                 reachable(expected[i], expected[i + 1]) for i in range(len(expected) - 1)},
        "accepted": pair_ok and order_ok and len(order) == len(indeg),
    }


# ---------- 几何审计 ----------

def geometry_audit(lines, polygons, feats):
    rivers = {k: v for k, v in lines.items()
              if feats[k]["properties"].get("layer") == "water"}
    roads = {k: v for k, v in lines.items() if feats[k]["properties"].get("layer") == "road"}
    crossings = {k: v for k, v in lines.items() if feats[k]["properties"].get("layer") == "ferry-crossing"}

    road_hits = []
    for rid, rp in roads.items():
        for wid, wp in rivers.items():
            hits, pairs = polyline_seg_crossings(rp, wp)
            if hits:
                road_hits.append({"road": rid, "river": wid, "crossings": [
                    [round(x, 2), round(y, 2)] for x, y in hits]})

    ferry_hits = []
    for fid, fp in crossings.items():
        ferry_id = feats[fid]["properties"]["ferry"]
        for wid, wp in rivers.items():
            hits, _ = polyline_seg_crossings(fp, wp)
            if hits:
                ferry_hits.append({"crossing": fid, "ferry": ferry_id, "river": wid,
                                   "points": [[round(x, 2), round(y, 2)] for x, y in hits]})

    ring = polygons["FCZ"]
    closed = dist(ring[0], ring[-1]) < 1e-6
    t3 = rivers["T3"]
    shared_match = all(dist(ring[8 - k], t3[k]) < 1e-6 for k in range(9))

    ring_river_hits = []
    for wid, wp in rivers.items():
        hits, pairs = polyline_seg_crossings(ring, wp)
        ring_river_hits.append({"river": wid, "crossingCount": len(hits),
                                "points": [[round(x, 2), round(y, 2)] for x, y in hits[:6]]})

    return {
        "roadRiverUnexpectedCrossings": road_hits,
        "roadRiverAuditPass": len(road_hits) == 0,
        "ferryCrossingIntersections": ferry_hits,
        "ferryAuditPass": len(ferry_hits) == 2,
        "floodRingClosed": closed,
        "floodRingSharedT3ReverseExact": shared_match,
        "floodRingVsRivers": ring_river_hits,
        "riverLengthsM": {k: round(line_length(v), 1) for k, v in rivers.items()},
    }


def main():
    gj, measured, feats, lines, points, polygons = load()
    specs = gj["metadata"]["confluenceSpecs"]

    nodes_rc = [recompute_node(s, lines, points) for s in specs]
    nodes_rc = compare_measured(nodes_rc, measured)
    order = directed_order(gj)
    audit = geometry_audit(lines, polygons, feats)

    recompute_pass = all(n["withinAccuracy"] and n["deltaBoundVsRecomputeM"] < 0.01 for n in nodes_rc)
    c0 = next(n for n in nodes_rc if n["id"] == "C0")
    c3 = next(n for n in nodes_rc if n["id"] == "C3")
    stress_pass = (c0["metrics"]["isNearCollinear"] and c3["metrics"]["isMinimumBend"])
    audit_pass = audit["roadRiverAuditPass"] and audit["ferryAuditPass"] and \
        audit["floodRingClosed"] and audit["floodRingSharedT3ReverseExact"]

    result = {
        "tool": "tools/recompute_confluences.py",
        "implementation": "Python 3 standard library only; independent from js/core.js",
        "sampleId": gj["metadata"]["sampleId"],
        "crs": gj["metadata"]["crs"]["name"],
        "unit": "m",
        "accuracyM": ACCURACY_M,
        "nodes": nodes_rc,
        "directedOrder": order,
        "geometryAudit": audit,
        "acceptance": {
            "recomputeMatchesBoundAndMeasured": recompute_pass,
            "nearCollinearAndMinBendPlacement": stress_pass,
            "directedConfluenceOrderAccepted": order["accepted"],
            "geometryAuditPass": audit_pass,
            "allPass": recompute_pass and stress_pass and order["accepted"] and audit_pass,
        },
    }

    OUT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print("== 交汇节点独立复算（Python 标准库） ==")
    for n in nodes_rc:
        print(f"  {n['id']} {n['name']}")
        print(f"    原始输入绑定 : E={n['boundInput'][0]:>8} N={n['boundInput'][1]:>8}")
        print(f"    独立复算     : E={n['recomputed'][0]:>8} N={n['recomputed'][1]:>8}")
        print(f"    素材实测     : E={n['measured']['E']:>8} N={n['measured']['N']:>8}")
        print(f"    Δ复算-实测={n['deltaRecomputeVsMeasuredM']:.2f} m "
              f"(限差 {ACCURACY_M} m)  {'PASS' if n['withinAccuracy'] else 'FAIL'}; "
              f"Δ绑定-复算={n['deltaBoundVsRecomputeM']:.4f} m")
        m = n["metrics"]
        if "bendDeg" in m:
            print(f"    弯折角={m['bendDeg']}° 宿主线弯折排名 {m['bendRankAmongInteriorVertices']}/{m['bendVertexCount']}"
                  f"{'（最小弯折处）' if m['isMinimumBend'] else ''}")
        if "nearCollinearAngleDeg" in m:
            print(f"    近共线夹角={m['nearCollinearAngleDeg']}°（偏离直线 {m['nearCollinearDeviationFromStraightDeg']}°）"
                  f"{' PASS' if m['isNearCollinear'] else ' FAIL'}")
    print("== 有向汇流次序 ==")
    print(f"  期望 {order['expected']}")
    print(f"  拓扑 {order['topologicalConfluenceOrder']}  accepted={order['accepted']}")
    print("== 几何审计 ==")
    print(f"  道路-河流意外交叉: {audit['roadRiverUnexpectedCrossings'] or '无'}")
    print(f"  渡口跨河线交点: {[(f['crossing'], f['river'], f['points']) for f in audit['ferryCrossingIntersections']]}")
    print(f"  防洪区界闭合={audit['floodRingClosed']}  T3 共享几何反向一致={audit['floodRingSharedT3ReverseExact']}")
    print(f"  河段长度(m): {audit['riverLengthsM']}")
    print(f"== 总体验收: {'ALL PASS' if result['acceptance']['allPass'] else 'HAS FAILURE'}")
    print(f"  结果已写入 {OUT.relative_to(ROOT)}")
    return 0 if result["acceptance"]["allPass"] else 1


if __name__ == "__main__":
    sys.exit(main())
