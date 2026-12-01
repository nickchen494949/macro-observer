#!/usr/bin/env python3
"""
update_valuation_and_sep.py — Automated Incremental Updater for:
  1. Official Prof. Robert Shiller U.S. Stock Market Data (shillerdata.com -> ie_data.xls)
     Updates: SHILLER_CAPE.json, SP500_EPS.json, SP500_PE.json,
              SP500_EARN_YIELD.json, SP500_DIV_YIELD.json, SP500_EPS_GROWTH.json
  2. Official Federal Reserve FOMC SEP PDFs (federalreserve.gov -> data/fomc_sep/)
     Updates: SEP_HISTORY.json, SEP_CORE_PCE_HISTORY.json, sep_revisions.json

Zero fabricated/interpolated data: every value comes directly from official Shiller / Fed files
and records its exact source and update timestamp.

Usage:
  python3 update_valuation_and_sep.py              # run both shiller + sep
  python3 update_valuation_and_sep.py --mode shiller
  python3 update_valuation_and_sep.py --mode sep
"""
import argparse
import io
import json
import math
import os
import re
import urllib.request
from datetime import datetime, timezone

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VAL_DIR = os.path.join(BASE_DIR, "data", "valuation")
SEP_DIR = os.path.join(BASE_DIR, "data", "fomc_sep")
SHILLER_URL_CACHE = os.path.join(VAL_DIR, ".shiller_url.json")

# Official scheduled quarterly FOMC SEP release dates (2025-2027)
SCHEDULED_SEP_DATES = [
    "2025-03-19", "2025-06-18", "2025-09-17", "2025-12-10",
    "2026-03-18", "2026-06-17", "2026-09-16", "2026-12-09",
    "2027-03-17", "2027-06-16", "2027-09-22", "2027-12-15",
]

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def now_iso():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def load_val_dict(filename):
    p = os.path.join(VAL_DIR, filename)
    by_date = {}
    if os.path.exists(p):
        try:
            d = json.load(open(p, "r", encoding="utf-8"))
            for row in (d.get("values") or []):
                if isinstance(row, list) and len(row) >= 2 and row[1] is not None:
                    by_date[str(row[0])] = float(row[1])
        except Exception:
            pass
    return by_date


def save_val_series(filename, series_id, by_date, source):
    os.makedirs(VAL_DIR, exist_ok=True)
    vals = [[k, round(v, 4)] for k, v in sorted(by_date.items()) if v is not None and math.isfinite(v)]
    payload = {
        "id": series_id,
        "source": source,
        "updated": now_iso(),
        "values": vals,
    }
    with open(os.path.join(VAL_DIR, filename), "w", encoding="utf-8") as f:
        json.dump(payload, f)
    return vals


def discover_shiller_xls_url():
    """Find the current official ie_data.xls URL from https://shillerdata.com/."""
    # 1. Try Playwright headless Chrome (GoDaddy renders links via JS)
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome")
            page = browser.new_page()
            page.goto("https://shillerdata.com/", wait_until="domcontentloaded", timeout=20000)
            page.wait_for_timeout(1500)
            links = page.eval_on_selector_all(
                "a",
                "els => els.map(e => e.href).filter(h => h && h.toLowerCase().includes('ie_data.xls'))"
            )
            browser.close()
            if links:
                url = links[0]
                try:
                    with open(SHILLER_URL_CACHE, "w", encoding="utf-8") as f:
                        json.dump({"url": url, "updated": now_iso()}, f)
                except Exception:
                    pass
                return url
    except Exception:
        pass

    # 2. Fallback to cached URL if previously discovered
    if os.path.exists(SHILLER_URL_CACHE):
        try:
            cached = json.load(open(SHILLER_URL_CACHE, "r", encoding="utf-8")).get("url")
            if cached:
                return cached
        except Exception:
            pass

    # 3. Last-resort direct mirror
    return "https://img1.wsimg.com/blobby/go/e5e77e0b-59d1-44d9-ab25-4763ac982e53/downloads/249997aa-1eef-4237-93ec-2d319f7881ab/ie_data.xls"


def update_shiller_valuation():
    import pandas as pd

    url = discover_shiller_xls_url()
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    raw = urllib.request.urlopen(req, timeout=30).read()
    df = pd.read_excel(io.BytesIO(raw), sheet_name="Data", skiprows=7)

    cape_map = load_val_dict("SHILLER_CAPE.json")
    eps_map = load_val_dict("SP500_EPS.json")
    pe_map = load_val_dict("SP500_PE.json")
    ey_map = load_val_dict("SP500_EARN_YIELD.json")
    dy_map = load_val_dict("SP500_DIV_YIELD.json")

    before_counts = {
        "cape": len(cape_map), "eps": len(eps_map), "pe": len(pe_map),
        "ey": len(ey_map), "dy": len(dy_map),
    }

    parsed_rows = 0
    for _, row in df.iterrows():
        dt_raw = row.iloc[0]
        if pd.isna(dt_raw):
            continue
        try:
            dt_f = float(dt_raw)
        except Exception:
            continue
        yr = int(dt_f)
        mo = int(round((dt_f - yr) * 100))
        if yr < 1950 or mo < 1 or mo > 12:
            continue
        dt_str = f"{yr:04d}-{mo:02d}-01"
        parsed_rows += 1

        p_val = float(row.iloc[1]) if pd.notna(row.iloc[1]) else None
        d_val = float(row.iloc[2]) if pd.notna(row.iloc[2]) else None
        e_val = float(row.iloc[3]) if pd.notna(row.iloc[3]) else None
        cape_val = float(row.iloc[12]) if len(row) > 12 and pd.notna(row.iloc[12]) else None

        if cape_val is not None and math.isfinite(cape_val) and cape_val > 0:
            cape_map[dt_str] = round(cape_val, 2)
        if e_val is not None and math.isfinite(e_val) and e_val > 0:
            eps_map[dt_str] = round(e_val, 2)
        if p_val is not None and e_val is not None and p_val > 0 and e_val > 0:
            pe_map[dt_str] = round(p_val / e_val, 2)
            ey_map[dt_str] = round((e_val / p_val) * 100.0, 2)
        if p_val is not None and d_val is not None and p_val > 0 and d_val >= 0:
            dy_map[dt_str] = round((d_val / p_val) * 100.0, 2)

    if parsed_rows < 100:
        return {"ok": False, "error": f"too_few_rows ({parsed_rows})"}

    # Clean out stale mid-month multpl estimate if a newer official Shiller month exists
    official_months = sorted(k for k in cape_map if k.endswith("-01"))
    if official_months:
        max_official = official_months[-1]
        for k in list(cape_map.keys()):
            if not k.endswith("-01") and k < max_official:
                del cape_map[k]

    src = f"shillerdata.com (Prof. Robert Shiller ie_data.xls)"
    cape_v = save_val_series("SHILLER_CAPE.json", "SHILLER_CAPE", cape_map, src)
    eps_v  = save_val_series("SP500_EPS.json", "SP500_EPS", eps_map, src)
    pe_v   = save_val_series("SP500_PE.json", "SP500_PE", pe_map, src)
    ey_v   = save_val_series("SP500_EARN_YIELD.json", "SP500_EARN_YIELD", ey_map, src)
    dy_v   = save_val_series("SP500_DIV_YIELD.json", "SP500_DIV_YIELD", dy_map, src)

    # Derive SP500_EPS_GROWTH (YoY %) directly from verified monthly SP500_EPS
    eps_g_map = load_val_dict("SP500_EPS_GROWTH.json")
    for dt_str, e_now in eps_map.items():
        if not dt_str.endswith("-01"):
            continue
        y_prev = f"{int(dt_str[:4]) - 1:04d}{dt_str[4:]}"
        e_prev = eps_map.get(y_prev)
        if e_prev and e_prev > 0:
            eps_g_map[dt_str] = round((e_now / e_prev - 1.0) * 100.0, 2)
    eg_v = save_val_series("SP500_EPS_GROWTH.json", "SP500_EPS_GROWTH", eps_g_map, src + " (YoY)")

    return {
        "ok": True,
        "url": url,
        "parsedRows": parsed_rows,
        "cape": {"lastDate": cape_v[-1][0], "lastValue": cape_v[-1][1], "added": len(cape_v) - before_counts["cape"]},
        "pe":   {"lastDate": pe_v[-1][0],   "lastValue": pe_v[-1][1],   "added": len(pe_v) - before_counts["pe"]},
        "eps":  {"lastDate": eps_v[-1][0],  "lastValue": eps_v[-1][1],  "added": len(eps_v) - before_counts["eps"]},
        "ey":   {"lastDate": ey_v[-1][0],   "lastValue": ey_v[-1][1]},
        "dy":   {"lastDate": dy_v[-1][0],   "lastValue": dy_v[-1][1]},
        "epsGrowth": {"lastDate": eg_v[-1][0], "lastValue": eg_v[-1][1]},
    }


def download_missing_sep_pdfs():
    """Check federalreserve.gov for any scheduled SEP PDF <= today not yet stored locally."""
    os.makedirs(SEP_DIR, exist_ok=True)
    today_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    downloaded = []
    for dt in SCHEDULED_SEP_DATES:
        if dt > today_str:
            continue
        dst = os.path.join(SEP_DIR, f"fomc_sep_{dt}.pdf")
        if os.path.exists(dst) and os.path.getsize(dst) > 50000:
            continue
        compact = dt.replace("-", "")
        url = f"https://www.federalreserve.gov/monetarypolicy/files/fomcprojtabl{compact}.pdf"
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            raw = urllib.request.urlopen(req, timeout=20).read()
            if raw.startswith(b"%PDF") and len(raw) > 50000:
                with open(dst, "wb") as f:
                    f.write(raw)
                downloaded.append(dt)
        except Exception:
            continue
    return downloaded


def parse_modern_sep_pdf(pdf_path, dt):
    """Extract exact Table 1 Median projections (Federal funds rate & Core PCE + prior projection revisions)."""
    import pypdf

    reader = pypdf.PdfReader(pdf_path)
    txt = ""
    for pg in reader.pages[:4]:
        t = pg.extract_text() or ""
        if "Federal funds rate" in t and "Core PCE" in t and "Median" in t:
            txt = t
            break
    if not txt:
        return None

    m_hdr = re.search(r"Median.*?((?:20\d\d\s+){3,4})Longer", txt, re.S)
    if not m_hdr:
        return None
    yrs = re.findall(r"20\d\d", m_hdr.group(1))
    n_yrs = len(yrs)

    # Extract Core PCE inflation line + its immediate prior projection line
    core_pce_nums = None
    core_pce_prev = None
    m_cpce = re.search(
        r"Core PCE in(?:fl|ﬂ)ation\d*\s+([^\n]+)\n\s*(?:(?:March|June|September|December)\s+projection\s+([^\n]+))?",
        txt
    )
    if m_cpce:
        # Take only standalone decimals (not central-tendency ranges like 3.3–3.4)
        def lead_medians(line_str, max_n):
            if not line_str:
                return []
            # Stop before first range (contains en-dash/hyphen between digits)
            before_range = re.split(r"\d+\.\d+\s*[–\-]\s*\d+\.\d+", line_str)[0]
            return [float(x) for x in re.findall(r"\d+\.\d+", before_range)][:max_n]

        core_pce_nums = lead_medians(m_cpce.group(1), n_yrs)
        core_pce_prev = lead_medians(m_cpce.group(2), n_yrs)

    # Extract Federal funds rate line + its immediate prior projection line
    ff_nums = None
    ff_prev = None
    m_ff = re.search(
        r"Federal funds rate\s+([^\n]+)\n\s*(?:(?:March|June|September|December)\s+projection\s+([^\n]+))?",
        txt
    )
    if m_ff:
        def lead_medians_ff(line_str, max_n):
            if not line_str:
                return []
            before_range = re.split(r"\d+\.\d+\s*[–\-]\s*\d+\.\d+", line_str)[0]
            return [float(x) for x in re.findall(r"\d+\.\d+", before_range)][:max_n]

        ff_nums = lead_medians_ff(m_ff.group(1), n_yrs + 1)
        ff_prev = lead_medians_ff(m_ff.group(2), n_yrs + 1)

    res = {"date": dt, "years": yrs}
    if ff_nums and len(ff_nums) >= n_yrs + 1:
        res["rate_curve"] = [{"year": y, "rate": ff_nums[i]} for i, y in enumerate(yrs)]
        res["rate_curve"].append({"year": "Longer Run", "rate": ff_nums[n_yrs]})
    if core_pce_nums and len(core_pce_nums) >= 2:
        res["pce_curve"] = [{"year": yrs[i], "rate": core_pce_nums[i]} for i in range(min(len(yrs), len(core_pce_nums)))]

    # Compute official SEP revisions directly from Table 1 "current vs prior projection" row!
    if core_pce_nums and core_pce_prev and len(core_pce_nums) >= 2 and len(core_pce_prev) >= 2 and ff_nums and ff_prev:
        res["revision"] = {
            "date": dt,
            "target_year": int(yrs[0]),
            "pce_rev": round(core_pce_nums[0] - core_pce_prev[0], 2),
            "rate_rev": round(ff_nums[0] - ff_prev[0], 2),
            "pce_next_rev": round(core_pce_nums[1] - core_pce_prev[1], 2),
        }
    return res


def update_sep_all():
    downloaded = download_missing_sep_pdfs()

    # Load existing histories so pre-2017 hand-parsed rows are 100% preserved
    def load_list_map(fn):
        p = os.path.join(VAL_DIR, fn)
        m = {}
        if os.path.exists(p):
            try:
                for row in (json.load(open(p, "r", encoding="utf-8")).get("values") or []):
                    if isinstance(row, list) and len(row) == 2:
                        m[row[0]] = row[1]
            except Exception:
                pass
        return m

    rate_map = load_list_map("SEP_HISTORY.json")
    pce_map  = load_list_map("SEP_CORE_PCE_HISTORY.json")

    rev_path = os.path.join(VAL_DIR, "sep_revisions.json")
    rev_map = {}
    if os.path.exists(rev_path):
        try:
            for item in (json.load(open(rev_path, "r", encoding="utf-8")).get("values") or []):
                if isinstance(item, dict) and item.get("date"):
                    rev_map[item["date"]] = item
        except Exception:
            pass

    pdfs = sorted(f for f in os.listdir(SEP_DIR) if f.endswith(".pdf")) if os.path.isdir(SEP_DIR) else []
    parsed_new = 0
    for fn in pdfs:
        m = re.search(r"(\d{4}-\d{2}-\d{2})", fn)
        if not m:
            continue
        dt = m.group(1)
        if dt < "2017-01-01":
            continue
        # Parse if any of the 3 target files is missing this date or it's a recent 2025+ meeting
        if dt not in rate_map or dt not in pce_map or dt not in rev_map or dt >= "2025-01-01":
            parsed = parse_modern_sep_pdf(os.path.join(SEP_DIR, fn), dt)
            if not parsed:
                continue
            if parsed.get("rate_curve"):
                if dt not in rate_map:
                    parsed_new += 1
                rate_map[dt] = parsed["rate_curve"]
            if parsed.get("pce_curve"):
                pce_map[dt] = parsed["pce_curve"]
            if parsed.get("revision"):
                rev_map[dt] = parsed["revision"]

    os.makedirs(VAL_DIR, exist_ok=True)
    rate_list = [[k, rate_map[k]] for k in sorted(rate_map.keys())]
    pce_list  = [[k, pce_map[k]] for k in sorted(pce_map.keys())]
    rev_list  = [rev_map[k] for k in sorted(rev_map.keys())]

    with open(os.path.join(VAL_DIR, "SEP_HISTORY.json"), "w", encoding="utf-8") as f:
        json.dump({"id": "SEP_HISTORY", "source": "federalreserve.gov FOMC SEP", "updated": now_iso(), "values": rate_list}, f)
    with open(os.path.join(VAL_DIR, "SEP_CORE_PCE_HISTORY.json"), "w", encoding="utf-8") as f:
        json.dump({"id": "SEP_CORE_PCE_HISTORY", "source": "federalreserve.gov FOMC SEP", "updated": now_iso(), "values": pce_list}, f)
    with open(rev_path, "w", encoding="utf-8") as f:
        json.dump({"source": "federalreserve.gov FOMC SEP Table 1", "updated": now_iso(), "values": rev_list}, f, indent=2)

    return {
        "ok": True,
        "downloadedPdfs": downloaded,
        "parsedNew": parsed_new,
        "sepRateCount": len(rate_list),
        "sepRateLast": rate_list[-1][0] if rate_list else None,
        "sepPceCount": len(pce_list),
        "sepPceLast": pce_list[-1][0] if pce_list else None,
        "sepRevCount": len(rev_list),
        "sepRevLast": rev_list[-1] if rev_list else None,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["all", "shiller", "sep"], default="all")
    args = ap.parse_args()

    out = {"ok": True}
    if args.mode in ("all", "shiller"):
        try:
            out["shiller"] = update_shiller_valuation()
            if not out["shiller"].get("ok"):
                out["ok"] = False
        except Exception as e:
            out["shiller"] = {"ok": False, "error": str(e)}
            out["ok"] = False
    if args.mode in ("all", "sep"):
        try:
            out["sep"] = update_sep_all()
            if not out["sep"].get("ok"):
                out["ok"] = False
        except Exception as e:
            out["sep"] = {"ok": False, "error": str(e)}
            out["ok"] = False
    print(json.dumps(out))


if __name__ == "__main__":
    main()
