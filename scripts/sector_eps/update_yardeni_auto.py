#!/usr/bin/env python3
"""
update_yardeni_auto.py — Fully Automated Updater for Yardeni / LSEG S&P 500 Sector Operating EPS (Figure 11)

Fetches the live official Figure 11 chart directly from Yardeni Research's LSEG Datastream gateway:
  https://product.datastream.com/dscharting/gateway.aspx?guid=a5e52a8a-c58e-4673-accd-3c2b41bcb43c&action=REFRESH

Uses macOS native Apple Vision OCR (VNRecognizeTextRequest, .accurate) to read all 11 GICS sector
printed boxes (`Q#-YYYY = (value)`) with spatial pairing + strict validation (must match all 11 sectors
with confidence >= 0.85 before writing), then incrementally upserts into:
  - data/sector_eps/sector_eps_quarterly.csv
  - data/sector_eps/sector_eps_meta.json

Zero fabricated/interpolated data; preserves 100% of historical rows.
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

BASE_DIR = Path(__file__).resolve().parents[2]
OUT_DIR = BASE_DIR / "data" / "sector_eps"
SRC_DIR = OUT_DIR / "source"
CSV_PATH = OUT_DIR / "sector_eps_quarterly.csv"
META_PATH = OUT_DIR / "sector_eps_meta.json"

FIG11_URL = (
    "https://product.datastream.com/dscharting/gateway.aspx"
    "?guid=a5e52a8a-c58e-4673-accd-3c2b41bcb43c&action=REFRESH"
)
FIG19_URL = (
    "https://product.datastream.com/dscharting/gateway.aspx"
    "?guid=4dbaf076-264a-42b6-939a-b314f09985e5&action=REFRESH"
)
FWD_CSV_PATH = OUT_DIR / "sector_eps_forward_1995.csv"
YARDENI_PAGE_URL = "https://yardeni.com/charts/us-stock-market/stock-market-fundamentals/sp-500-quarterly-metrics"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

TARGET_SECTORS = [
    "ALL (index)",
    "Communication Services",
    "Consumer Discretionary",
    "Consumer Staples",
    "Energy",
    "Financials",
    "Health Care",
    "Industrials",
    "Information Technology",
    "Materials",
    "Real Estate",
    "Utilities",
]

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
let handler = VNImageRequestHandler(cgImage: cg, options: [:])
try handler.perform([req])
var items: [[String: Any]] = []
for obs in (req.results ?? []) {
    guard let top = obs.topCandidates(1).first else { continue }
    let bb = obs.boundingBox
    items.append([
        "text": top.string,
        "x": bb.origin.x,
        "y": bb.origin.y,
        "w": bb.width,
        "h": bb.height,
        "conf": top.confidence
    ])
}
let data = try JSONSerialization.data(withJSONObject: items, options: [])
print(String(data: data, encoding: .utf8)!)
'''


def quarter_end(period: str) -> str:
    y, q = int(period[:4]), int(period[5])
    m = q * 3
    d = {3: 31, 6: 30, 9: 30, 12: 31}[m]
    return date(y, m, d).isoformat()


def run_vision_ocr(png_path: Path):
    with tempfile.NamedTemporaryFile("w", suffix=".swift", delete=False) as tf:
        tf.write(SWIFT_OCR)
        swift_path = tf.name
    try:
        res = subprocess.run(["swift", swift_path, str(png_path)], capture_output=True, text=True, timeout=45)
        if res.returncode != 0:
            raise RuntimeError(f"Vision OCR failed: {res.stderr.strip()[:200]}")
        return json.loads(res.stdout)
    finally:
        try:
            os.unlink(swift_path)
        except OSError:
            pass


def match_sector_label(raw_text: str):
    cleaned = re.sub(r"^[\s•\-–—·*]+", "", raw_text or "").strip()
    low = cleaned.lower()
    if low in ("s&p 500", "s&p 500 index") or low.startswith("s&p 500 forward"):
        return "ALL (index)"
    for sec in TARGET_SECTORS:
        if sec == "ALL (index)":
            continue
        if low == sec.lower() or low.endswith(sec.lower()) or low.startswith(sec.lower() + " forward"):
            return sec
    return None


def sync_fig19_forward_latest():
    """Incrementally upsert the latest 12 printed Forward Operating EPS values from Yardeni Fig 19."""
    if not FWD_CSV_PATH.exists():
        return None
    req = urllib.request.Request(FIG19_URL, headers={"User-Agent": UA, "Referer": "https://yardeni.com/"})
    raw = urllib.request.urlopen(req, timeout=30).read()
    if not raw.startswith(b"\x89PNG") or len(raw) < 80000:
        return None
    sha = hashlib.sha256(raw).hexdigest()[:12]
    png_path = SRC_DIR / "yardeni_fig19_latest.png"
    png_path.write_bytes(raw)
    items = run_vision_ocr(png_path)

    val_re = re.compile(r"\(([A-Z][a-z]{2}\s+\d{1,2})\s*=\s*([-+]?\d+(?:\.\d+)?)\)")
    parsed = {}
    latest_md = None
    for it in items:
        t = (it.get("text") or "").strip()
        m = val_re.search(t)
        if not m:
            continue
        sec = match_sector_label(t.split("(")[0].strip())
        if sec:
            latest_md = m.group(1)
            parsed[sec] = round(float(m.group(2)), 4)
    if len(parsed) < 12 or not latest_md:
        return None

    today = date.today()
    dt_latest = datetime.strptime(f"{latest_md} {today.year}", "%b %d %Y").date()
    if dt_latest > today:
        dt_latest = dt_latest.replace(year=today.year - 1)
    q_num = (dt_latest.month - 1) // 3 + 1
    new_period = f"{dt_latest.year}Q{q_num}"

    cols = ["index", "sector", "basis", "period", "period_end", "eps", "status", "method", "sens_2px"]
    rows_by_key = {}
    sens_by_sec = {}
    with open(FWD_CSV_PATH, "r", encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            rows_by_key[(r["sector"], r["period"])] = r
            if r.get("sens_2px"):
                sens_by_sec[r["sector"]] = r["sens_2px"]
    for sec in TARGET_SECTORS:
        rows_by_key[(sec, new_period)] = {
            "index": "S&P 500", "sector": sec, "basis": "forward", "period": new_period,
            "period_end": dt_latest.isoformat(), "eps": f"{parsed[sec]:.2f}", "status": "actual",
            "method": "printed", "sens_2px": sens_by_sec.get(sec, ""),
        }
    all_rows = sorted(rows_by_key.values(), key=lambda x: (x["sector"], x["period"]))
    with open(FWD_CSV_PATH, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(all_rows)
    return {
        "source": "Yardeni Research / LSEG Datastream — S&P 500 Sectors Forward Earnings* (Figure 19)",
        "chart_url": FIG19_URL,
        "first_quarter": min(r["period"] for r in all_rows),
        "last_quarter": max(r["period"] for r in all_rows),
        "as_of_date": dt_latest.isoformat(),
        "chart_sha256": sha,
        "n_values": len(all_rows),
        "n_printed": sum(1 for r in all_rows if r.get("method") == "printed"),
        "real_estate_start": "2016Q3",
        "note": "12-month forward consensus operating EPS (time-weighted average of current & next year estimates), digitized from Fig 19 (1995-present, R^2 > 0.999) with auto-synced printed latest values.",
    }


def parse_fig11_ocr(items):
    """Spatially pair each sector title box with the `Q#-YYYY = (value)` box directly below it."""
    val_re = re.compile(r"Q([1-4])\s*[-–]\s*(20\d{2})\s*=\s*\(?\s*([-+]?\d+(?:\.\d+)?)\s*\)?")
    sector_boxes = []
    val_boxes = []
    for it in items:
        t = (it.get("text") or "").strip()
        sec = match_sector_label(t)
        if sec:
            sector_boxes.append((sec, it))
            continue
        m = val_re.search(t)
        if m:
            q, yr, val_s = m.group(1), m.group(2), m.group(3)
            val_boxes.append((f"{yr}Q{q}", float(val_s), it))

    parsed = {}
    for sec, sbox in sector_boxes:
        sx, sy = sbox["x"], sbox["y"]
        best = None
        best_dist = 999.0
        for period, val, vbox in val_boxes:
            dx = abs(vbox["x"] - sx)
            dy = sy - vbox["y"]  # Vision y increases bottom->top, so value sits slightly BELOW sector label (dy > 0)
            if dx <= 0.06 and 0.002 <= dy <= 0.035:
                dist = dx + dy
                if dist < best_dist:
                    best_dist = dist
                    best = (period, val, vbox.get("conf", 0.0))
        if best is not None:
            parsed[sec] = {"period": best[0], "eps": round(best[1], 4), "conf": round(float(best[2]), 3)}
    return parsed


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    SRC_DIR.mkdir(parents=True, exist_ok=True)

    req = urllib.request.Request(FIG11_URL, headers={"User-Agent": UA, "Referer": "https://yardeni.com/"})
    raw = urllib.request.urlopen(req, timeout=30).read()
    if not raw.startswith(b"\x89PNG") or len(raw) < 50000:
        raise RuntimeError(f"Invalid PNG payload ({len(raw)} bytes)")

    img_sha = hashlib.sha256(raw).hexdigest()[:12]
    latest_png = SRC_DIR / "yardeni_fig11_latest.png"
    latest_png.write_bytes(raw)

    ocr_items = run_vision_ocr(latest_png)
    parsed = parse_fig11_ocr(ocr_items)

    missing = [s for s in TARGET_SECTORS if s not in parsed]
    if missing:
        raise RuntimeError(f"Incomplete OCR ({len(parsed)}/12); missing: {missing}")

    low_conf = [s for s, v in parsed.items() if v["conf"] < 0.85]
    if low_conf:
        raise RuntimeError(f"Low OCR confidence on: {low_conf}")

    periods = sorted({v["period"] for v in parsed.values()})
    if len(periods) != 1:
        raise RuntimeError(f"Inconsistent quarters parsed across sectors: {periods}")
    new_period = periods[0]

    # Load existing CSV rows and upsert the 11 verified printed values
    cols = ["index", "sector", "basis", "period", "period_end", "eps", "status", "method", "sens_2px"]
    rows_by_key = {}
    sens_by_sector = {}
    if CSV_PATH.exists():
        with open(CSV_PATH, "r", encoding="utf-8", newline="") as f:
            for r in csv.DictReader(f):
                key = (r["sector"], r["period"])
                rows_by_key[key] = r
                if r.get("sens_2px"):
                    sens_by_sector[r["sector"]] = r["sens_2px"]

    added = 0
    revised = 0
    for sec in TARGET_SECTORS:
        v = parsed[sec]
        key = (sec, new_period)
        new_row = {
            "index": "S&P 500",
            "sector": sec,
            "basis": "operating",
            "period": new_period,
            "period_end": quarter_end(new_period),
            "eps": f"{v['eps']:.2f}",
            "status": "actual",
            "method": "printed",
            "sens_2px": sens_by_sector.get(sec, ""),
        }
        prev = rows_by_key.get(key)
        if prev is None:
            added += 1
        else:
            try:
                if abs(float(prev["eps"]) - v["eps"]) > 1e-4:
                    revised += 1
            except Exception:
                revised += 1
        rows_by_key[key] = new_row

    all_rows = sorted(rows_by_key.values(), key=lambda x: (x["sector"], x["period"]))
    with open(CSV_PATH, "w", encoding="utf-8", newline="") as f:
        w = csv.DictWriter(f, fieldnames=cols)
        w.writeheader()
        w.writerows(all_rows)

    last_q = max(r["period"] for r in all_rows)
    first_q = min(r["period"] for r in all_rows)
    n_printed = sum(1 for r in all_rows if r.get("method") == "printed")
    today_str = date.today().isoformat()

    prev_meta = json.loads(META_PATH.read_text(encoding="utf-8")) if META_PATH.exists() else {}
    fwd_meta = None
    try:
        fwd_meta = sync_fig19_forward_latest()
    except Exception:
        fwd_meta = None
    prev_fwd_meta = prev_meta.get("forward_1995") if isinstance(prev_meta, dict) else None
    if fwd_meta is not None and prev_fwd_meta and prev_fwd_meta.get("yoy_12m_exact") and fwd_meta.get("as_of_date") == prev_fwd_meta.get("as_of_date"):
        fwd_meta["yoy_12m_exact"] = prev_fwd_meta["yoy_12m_exact"]
    if fwd_meta is None:
        fwd_meta = prev_fwd_meta

    meta = {
        "source": "Yardeni Research / LSEG I/B/E/S — S&P 500 sectors quarterly operating EPS (Figure 11)",
        "source_url": YARDENI_PAGE_URL,
        "chart_url": FIG11_URL,
        "provider": "yardeni",
        "auto_synced": True,
        "synced_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "chart_sha256": img_sha,
        "file_as_of": today_str,
        "header_actuals_through": quarter_end(last_q),
        "last_actual_quarter": {
            "operating": last_q,
            "forward": fwd_meta["last_quarter"] if fwd_meta else None,
            "as_reported": None,
        },
        "first_estimate_quarter": {"operating": None, "as_reported": None},
        "first_quarter": first_q,
        "n_values": len(all_rows),
        "n_printed": n_printed,
        "n_curve_approx": len(all_rows) - n_printed,
        "forward_1995": fwd_meta,
        "note": (
            f"Operating EPS (2010Q1..{last_q}) & 12M Forward EPS (1995Q1..{fwd_meta['last_quarter'] if fwd_meta else 'present'}). "
            f"Sector EPS is per sector-index unit; levels are NOT additive across sectors. Real Estate starts 2016Q3."
        ),
    }
    META_PATH.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    print(json.dumps({
        "ok": True,
        "quarter": new_period,
        "file_as_of": today_str,
        "added": added,
        "revised": revised,
        "totalRows": len(all_rows),
        "printedRows": n_printed,
        "sha256": img_sha,
        "values": {s: parsed[s]["eps"] for s in TARGET_SECTORS},
    }))


if __name__ == "__main__":
    main()
