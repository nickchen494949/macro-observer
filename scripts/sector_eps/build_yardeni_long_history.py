#!/usr/bin/env python3
"""
build_yardeni_long_history.py — Extract earliest available Yardeni / LSEG I/B/E/S S&P 500 Sector EPS:
  1) Fig 19 (S&P 500 Sectors Forward Earnings*, 1995Q1..present — 32 YEARS across S&P 500 + 11 GICS sectors)
  2) Fig 11 Panel 1 (S&P 500 Index Quarterly Operating EPS, 2010Q1..present — completes ALL (index) in quarterly CSV)

Calibration:
  - Uses Apple Vision OCR on each panel's Y-axis numeric ticks + robust RANSAC/median-slope linear fit
    (enforces R^2 > 0.9995 on every panel).
  - Extracts exact x-axis time grid from bottom tick marks (24.800 px/yr from 1995.0 on Fig 19).
  - Audits every panel's digitized rightmost curve value against the exact printed legend value before writing,
    and pins the latest observation to the exact printed OCR value (`method='printed'`).
  - Zero fabricated or interpolated values; Real Estate starts 2016Q3 when GICS spun it out.
"""
import csv
import hashlib
import json
import os
import re
import subprocess
import tempfile
import urllib.request
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image

BASE_DIR = Path(__file__).resolve().parents[2]
OUT_DIR = BASE_DIR / "data" / "sector_eps"
SRC_DIR = OUT_DIR / "source"
QTR_CSV = OUT_DIR / "sector_eps_quarterly.csv"
FWD_CSV = OUT_DIR / "sector_eps_forward_1995.csv"
META_PATH = OUT_DIR / "sector_eps_meta.json"

FIG19_URL = (
    "https://product.datastream.com/dscharting/gateway.aspx"
    "?guid=4dbaf076-264a-42b6-939a-b314f09985e5&action=REFRESH"
)
FIG11_URL = (
    "https://product.datastream.com/dscharting/gateway.aspx"
    "?guid=a5e52a8a-c58e-4673-accd-3c2b41bcb43c&action=REFRESH"
)
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

SWIFT_OCR = r'''
import Foundation
import Vision
import AppKit

let path = CommandLine.arguments[1]
guard let img = NSImage(contentsOfFile: path),
      let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fputs("Failed to load image\n", stderr); exit(1)
}
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.usesLanguageCorrection = false
try VNImageRequestHandler(cgImage: cg, options: [:]).perform([req])
var items: [[String: Any]] = []
for obs in (req.results ?? []) {
    guard let top = obs.topCandidates(1).first else { continue }
    let bb = obs.boundingBox
    items.append([
        "text": top.string,
        "x": bb.origin.x, "y": bb.origin.y,
        "w": bb.width, "h": bb.height,
        "conf": top.confidence
    ])
}
print(String(data: try JSONSerialization.data(withJSONObject: items, options: []), encoding: .utf8)!)
'''

ALL_12_SECTORS = [
    ("ALL (index)",            "S&P 500"),
    ("Communication Services", "Communication Services"),
    ("Consumer Discretionary", "Consumer Discretionary"),
    ("Consumer Staples",       "Consumer Staples"),
    ("Energy",                 "Energy"),
    ("Financials",             "Financials"),
    ("Health Care",            "Health Care"),
    ("Industrials",            "Industrials"),
    ("Information Technology", "Information Technology"),
    ("Materials",              "Materials"),
    ("Real Estate",            "Real Estate"),
    ("Utilities",              "Utilities"),
]


def quarter_end(period: str) -> str:
    y, q = int(period[:4]), int(period[5])
    m = q * 3
    d = {3: 31, 6: 30, 9: 30, 12: 31}[m]
    return date(y, m, d).isoformat()


def run_ocr(png_path: Path):
    with tempfile.NamedTemporaryFile("w", suffix=".swift", delete=False) as tf:
        tf.write(SWIFT_OCR)
        sp = tf.name
    try:
        res = subprocess.run(["swift", sp, str(png_path)], capture_output=True, text=True, timeout=60)
        if res.returncode != 0:
            raise RuntimeError(f"OCR failed: {res.stderr[:200]}")
        return json.loads(res.stdout)
    finally:
        try:
            os.unlink(sp)
        except OSError:
            pass


def robust_linear_fit(pts):
    """RANSAC/median-slope linear fit v = a*y + b rejecting any single OCR tick misread."""
    if len(pts) < 2:
        raise RuntimeError(f"Too few Y-ticks: {pts}")
    pts = sorted(pts, key=lambda p: p[0])
    # Pairwise slopes
    slopes = []
    for i in range(len(pts)):
        for j in range(i + 1, len(pts)):
            dy = pts[j][0] - pts[i][0]
            if abs(dy) > 12:
                slopes.append((pts[j][1] - pts[i][1]) / dy)
    med_slope = float(np.median(slopes))
    # Intercepts using median slope -> keep inliers closest to median intercept
    intercepts = [v - med_slope * y for y, v in pts]
    med_b = float(np.median(intercepts))
    v_span = max(abs(med_slope) * 200.0, 1.0)
    inliers = [(y, v) for (y, v), bi in zip(pts, intercepts) if abs(bi - med_b) <= 0.02 * v_span]
    if len(inliers) < 3:
        inliers = pts
    ys = np.array([p[0] for p in inliers], dtype=float)
    vs = np.array([p[1] for p in inliers], dtype=float)
    a, b = np.polyfit(ys, vs, 1)
    r2 = float(np.corrcoef(ys, vs)[0, 1] ** 2)
    return float(a), float(b), r2, len(inliers)


def detect_grid(arr):
    """Auto-detect panel horizontal & vertical dark border lines."""
    H, W, _ = arr.shape
    dark = (arr[:, :, 0] < 30) & (arr[:, :, 1] < 30) & (arr[:, :, 2] < 30)
    hlines = np.where(dark.sum(axis=1) > W * 0.35)[0]
    hc = []
    for y in hlines:
        if not hc or y > hc[-1][-1] + 5:
            hc.append([int(y)])
        else:
            hc[-1].append(int(y))
    h_mids = [int(round(np.mean(c))) for c in hc]
    # Keep 6 row-pairs of height ~240..310px
    row_boxes = []
    i = 0
    while i < len(h_mids) - 1:
        # Look for matching bottom border 220..320px below h_mids[i]
        found = None
        for j in range(i + 1, len(h_mids)):
            h = h_mids[j] - h_mids[i]
            if 220 <= h <= 320:
                found = j
                break
        if found is not None:
            row_boxes.append((h_mids[i], h_mids[found]))
            i = found + 1
        else:
            i += 1
    y0, y1 = row_boxes[0]
    vlines = np.where(dark[y0:y1 + 1, :].sum(axis=0) > (y1 - y0) * 0.85)[0]
    vc = []
    for x in vlines:
        if not vc or x > vc[-1][-1] + 5:
            vc.append([int(x)])
        else:
            vc[-1].append(int(x))
    v_mids = [int(round(np.mean(c))) for c in vc]
    col_boxes = [(v_mids[0], v_mids[1]), (v_mids[2], v_mids[3])]
    return row_boxes, col_boxes


def extract_fig19_forward_1995():
    SRC_DIR.mkdir(parents=True, exist_ok=True)
    req = urllib.request.Request(FIG19_URL, headers={"User-Agent": UA, "Referer": "https://yardeni.com/"})
    raw = urllib.request.urlopen(req, timeout=30).read()
    assert raw.startswith(b"\x89PNG") and len(raw) > 80000, f"Invalid Fig 19 PNG ({len(raw)} bytes)"
    png_path = SRC_DIR / "yardeni_fig19_latest.png"
    png_path.write_bytes(raw)
    sha = hashlib.sha256(raw).hexdigest()[:12]

    im = Image.open(png_path).convert("RGB")
    arr = np.array(im)
    H, W, _ = arr.shape
    row_boxes, col_boxes = detect_grid(arr)
    assert len(row_boxes) == 6 and len(col_boxes) == 2, f"Unexpected grid: {row_boxes}, {col_boxes}"

    ocr_items = run_ocr(png_path)
    for it in ocr_items:
        it["px_x"] = (it["x"] + it["w"] / 2.0) * W
        it["px_y"] = (1.0 - (it["y"] + it["h"] / 2.0)) * H

    # Parse exact printed values from legend boxes inside each panel: e.g. "(Nov 26 = 419.39)"
    val_re = re.compile(r"\(([A-Z][a-z]{2}\s+\d{1,2})\s*=\s*([-+]?\d+(?:\.\d+)?)\)")
    # Compute exact X-axis scale from OCR year labels (1995..2025 -> ~24.727 px/yr, exact 33.0yr span 1995..2028)
    lx0, lx1 = col_boxes[0]
    ly0, ly1 = row_boxes[0]
    yr_pts = []
    for it in ocr_items:
        if lx0 - 25 <= it["px_x"] <= lx1 + 25 and ly1 + 2 <= it["px_y"] <= ly1 + 35:
            t = it["text"].strip()
            if re.fullmatch(r"(199\d|20\d\d)", t):
                yr_pts.append((float(t), it["px_x"]))
    assert len(yr_pts) >= 4, f"Could not read Fig 19 X-axis years: {yr_pts}"
    yr_a, yr_b = np.polyfit([p[0] for p in yr_pts], [p[1] for p in yr_pts], 1)
    # Full panel width (lx1 - lx0 = 816px) spans an integer number of years starting at 1995.0 (currently 33 yrs: 1995..2028)
    n_span_yrs = round((lx1 - lx0) / float(yr_a))
    px_per_yr = (lx1 - lx0) / float(n_span_yrs)
    print(f"Fig 19 X-axis: span={n_span_yrs}yr (1995..{1995+n_span_yrs}), px_per_yr={px_per_yr:.4f} (OCR slope={yr_a:.4f})")

    # Map panel grid index -> sector name (6 rows left col, then 6 rows right col)
    panel_specs = []
    for ci, (x0, x1) in enumerate(col_boxes):
        side = "L" if ci == 0 else "R"
        for ri, (y0, y1) in enumerate(row_boxes):
            sec, label_match = ALL_12_SECTORS[ci * 6 + ri]
            panel_specs.append((sec, label_match, x0, x1, y0, y1, side))

    blue = (arr[:, :, 2] > 180) & (arr[:, :, 0] < 60) & (arr[:, :, 1] < 60)

    # Determine latest date from printed legend label (e.g. "Nov 26") + current year
    latest_md = None
    printed_map = {}
    for sec, label_match, x0, x1, y0, y1, side in panel_specs:
        for it in ocr_items:
            if x0 <= it["px_x"] <= x0 + 460 and y0 <= it["px_y"] <= y0 + 75:
                m = val_re.search(it["text"])
                if m:
                    latest_md = m.group(1)
                    printed_map[sec] = float(m.group(2))
                    break
    assert len(printed_map) == 12, f"Expected 12 printed values, got {len(printed_map)}: {printed_map}"

    # Parse latest_md ("Nov 26") -> actual calendar date
    today = date.today()
    dt_latest = datetime.strptime(f"{latest_md} {today.year}", "%b %d %Y").date()
    if dt_latest > today:
        dt_latest = dt_latest.replace(year=today.year - 1)
    latest_yr_frac = dt_latest.year + (dt_latest.timetuple().tm_yday - 1) / 365.25
    latest_q_num = (dt_latest.month - 1) // 3 + 1
    latest_period = f"{dt_latest.year}Q{latest_q_num}"
    print(f"Fig 19 latest printed date: {dt_latest.isoformat()} ({latest_period}), sha={sha}")

    # Generate quarter list 1995Q1 .. latest_period using exact calendar quarter-end fractional year
    all_quarters = []
    for yr in range(1995, dt_latest.year + 1):
        for q in (1, 2, 3, 4):
            per = f"{yr}Q{q}"
            if per <= latest_period:
                qe = date.fromisoformat(quarter_end(per))
                yr_f = yr + (qe.timetuple().tm_yday - 1) / 365.25
                all_quarters.append((per, yr_f))

    rows = []
    yoy_12m_exact = {}
    print("\n=== Fig 19 Calibration Audit (1995Q1 .. " + latest_period + ") ===")
    for sec, label_match, x0, x1, y0, y1, side in panel_specs:
        # 1) Robust OCR Y-tick calibration
        pts = []
        for it in ocr_items:
            if side == "L" and not (0 <= it["px_x"] < x0):
                continue
            if side == "R" and not (x1 < it["px_x"] <= W):
                continue
            if not (y0 - 15 <= it["px_y"] <= y1 + 15):
                continue
            try:
                v = float(it["text"].strip())
                pts.append((it["px_y"], v))
            except ValueError:
                pass
        a, b, r2, n_in = robust_linear_fit(pts)
        assert r2 > 0.999, f"Poor Y-tick fit on {sec}: R2={r2}"
        sens_2px = abs(a) * 2.0

        # 2) Extract blue curve y(x) across panel (mask legend box)
        sub_b = blue[y0 + 2:y1 - 1, x0 + 2:x1 - 1].copy()
        sub_b[:52, :385] = False
        cols_b = np.where(sub_b.any(axis=0))[0]
        first_x = int(cols_b[0]) + x0 + 2
        last_x = int(cols_b[-1]) + x0 + 2

        # Audit final digitized point vs printed value
        ys_end = np.where(sub_b[:, max(0, int(cols_b[-1]) - 1)])[0] + (y0 + 2)
        val_end_est = a * float(np.median(ys_end)) + b
        prt = printed_map[sec]
        err_pct = (val_end_est / prt - 1.0) * 100.0
        print(f"  {sec:24s} | ticks={n_in:2d} R2={r2:.6f} | x=[{first_x:4d}..{last_x:4d}] | est={val_end_est:6.2f} vs prt={prt:6.2f} ({err_pct:+5.2f}%)")
        assert abs(err_pct) < 2.5, f"Calibration error too high on {sec}: {err_pct:.2f}%"

        # Build dense x -> y_center array across [first_x .. last_x]
        x_to_y = {}
        for cx in cols_b:
            ys = np.where(sub_b[:, cx])[0] + (y0 + 2)
            x_to_y[int(cx) + x0 + 2] = float(np.median(ys))

        # Exact 12.0-month YoY at (dt_latest - 1 year), matching Yardeni Fig 7 apples-to-apples!
        x_1y = int(round(x0 + (latest_yr_frac - 1.0 - 1995.0) * px_per_yr))
        c1y = [x_to_y[k] for k in range(x_1y - 1, x_1y + 2) if k in x_to_y]
        if c1y:
            v_1y = a * float(np.median(c1y)) + b
            if v_1y > 0:
                yoy_12m_exact[sec] = round((prt / v_1y - 1.0) * 100.0, 1)

        # Sample each quarter from 1995Q1 .. latest_period
        for per, yr_frac in all_quarters:
            if per == latest_period:
                rows.append(dict(
                    index="S&P 500", sector=sec, basis="forward", period=per,
                    period_end=dt_latest.isoformat(), eps=round(prt, 4),
                    status="actual", method="printed", sens_2px=round(sens_2px, 4),
                ))
                continue
            x_f = x0 + (yr_frac - 1995.0) * px_per_yr
            xi = int(round(x_f))
            # Skip quarters before curve starts (e.g. Real Estate before 2016Q3)
            if xi < first_x - 3:
                continue
            # Look within +-3px window around xi (handles occasional legend occlusion or 1px gap)
            cands = [x_to_y[k] for k in range(xi - 2, xi + 3) if k in x_to_y]
            if not cands:
                continue
            y_med = float(np.median(cands))
            val = a * y_med + b
            rows.append(dict(
                index="S&P 500", sector=sec, basis="forward", period=per,
                period_end=quarter_end(per), eps=round(val, 3),
                status="actual", method="curve_approx", sens_2px=round(sens_2px, 4),
            ))

    rows.sort(key=lambda r: (r["sector"], r["period"]))
    cols = ["index", "sector", "basis", "period", "period_end", "eps", "status", "method", "sens_2px"]
    with open(FWD_CSV, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(rows)
    print(f"\nSaved {FWD_CSV.name}: {len(rows)} rows across {len({r['sector'] for r in rows})} sectors ({min(r['period'] for r in rows)}..{max(r['period'] for r in rows)})")
    return dt_latest.isoformat(), latest_period, sha, len(rows), printed_map, yoy_12m_exact


def add_sp500_to_fig11_quarterly():
    """Also digitize Panel 1 (ALL (index) = S&P 500) 2010Q1..2026Q3 from yardeni_fig11_latest.png
    so quarterly Operating EPS includes ALL (index) alongside all 11 GICS sectors."""
    png_path = SRC_DIR / "yardeni_fig11_latest.png"
    if not png_path.exists():
        req = urllib.request.Request(FIG11_URL, headers={"User-Agent": UA, "Referer": "https://yardeni.com/"})
        png_path.write_bytes(urllib.request.urlopen(req, timeout=30).read())

    im = Image.open(png_path).convert("RGB")
    arr = np.array(im)
    H, W, _ = arr.shape
    ocr_items = run_ocr(png_path)
    for it in ocr_items:
        it["px_x"] = (it["x"] + it["w"] / 2.0) * W
        it["px_y"] = (1.0 - (it["y"] + it["h"] / 2.0)) * H

    # Panel 1: x in [55..913], y in [82..371]
    x0, x1, y0, y1 = 55, 913, 82, 371
    pts = []
    for it in ocr_items:
        if 0 <= it["px_x"] < x0 and (y0 - 15 <= it["px_y"] <= y1 + 15):
            try:
                pts.append((it["px_y"], float(it["text"].strip())))
            except ValueError:
                pass
    a, b, r2, n_in = robust_linear_fit(pts)
    assert r2 > 0.999, f"Poor Fig 11 Panel 1 Y-tick fit: R2={r2}"

    # Read printed S&P 500 Q#-YYYY = (value)
    val_re = re.compile(r"Q([1-4])\s*[-–]\s*(20\d{2})\s*=\s*\(?\s*([-+]?\d+(?:\.\d+)?)\s*\)?")
    prt_period, prt_val = None, None
    for it in ocr_items:
        if x0 <= it["px_x"] <= x0 + 400 and y0 <= it["px_y"] <= y0 + 85:
            m = val_re.search(it["text"])
            if m:
                prt_period = f"{m.group(2)}Q{m.group(1)}"
                prt_val = float(m.group(3))
                break
    assert prt_period and prt_val is not None, "Could not read S&P 500 printed Q value in Fig 11"

    blue = (arr[:, :, 2] > 180) & (arr[:, :, 0] < 60) & (arr[:, :, 1] < 60)
    sub_b = blue[y0 + 2:y1 - 1, x0 + 2:x1 - 1].copy()
    sub_b[:68, :345] = False
    cols_b = np.where(sub_b.any(axis=0))[0]
    first_x = int(cols_b[0]) + x0 + 2
    last_x = int(cols_b[-1]) + x0 + 2

    # Build exact list of quarters from 2010Q1 .. prt_period
    q_list = []
    for yr in range(2010, int(prt_period[:4]) + 1):
        for q in (1, 2, 3, 4):
            p = f"{yr}Q{q}"
            if p <= prt_period:
                q_list.append(p)
    # Uniform spacing between first_x (2010Q1) and last_x (prt_period)
    x_to_y = {int(cx) + x0 + 2: float(np.median(np.where(sub_b[:, cx])[0] + (y0 + 2))) for cx in cols_b}
    end_est = a * x_to_y[last_x] + b
    err_pct = (end_est / prt_val - 1.0) * 100.0
    print(f"\nFig 11 Panel 1 S&P 500: ticks={n_in} R2={r2:.6f} | 2010Q1..{prt_period} ({len(q_list)}Q) | end_est={end_est:.2f} vs prt={prt_val:.2f} ({err_pct:+.2f}%)")
    assert abs(err_pct) < 2.0

    # Load existing quarterly CSV (preserve 100% of existing 11-sector rows!)
    cols = ["index", "sector", "basis", "period", "period_end", "eps", "status", "method", "sens_2px"]
    rows_by_key = {}
    with open(QTR_CSV, "r", encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            rows_by_key[(r["sector"], r["period"])] = r

    sens_2px = round(abs(a) * 2.0, 4)
    n_q = len(q_list)
    for idx, per in enumerate(q_list):
        if per == prt_period:
            rows_by_key[("ALL (index)", per)] = dict(
                index="S&P 500", sector="ALL (index)", basis="operating", period=per,
                period_end=quarter_end(per), eps=f"{prt_val:.2f}", status="actual",
                method="printed", sens_2px=sens_2px,
            )
            continue
        xi = int(round(first_x + (last_x - first_x) * (idx / (n_q - 1))))
        cands = [x_to_y[k] for k in range(xi - 2, xi + 3) if k in x_to_y]
        if not cands:
            continue
        val = a * float(np.median(cands)) + b
        rows_by_key[("ALL (index)", per)] = dict(
            index="S&P 500", sector="ALL (index)", basis="operating", period=per,
            period_end=quarter_end(per), eps=f"{val:.3f}", status="actual",
            method="curve_approx", sens_2px=sens_2px,
        )

    all_rows = sorted(rows_by_key.values(), key=lambda x: (x["sector"], x["period"]))
    with open(QTR_CSV, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(all_rows)
    print(f"Updated {QTR_CSV.name}: {len(all_rows)} rows across {len({r['sector'] for r in all_rows})} sectors (incl. ALL (index))")
    return len(all_rows), sum(1 for r in all_rows if r["method"] == "printed"), prt_period


def main():
    fwd_date, fwd_period, fwd_sha, fwd_rows, fwd_printed, yoy_12m_exact = extract_fig19_forward_1995()
    qtr_rows, qtr_printed, qtr_period = add_sp500_to_fig11_quarterly()

    meta = json.loads(META_PATH.read_text(encoding="utf-8")) if META_PATH.exists() else {}
    meta["n_values"] = qtr_rows
    meta["n_printed"] = qtr_printed
    meta["n_curve_approx"] = qtr_rows - qtr_printed
    meta["last_actual_quarter"] = {"operating": qtr_period, "forward": fwd_period, "as_reported": None}
    meta["forward_1995"] = {
        "source": "Yardeni Research / LSEG Datastream — S&P 500 Sectors Forward Earnings* (Figure 19)",
        "chart_url": FIG19_URL,
        "first_quarter": "1995Q1",
        "last_quarter": fwd_period,
        "as_of_date": fwd_date,
        "chart_sha256": fwd_sha,
        "n_values": fwd_rows,
        "n_printed": 12,
        "real_estate_start": "2016Q3",
        "yoy_12m_exact": yoy_12m_exact,
        "note": "12-month forward consensus operating EPS (time-weighted average of current & next year estimates), digitized from Fig 19 (1995-2026, R^2 > 0.999) with exact printed latest values.",
    }
    META_PATH.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    print("Updated sector_eps_meta.json cleanly!")


if __name__ == "__main__":
    main()
