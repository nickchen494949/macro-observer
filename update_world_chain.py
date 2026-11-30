#!/usr/bin/env python3
"""
update_world_chain.py
=====================
Daily auto-updater for the Global Supply-Chain Macro Matrix (18 Economies × Stocks / 10Y Bonds / FX)
displayed on `/world` (`world.html`).

All external fetches use Investing.com (via `curl_cffi`) and Markets Insider (for Saudi 10Y USD Sovereign Bond)
so ZERO additional requests are placed on Yahoo Finance (preserving Yahoo IP safety).

Series saved to `data/valuation/WLD_*.json` (strictly incremental after initial 2005-present backfill):
- 14 Global Equity Indices (US/EU/JP/CN already cached locally via Yahoo)
- 17 Sovereign 10Y Bond Yields (US DGS10 already cached locally via FRED)
- 15 FX Pairs (US DXY & JP USD/JPY already cached locally via Yahoo)
"""

import calendar
import concurrent.futures
import json
import os
import threading
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone

try:
    from curl_cffi import requests as cf_requests
except ImportError:
    cf_requests = None

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VAL_DIR = os.path.join(BASE_DIR, "data", "valuation")

# Verified Investing.com instrument IDs (all tested live HTTP 200 on 2026-11-30)
INVESTING_SERIES = [
    # ── Global Equities (14; US ^GSPC, EU ^STOXX, JP ^N225, CN 000001.SS already local) ──
    ("WLD_EQ_AU", "171",   "https://www.investing.com/indices/aus-200-historical-data",             "Australia ASX 200"),
    ("WLD_EQ_BR", "17920", "https://www.investing.com/indices/bovespa-historical-data",             "Brazil Bovespa (IBOV)"),
    ("WLD_EQ_CL", "14767", "https://www.investing.com/indices/ipsa-historical-data",                "Chile S&P IPSA"),
    ("WLD_EQ_CA", "24441", "https://www.investing.com/indices/s-p-tsx-composite-historical-data",   "Canada S&P/TSX"),
    ("WLD_EQ_ID", "29049", "https://www.investing.com/indices/idx-composite-historical-data",       "Indonesia IDX Composite"),
    ("WLD_EQ_SA", "11319", "https://www.investing.com/indices/tasi-historical-data",                "Saudi Arabia Tadawul TASI"),
    ("WLD_EQ_TW", "38017", "https://www.investing.com/indices/taiwan-weighted-historical-data",     "Taiwan TAIEX"),
    ("WLD_EQ_KR", "37426", "https://www.investing.com/indices/kospi-historical-data",               "South Korea KOSPI"),
    ("WLD_EQ_DE", "172",   "https://www.investing.com/indices/germany-30-historical-data",          "Germany DAX 40"),
    ("WLD_EQ_MX", "27254", "https://www.investing.com/indices/ipc-historical-data",                 "Mexico S&P/BMV IPC"),
    ("WLD_EQ_VN", "41063", "https://www.investing.com/indices/vn-historical-data",                  "Vietnam VN-Index"),
    ("WLD_EQ_IN", "17940", "https://www.investing.com/indices/s-p-cnx-nifty-historical-data",       "India Nifty 50"),
    ("WLD_EQ_UK", "27",    "https://www.investing.com/indices/uk-100-historical-data",              "UK FTSE 100"),
    ("WLD_EQ_CH", "176",   "https://www.investing.com/indices/switzerland-20-historical-data",      "Switzerland SMI"),

    # ── Sovereign 10Y Bond Yields (16; US DGS10 already local; SA via Markets Insider USD 2035 Sovereign) ──
    ("WLD_BOND_AU", "23878", "https://www.investing.com/rates-bonds/australia-10-year-bond-yield-historical-data",   "Australia 10Y Bond Yield (%)"),
    ("WLD_BOND_BR", "24029", "https://www.investing.com/rates-bonds/brazil-10-year-bond-yield-historical-data",      "Brazil 10Y Bond Yield (%)"),
    ("WLD_BOND_CL", "29214", "https://www.investing.com/rates-bonds/chile-10-year-bond-yield-historical-data",       "Chile 10Y Bond Yield (%)"),
    ("WLD_BOND_CA", "25275", "https://www.investing.com/rates-bonds/canada-10-year-bond-yield-historical-data",      "Canada 10Y Bond Yield (%)"),
    ("WLD_BOND_ID", "29256", "https://www.investing.com/rates-bonds/indonesia-10-year-bond-yield-historical-data",   "Indonesia 10Y Bond Yield (%)"),
    ("WLD_BOND_TW", "29351", "https://www.investing.com/rates-bonds/taiwan-10-year-bond-yield-historical-data",      "Taiwan 10Y Bond Yield (%)"),
    ("WLD_BOND_KR", "29292", "https://www.investing.com/rates-bonds/south-korea-10-year-bond-yield-historical-data", "South Korea 10Y Bond Yield (%)"),
    ("WLD_BOND_JP", "23901", "https://www.investing.com/rates-bonds/japan-10-year-bond-yield-historical-data",       "Japan 10Y JGB Yield (%)"),
    ("WLD_BOND_DE", "23693", "https://www.investing.com/rates-bonds/germany-10-year-bond-yield-historical-data",     "Germany 10Y Bund Yield (%)"),
    ("WLD_BOND_CN", "29227", "https://www.investing.com/rates-bonds/china-10-year-bond-yield-historical-data",       "China 10Y Bond Yield (%)"),
    ("WLD_BOND_MX", "26729", "https://www.investing.com/rates-bonds/mexico-10-year-historical-data",                 "Mexico 10Y Bond Yield (%)"),
    ("WLD_BOND_VN", "29379", "https://www.investing.com/rates-bonds/vietnam-10-year-bond-yield-historical-data",     "Vietnam 10Y Bond Yield (%)"),
    ("WLD_BOND_IN", "24014", "https://www.investing.com/rates-bonds/india-10-year-bond-yield-historical-data",       "India 10Y Bond Yield (%)"),
    ("WLD_BOND_FR", "23778", "https://www.investing.com/rates-bonds/france-10-year-bond-yield-historical-data",      "France 10Y OAT Yield (%)"),
    ("WLD_BOND_UK", "23673", "https://www.investing.com/rates-bonds/uk-10-year-bond-yield-historical-data",          "UK 10Y Gilt Yield (%)"),
    ("WLD_BOND_CH", "23722", "https://www.investing.com/rates-bonds/switzerland-10-year-bond-yield-historical-data", "Switzerland 10Y Bond Yield (%)"),

    # ── FX Pairs (15; US DXY & JP USD/JPY already local) ──
    ("WLD_FX_AUDUSD", "5",    "https://www.investing.com/currencies/aud-usd-historical-data", "AUD/USD"),
    ("WLD_FX_USDBRL", "2103", "https://www.investing.com/currencies/usd-brl-historical-data", "USD/BRL"),
    ("WLD_FX_USDCLP", "2110", "https://www.investing.com/currencies/usd-clp-historical-data", "USD/CLP"),
    ("WLD_FX_USDCAD", "7",    "https://www.investing.com/currencies/usd-cad-historical-data", "USD/CAD"),
    ("WLD_FX_USDIDR", "2138", "https://www.investing.com/currencies/usd-idr-historical-data", "USD/IDR"),
    ("WLD_FX_USDSAR", "157",  "https://www.investing.com/currencies/usd-sar-historical-data", "USD/SAR"),
    ("WLD_FX_USDTWD", "2206", "https://www.investing.com/currencies/usd-twd-historical-data", "USD/TWD"),
    ("WLD_FX_USDKRW", "650",  "https://www.investing.com/currencies/usd-krw-historical-data", "USD/KRW"),
    ("WLD_FX_EURUSD", "1",    "https://www.investing.com/currencies/eur-usd-historical-data", "EUR/USD"),
    ("WLD_FX_USDCNY", "2111", "https://www.investing.com/currencies/usd-cny-historical-data", "USD/CNY"),
    ("WLD_FX_USDMXN", "39",   "https://www.investing.com/currencies/usd-mxn-historical-data", "USD/MXN"),
    ("WLD_FX_USDVND", "2214", "https://www.investing.com/currencies/usd-vnd-historical-data", "USD/VND"),
    ("WLD_FX_USDINR", "160",  "https://www.investing.com/currencies/usd-inr-historical-data", "USD/INR"),
    ("WLD_FX_GBPUSD", "2",    "https://www.investing.com/currencies/gbp-usd-historical-data", "GBP/USD"),
    ("WLD_FX_USDCHF", "4",    "https://www.investing.com/currencies/usd-chf-historical-data", "USD/CHF"),
]

# Saudi Arabia 10Y USD Sovereign Bond (Markets Insider daily clean price -> exact semi-annual YTM %)
SAUDI_BOND_CFG = {
    "id": "WLD_BOND_SA",
    "desc": "Saudi Arabia 5.625% 2035 USD Sovereign Bond YTM (%)",
    "tk": "1,141272727,203,333",
    "slug": "saudi-arabien-_koenigreichdl-med-term_nts_202535_144a-Bond-2035-us80413tbl61",
    "coupon": 5.625,
    "maturity": "2035-01-13",
}

_TL = threading.local()


def _session():
    if cf_requests is None:
        return None
    s = getattr(_TL, "session", None)
    if s is None:
        s = cf_requests.Session(impersonate="chrome")
        _TL.session = s
    return s


def load_series(file_id):
    p = os.path.join(VAL_DIR, f"{file_id}.json")
    if not os.path.exists(p):
        return {}
    try:
        with open(p, "r", encoding="utf-8") as f:
            d = json.load(f)
        return {str(dt): float(v) for dt, v in d.get("values", []) if v is not None}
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


def _parse_inv_date(s_dt):
    return datetime.strptime(s_dt, "%b %d, %Y").strftime("%Y-%m-%d")


def _parse_num(x):
    return float(str(x).replace(",", ""))


def update_one_investing(spec):
    file_id, pid, ref_url, desc = spec
    by_date = load_series(file_id)
    today = datetime.now(timezone.utc).date()
    end_str = (today + timedelta(days=2)).strftime("%Y-%m-%d")

    # Incremental lookback 14 days if already populated; else full 2005 -> present in 5-year chunks
    if len(by_date) >= 150:
        last_dt = datetime.strptime(max(by_date.keys()), "%Y-%m-%d").date()
        windows = [((last_dt - timedelta(days=14)).strftime("%Y-%m-%d"), end_str)]
    else:
        windows = []
        for yr in range(2005, today.year + 1, 5):
            a = f"{yr}-01-01"
            b = min(end_str, f"{yr + 4}-12-31")
            windows.append((a, b))

    s = _session()
    if s is None:
        return file_id, {"ok": False, "error": "curl_cffi_not_installed"}

    added = 0
    errors = []
    hdrs = {"domain-id": "www", "Origin": "https://www.investing.com", "Referer": ref_url}
    for a, b in windows:
        url = (
            f"https://api.investing.com/api/financialdata/historical/{pid}"
            f"?start-date={a}&end-date={b}&time-frame=Daily&add-missing-rows=false"
        )
        ok_win = False
        for attempt in range(2):
            try:
                r = s.get(url, headers=hdrs, timeout=20)
                if r.status_code == 200:
                    rows = r.json().get("data", [])
                    for row in rows:
                        rd = row.get("rowDate")
                        lc = row.get("last_close")
                        if not rd or lc in (None, ""):
                            continue
                        dt_s = _parse_inv_date(rd)
                        val = _parse_num(lc)
                        # Guard: equities & FX must be > 0; sovereign bond yields can be slightly negative (e.g. CH/DE/JP 2016-2021)
                        if not file_id.startswith("WLD_BOND_") and val <= 0:
                            continue
                        if dt_s not in by_date:
                            added += 1
                        by_date[dt_s] = val
                    ok_win = True
                    break
                elif r.status_code == 429:
                    time.sleep(1.5 * (attempt + 1))
                else:
                    errors.append(f"{a}..{b}:HTTP{r.status_code}")
                    break
            except Exception as e:
                if attempt == 1:
                    errors.append(f"{a}..{b}:{e}")
                else:
                    time.sleep(0.8)
        if not ok_win and len(windows) > 1:
            continue

    if by_date:
        vals = save_series(
            file_id,
            by_date,
            {"source": f"Investing.com (pair_id={pid})", "description": desc},
        )
        return file_id, {
            "ok": True,
            "points": len(vals),
            "added": added,
            "firstDate": vals[0][0],
            "lastDate": vals[-1][0],
            "lastValue": vals[-1][1],
            "warnings": errors[:2] if errors else None,
        }
    return file_id, {"ok": False, "error": "; ".join(errors) or "empty"}


def _bond_ytm_semiannual(clean_price, coupon_pct, settle_dt, mat_dt, freq=2):
    if clean_price is None or clean_price <= 10.0 or clean_price > 250.0:
        return None
    if (mat_dt - settle_dt).days < 60:
        return None
    c_dates = []
    y, m, d = mat_dt.year, mat_dt.month, mat_dt.day
    while True:
        last_d = calendar.monthrange(y, m)[1]
        cd = date(y, m, min(d, last_d))
        if cd <= settle_dt:
            prev_cd = cd
            break
        c_dates.append(cd)
        m -= 6
        if m <= 0:
            m += 12
            y -= 1
    c_dates.reverse()
    if not c_dates:
        return None
    period_days = max(1, (c_dates[0] - prev_cd).days)
    accrued_frac = (settle_dt - prev_cd).days / period_days
    c_half = coupon_pct / freq
    dirty = clean_price + c_half * accrued_frac
    w = 1.0 - accrued_frac

    def pv(ytm_dec):
        r = ytm_dec / freq
        if r <= -0.99:
            return 1e9
        tot = 0.0
        n = len(c_dates)
        for idx in range(n):
            cf = c_half + (100.0 if idx == n - 1 else 0.0)
            tot += cf / ((1.0 + r) ** (w + idx))
        return tot

    lo, hi = -0.05, 1.00
    for _ in range(55):
        mid = 0.5 * (lo + hi)
        if pv(mid) > dirty:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi) * 100.0


def update_saudi_bond():
    cfg = SAUDI_BOND_CFG
    file_id = cfg["id"]
    by_date = load_series(file_id)
    today = datetime.now(timezone.utc).date()
    to_str = (today + timedelta(days=2)).strftime("%Y%m%d")
    if len(by_date) >= 50:
        from_str = (datetime.strptime(max(by_date.keys()), "%Y-%m-%d").date() - timedelta(days=14)).strftime("%Y%m%d")
    else:
        from_str = "20240101"

    url = (
        f"https://markets.businessinsider.com/Ajax/Chart_GetChartData"
        f"?instrumentType=Bond&tkData={cfg['tk']}&from={from_str}&to={to_str}"
    )
    mat_dt = datetime.strptime(cfg["maturity"], "%Y-%m-%d").date()
    try:
        s = _session()
        if s is not None:
            r = s.get(url, headers={"Referer": f"https://markets.businessinsider.com/bonds/{cfg['slug']}"}, timeout=20)
            arr = r.json() if r.status_code == 200 else []
        else:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            arr = json.loads(urllib.request.urlopen(req, timeout=20).read().decode("utf-8"))
        added = 0
        for item in arr:
            dt_raw, cl = item.get("Date"), item.get("Close")
            if not dt_raw or cl is None:
                continue
            dt_s = str(dt_raw)[:10]
            settle = datetime.strptime(dt_s, "%Y-%m-%d").date()
            if settle > today:
                continue
            ytm = _bond_ytm_semiannual(float(cl), cfg["coupon"], settle, mat_dt)
            if ytm is not None and 0.5 <= ytm <= 30.0:
                if dt_s not in by_date:
                    added += 1
                by_date[dt_s] = ytm
        if by_date:
            vals = save_series(
                file_id,
                by_date,
                {"source": "Markets Insider (Saudi Arabia 5.625% 2035 USD Sovereign Bond YTM)", "description": cfg["desc"]},
            )
            return {
                "ok": True,
                "points": len(vals),
                "added": added,
                "firstDate": vals[0][0],
                "lastDate": vals[-1][0],
                "lastValue": vals[-1][1],
            }
        return {"ok": False, "error": "empty_series"}
    except Exception as e:
        return {"ok": False, "error": str(e), "cachedPoints": len(by_date)}


def main():
    results = {}
    # 6 polite parallel workers so Investing.com stays super fast without rate limiting
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        for fid, res in ex.map(update_one_investing, INVESTING_SERIES):
            results[fid] = res
    results["WLD_BOND_SA"] = update_saudi_bond()
    ok_cnt = sum(1 for v in results.values() if v.get("ok"))
    out = {"ok": ok_cnt >= 40, "okCount": ok_cnt, "total": len(results), "series": results}
    print(json.dumps(out))


if __name__ == "__main__":
    main()
