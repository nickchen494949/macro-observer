#!/usr/bin/env python3
"""
update_luxury_indices.py
========================
Maintains and auto-updates physical luxury market time series in `data/valuation/`:

1. Chrono24 ChronoPulse Secondary Watch Indices (daily, 2019-01-01 -> present, 600k+ real transactions, base 2019-01=1000):
   - LUX_CP_MARKET.json  : Global Luxury Watch Market Index (143 top models across 14 brands)
   - LUX_CP_PATEK.json   : Patek Philippe Secondary Index (Ultra-HNW)
   - LUX_CP_AP.json      : Audemars Piguet Secondary Index (Ultra-HNW)
   - LUX_CP_ROLEX.json   : Rolex Secondary Index
   - LUX_CP_CARTIER.json : Cartier Secondary Index
   - LUX_CP_OMEGA.json   : Omega Secondary Index (Mass-affluent / entry luxury)

2. Bob's Watches Completed Rolex Transactions (monthly USD, 2011-11 -> present, 15-year long cycle):
   - LUX_BOBS_DAYTONA.json    : Rolex Daytona Monthly Average Sale Price (USD)
   - LUX_BOBS_ROLEX.json      : All Rolex Monthly Average Sale Price (USD)
   - LUX_BOBS_SUBMARINER.json : Rolex Submariner Monthly Average Sale Price (USD)

3. Official Swiss Watch & Clock Exports (Swiss Federal Office for Customs & Border Security BAZG,
   Open Data `CTCI5_EXP_en_v1.csv`, SITC/CTCI3 = 885, monthly, 1988-01 -> present, 38-year history):
   - LUX_SWISS_WATCH_EXPORTS.json : Monthly Exports (Mil. CHF, 1988-01 -> present)
   - LUX_SWISS_WATCH_TTM.json     : 12-Month Rolling Total Exports (Billion CHF, 1988-12 -> present, non-seasonal)
   - LUX_SWISS_WATCH_YOY.json     : Monthly YoY % growth (1989-01 -> present, matches FH official headlines)

All updates preserve historical data on disk; BAZG 38-year slice (~145 MB via binary-searched HTTP Range)
checks `Last-Modified` / `Content-Length` via HEAD and only re-downloads when BAZG publishes a new month.
"""

import collections
import concurrent.futures
import csv
import json
import os
import re
import urllib.request
from datetime import datetime, timezone

try:
    from curl_cffi import requests as cf_requests
except ImportError:
    cf_requests = None

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VAL_DIR = os.path.join(BASE_DIR, "data", "valuation")

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json,text/csv,text/html,*/*",
}

BAZG_CTCI5_URL = "https://ocean.bazg.admin.ch/open-data-reports/CTCI5_EXP_en_v1/CTCI5_EXP_en_v1.csv"


def load_doc(file_id):
    p = os.path.join(VAL_DIR, f"{file_id}.json")
    if not os.path.exists(p):
        return {}
    try:
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def load_series(file_id):
    d = load_doc(file_id)
    try:
        return {str(dt): float(val) for dt, val in d.get("values", []) if val is not None}
    except Exception:
        return {}


def save_series(file_id, by_date, meta=None):
    os.makedirs(VAL_DIR, exist_ok=True)
    values = [[d, round(by_date[d], 4)] for d in sorted(by_date.keys())]
    payload = {
        "id": file_id,
        "updated": datetime.now(timezone.utc).isoformat(),
        "values": values,
    }
    if meta:
        payload.update(meta)
    p = os.path.join(VAL_DIR, f"{file_id}.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    return values


def update_chronopulse():
    """Fetch 2019-01 -> present daily real-transaction luxury watch indices from Chrono24 ChronoPulse."""
    targets = [
        ("LUX_CP_MARKET",  "Market",         "Chrono24 ChronoPulse Global Luxury Watch Market Index (143 models, 2019-01=1000)"),
        ("LUX_CP_PATEK",   "patekphilippe",  "Chrono24 ChronoPulse Patek Philippe Index (2019-01=1000)"),
        ("LUX_CP_AP",      "audemarspiguet", "Chrono24 ChronoPulse Audemars Piguet Index (2019-01=1000)"),
        ("LUX_CP_ROLEX",   "rolex",          "Chrono24 ChronoPulse Rolex Index (2019-01=1000)"),
        ("LUX_CP_CARTIER", "cartier",        "Chrono24 ChronoPulse Cartier Index (2019-01=1000)"),
        ("LUX_CP_OMEGA",   "omega",          "Chrono24 ChronoPulse Omega Index (2019-01=1000)"),
    ]
    results = {}
    if cf_requests is None:
        for file_id, _, _ in targets:
            results[file_id] = {"ok": False, "error": "curl_cffi_not_installed"}
        return results

    try:
        s = cf_requests.Session(impersonate="chrome")
        s.get("https://www.chrono24.com/chronopulse.htm", timeout=20)
    except Exception as e:
        for file_id, _, _ in targets:
            results[file_id] = {"ok": False, "error": f"session_init: {e}"}
        return results

    for file_id, cp_type, desc in targets:
        by_date = load_series(file_id)
        try:
            url = f"https://www.chrono24.com/api/priceindex/performance-chart.json?type={cp_type}&period=max"
            r = s.get(
                url,
                headers={"Accept": "application/json", "Referer": "https://www.chrono24.com/chronopulse.htm"},
                timeout=25,
            )
            if r.status_code != 200:
                raise RuntimeError(f"HTTP {r.status_code}")
            raw = r.json()
            pts = raw.get("priceIndexData", [])
            added = 0
            for pt in pts:
                dt = (pt.get("x") or {}).get("value")
                mean_v = ((pt.get("y") or {}).get("mean") or {}).get("value")
                if dt and mean_v is not None:
                    dt_s = str(dt)[:10]
                    if dt_s not in by_date:
                        added += 1
                    by_date[dt_s] = float(mean_v)
            if by_date:
                vals = save_series(
                    file_id,
                    by_date,
                    {
                        "source": "Chrono24 ChronoPulse (completed transactions)",
                        "type": cp_type,
                        "base": "2019-01-01=1000",
                        "description": desc,
                    },
                )
                results[file_id] = {
                    "ok": True,
                    "points": len(vals),
                    "added": added,
                    "firstDate": vals[0][0],
                    "lastDate": vals[-1][0],
                    "lastValue": vals[-1][1],
                }
            else:
                results[file_id] = {"ok": False, "error": "empty_series"}
        except Exception as e:
            results[file_id] = {"ok": False, "error": str(e), "cachedPoints": len(by_date)}
    return results


def update_bobs_watches():
    """Fetch 15-year (2011-11 -> present) monthly completed transaction average prices from Bob's Watches."""
    url = "https://www.bobswatches.com/ajax/frontend/ajax?action=marketReportData"
    hdrs = dict(HEADERS)
    hdrs["Referer"] = "https://www.bobswatches.com/rolex-market-report"
    hdrs["X-Requested-With"] = "XMLHttpRequest"
    targets = [
        ("LUX_BOBS_DAYTONA",    "daytona",    "Bob's Watches Rolex Daytona Monthly Average Sale Price (USD, 2011+)"),
        ("LUX_BOBS_ROLEX",      "rolex",      "Bob's Watches All Rolex Monthly Average Sale Price (USD, 2011+)"),
        ("LUX_BOBS_SUBMARINER", "submariner", "Bob's Watches Rolex Submariner Monthly Average Sale Price (USD, 2011+)"),
    ]
    results = {}
    try:
        req = urllib.request.Request(url, headers=hdrs)
        raw = json.loads(urllib.request.urlopen(req, timeout=20).read().decode("utf-8"))
        price_obj = raw.get("price", {})
        for file_id, key, desc in targets:
            by_date = load_series(file_id)
            arr = price_obj.get(key, [])
            added = 0
            for item in arr:
                if not isinstance(item, (list, tuple)) or len(item) < 2:
                    continue
                ym, val = str(item[0]), item[1]
                if re.match(r"^\d{4}-\d{2}$", ym) and val is not None:
                    dt_s = f"{ym}-01"
                    if dt_s not in by_date:
                        added += 1
                    by_date[dt_s] = float(val)
            if by_date:
                vals = save_series(
                    file_id,
                    by_date,
                    {"source": "Bob's Watches Completed Transactions", "collection": key, "description": desc},
                )
                results[file_id] = {
                    "ok": True,
                    "points": len(vals),
                    "added": added,
                    "firstDate": vals[0][0],
                    "lastDate": vals[-1][0],
                    "lastValue": vals[-1][1],
                }
            else:
                results[file_id] = {"ok": False, "error": "empty_series"}
    except Exception as e:
        for file_id, _, _ in targets:
            results[file_id] = {"ok": False, "error": str(e)}
    return results


def _http_session():
    if cf_requests is not None:
        return cf_requests.Session(impersonate="chrome")
    return None


def _range_get(url, start_b, end_b, timeout=30, session=None):
    last_err = None
    for _attempt in range(2):
        try:
            if cf_requests is not None:
                s = session or cf_requests.Session(impersonate="chrome")
                r = s.get(url, headers={"Range": f"bytes={start_b}-{end_b}"}, timeout=timeout)
                if r.status_code not in (200, 206):
                    raise RuntimeError(f"Range HTTP {r.status_code}")
                return r.content
            req = urllib.request.Request(url, headers={**HEADERS, "Range": f"bytes={start_b}-{end_b}"})
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except Exception as e:
            last_err = e
    raise last_err


def update_bazg_swiss_watch_exports():
    """
    Fetch 38-year (1988-01 -> present) official monthly Swiss Watches & Clocks Exports (SITC/CTCI3 = 885)
    from Swiss Federal Office for Customs & Border Security (BAZG) Open Data (`CTCI5_EXP_en_v1.csv`).

    Because the full multi-commodity CSV (~5.2 GB) is strictly sorted by CTCI5 code, binary search locates
    the contiguous CTCI 885 byte slice (~145 MB) in ~2s and downloads only that slice in parallel (~4s).
    A fast HEAD check on `Last-Modified` + `Content-Length` skips re-downloading whenever the file is unchanged.
    """
    try:
        # 1. HEAD check to avoid unnecessary downloads when BAZG hasn't released a new month
        s_search = cf_requests.Session(impersonate="chrome") if cf_requests is not None else None
        if s_search is not None:
            h = s_search.head(BAZG_CTCI5_URL, timeout=15)
            if h.status_code != 200:
                raise RuntimeError(f"BAZG HEAD HTTP {h.status_code}")
            sz = int(h.headers.get("content-length", "0"))
            last_mod = h.headers.get("last-modified", "")
        else:
            req = urllib.request.Request(BAZG_CTCI5_URL, headers=HEADERS, method="HEAD")
            with urllib.request.urlopen(req, timeout=15) as resp:
                sz = int(resp.headers.get("Content-Length", "0"))
                last_mod = resp.headers.get("Last-Modified", "")

        if sz < 100_000_000:
            raise RuntimeError(f"Unexpected BAZG size: {sz}")

        # Skip download if local cache already matches exact remote version and has full 1988+ series
        cached_exp = load_doc("LUX_SWISS_WATCH_EXPORTS")
        cached_yoy = load_doc("LUX_SWISS_WATCH_YOY")
        cached_ttm = load_doc("LUX_SWISS_WATCH_TTM")
        if (
            cached_exp.get("bazg_last_modified") == last_mod
            and cached_exp.get("bazg_content_length") == sz
            and len(cached_exp.get("values", [])) >= 450
            and len(cached_yoy.get("values", [])) >= 438
            and len(cached_ttm.get("values", [])) >= 438
        ):
            yoy_vals = cached_yoy["values"]
            ttm_vals = cached_ttm["values"]
            return {
                "ok": True,
                "cached": True,
                "exportPoints": len(cached_exp["values"]),
                "yoyPoints": len(yoy_vals),
                "ttmPoints": len(ttm_vals),
                "firstDate": yoy_vals[0][0],
                "lastDate": yoy_vals[-1][0],
                "lastYoY": yoy_vals[-1][1],
                "lastTTM_BnCHF": ttm_vals[-1][1],
            }

        # 2. Binary search exact byte range of CTCI3 == '885' (reusing one keep-alive session!)
        def peek_code(pos):
            pos = max(0, min(sz - 1, pos))
            buf = _range_get(BAZG_CTCI5_URL, pos, min(sz - 1, pos + 2048), timeout=15, session=s_search)
            lines = buf.decode("utf-8", errors="ignore").splitlines()
            ln = lines[1] if len(lines) > 1 else (lines[0] if lines else "")
            parts = ln.split(";")
            return parts[6] if len(parts) > 6 else ""

        lo, hi = int(sz * 0.85), sz - 1
        while hi - lo > 131072:
            mid = (lo + hi) // 2
            if peek_code(mid) < "885":
                lo = mid
            else:
                hi = mid
        start_b = max(0, lo - 131072)

        lo, hi = start_b, sz - 1
        while hi - lo > 131072:
            mid = (lo + hi) // 2
            if peek_code(mid) < "886":
                lo = mid
            else:
                hi = mid
        end_b = min(sz - 1, hi + 131072)

        # 3. Download exact contiguous byte range in 6 parallel chunks, then concatenate
        #    bytes BEFORE splitting lines so ZERO chunk-boundary lines can ever be torn!
        n_chunks = 6
        step = (end_b - start_b + 1) // n_chunks

        def fetch_part(idx):
            a = start_b + idx * step
            b = end_b if idx == n_chunks - 1 else (start_b + (idx + 1) * step - 1)
            return idx, _range_get(BAZG_CTCI5_URL, a, b, timeout=45)

        parts = [None] * n_chunks
        with concurrent.futures.ThreadPoolExecutor(max_workers=n_chunks) as ex:
            for idx, data in ex.map(fetch_part, range(n_chunks)):
                parts[idx] = data
        raw = b"".join(parts)

        # Discard partial first & last line of the outer window (both are outside CTCI 885 anyway)
        lines_b = raw.splitlines()
        if len(lines_b) > 2:
            lines_b = lines_b[1:-1]

        monthly_chf = collections.defaultdict(float)
        parsed_rows = 0
        bad_rows = 0
        for line_b in lines_b:
            if b";885;" not in line_b:
                continue
            try:
                line = line_b.decode("utf-8", errors="ignore")
                if '"' in line:
                    p = next(csv.reader([line], delimiter=";"))
                else:
                    p = line.split(";")
                if len(p) >= 20 and p[0] == "E" and p[9] == "885":
                    ym = f"{int(p[1]):04d}-{int(p[4]):02d}-01"
                    monthly_chf[ym] += float(p[19])
                    parsed_rows += 1
            except Exception:
                bad_rows += 1

        if len(monthly_chf) < 400:
            raise RuntimeError(f"Too few BAZG months parsed: {len(monthly_chf)}")

        # Convert raw CHF -> Mil. CHF
        exp_map = {dt: val / 1e6 for dt, val in monthly_chf.items()}
        common_meta = {
            "source": "Swiss Federal Office for Customs & Border Security (BAZG) Open Data CTCI5 (SITC 885 Watches & Clocks)",
            "bazg_last_modified": last_mod,
            "bazg_content_length": sz,
            "parsed_rows": parsed_rows,
            "bad_rows": bad_rows,
        }
        exp_vals = save_series("LUX_SWISS_WATCH_EXPORTS", exp_map, {**common_meta, "unit": "Mil CHF"})

        # YoY % (1989-01 -> present)
        yoy_map = {}
        for dt, cur_val in exp_map.items():
            prev_dt = f"{int(dt[:4]) - 1:04d}{dt[4:]}"
            prev_val = exp_map.get(prev_dt)
            if prev_val and prev_val > 0:
                yoy_map[dt] = (cur_val / prev_val - 1.0) * 100.0
        yoy_vals = save_series("LUX_SWISS_WATCH_YOY", yoy_map, {**common_meta, "unit": "%"})

        # 12-Month Rolling Total (Billion CHF, 1988-12 -> present, eliminates monthly seasonality)
        sorted_dts = sorted(exp_map.keys())
        ttm_map = {}
        for i in range(11, len(sorted_dts)):
            # Verify exact 12 consecutive calendar months
            window_sum = 0.0
            ok_12 = True
            cur_y, cur_m = int(sorted_dts[i][:4]), int(sorted_dts[i][5:7])
            for lag in range(12):
                m_idx = cur_m - lag
                y_idx = cur_y
                while m_idx <= 0:
                    m_idx += 12
                    y_idx -= 1
                k = f"{y_idx:04d}-{m_idx:02d}-01"
                if k not in exp_map:
                    ok_12 = False
                    break
                window_sum += exp_map[k]
            if ok_12:
                ttm_map[sorted_dts[i]] = window_sum / 1000.0  # Mil CHF -> Bn CHF
        ttm_vals = save_series("LUX_SWISS_WATCH_TTM", ttm_map, {**common_meta, "unit": "CHF B"})

        return {
            "ok": True,
            "cached": False,
            "sliceMB": round((end_b - start_b + 1) / 1e6, 2),
            "parsedRows": parsed_rows,
            "badRows": bad_rows,
            "exportPoints": len(exp_vals),
            "yoyPoints": len(yoy_vals),
            "ttmPoints": len(ttm_vals),
            "firstDate": yoy_vals[0][0],
            "lastDate": yoy_vals[-1][0],
            "lastYoY": yoy_vals[-1][1],
            "lastTTM_BnCHF": ttm_vals[-1][1],
        }
    except Exception as e:
        return {"ok": False, "error": str(e)}


def main():
    cp_res = update_chronopulse()
    bobs_res = update_bobs_watches()
    bazg_res = update_bazg_swiss_watch_exports()
    any_ok = (
        any(v.get("ok") for v in cp_res.values())
        or any(v.get("ok") for v in bobs_res.values())
        or bazg_res.get("ok")
    )
    out = {
        "ok": any_ok,
        "chronopulse": cp_res,
        "bobs_watches": bobs_res,
        "bazg_swiss_watches": bazg_res,
    }
    print(json.dumps(out))


if __name__ == "__main__":
    main()
