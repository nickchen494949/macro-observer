#!/usr/bin/env python3
"""
update_world_chain.py
=====================
Daily auto-updater for `/world` (`world.html`) Global Production-Chain Macro Matrix:

1. 18 Economies Cross-Asset Series (Investing.com + Markets Insider, ZERO extra Yahoo load):
   - 14 Global Equity Indices (US/EU/JP/CN already cached locally via Yahoo)
   - 17 Sovereign 10Y Bond Yields (US DGS10 already cached locally via FRED)
   - 15 FX Pairs (US DXY & JP USD/JPY already cached locally via Yahoo)

2. Credit Stress & Bond Volatility + Short-End 2Y Yields (Carry & Yield Curve):
   - WLD_MOVE: ICE BofA MOVE Index (US Treasury Volatility)
   - WLD_EM_OAS / WLD_EM_HY_OAS: FRED ICE BofA EM Corporate Plus OAS & EM HY OAS
   - 7 Major 2Y Sovereign Bond Yields: JP, DE, CN, UK, KR, AU, BR (US DGS2 already local)

3. Physical Supply-Chain Hard Data (Trade, Container Freight & Manufacturing PMIs):
   - WLD_REAL_WCI: Drewry World Container Index ($/40ft FEU, weekly, auto-discovered from drewry.co.uk)
   - WLD_REAL_KR_EXP: South Korea Exports YoY% (1970-present)
   - WLD_REAL_TW_ORD: Taiwan Export Orders YoY% (1985-present)
   - WLD_REAL_JP_MACH: Japan Core Machinery Orders YoY% (1988-present)
   - WLD_REAL_CN_EXP: China Exports YoY% (1982-present)
   - WLD_REAL_CN_PMI: China NBS Official Manufacturing PMI (2005-present)
   - WLD_REAL_KR_PMI: South Korea Manufacturing PMI (2012-present)
   - WLD_REAL_US_PMI: US ISM Manufacturing PMI (1970-present)
   - WLD_REAL_US_NO:  US ISM Manufacturing New Orders (1970-present)
   - WLD_REAL_EU_PMI: Eurozone Manufacturing PMI

Strictly incremental after initial backfill (~5-7s daily).
"""

import calendar
import concurrent.futures
import csv
import io
import json
import os
import re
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
FRED_DIR = os.path.join(BASE_DIR, "data", "fred")
ENV_PATH = os.path.join(BASE_DIR, ".env")

# Verified Investing.com daily market series
INVESTING_SERIES = [
    # ── Global Equities (14) ──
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

    # ── Sovereign 10Y Bond Yields (16) ──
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

    # ── Sovereign 2Y Short-End Bond Yields (7; US DGS2 local) + MOVE Bond Volatility ──
    ("WLD_BOND2Y_JP", "23893", "https://www.investing.com/rates-bonds/japan-2-year-bond-yield-historical-data",       "Japan 2Y JGB Yield (%)"),
    ("WLD_BOND2Y_DE", "23685", "https://www.investing.com/rates-bonds/germany-2-year-bond-yield-historical-data",     "Germany 2Y Schatz Yield (%)"),
    ("WLD_BOND2Y_CN", "29232", "https://www.investing.com/rates-bonds/china-2-year-bond-yield-historical-data",       "China 2Y Bond Yield (%)"),
    ("WLD_BOND2Y_UK", "23665", "https://www.investing.com/rates-bonds/uk-2-year-bond-yield-historical-data",          "UK 2Y Gilt Yield (%)"),
    ("WLD_BOND2Y_KR", "29295", "https://www.investing.com/rates-bonds/south-korea-2-year-bond-yield-historical-data", "South Korea 2Y Bond Yield (%)"),
    ("WLD_BOND2Y_AU", "23870", "https://www.investing.com/rates-bonds/australia-2-year-bond-yield-historical-data",   "Australia 2Y Bond Yield (%)"),
    ("WLD_BOND2Y_BR", "24025", "https://www.investing.com/rates-bonds/brazil-2-year-bond-yield-historical-data",      "Brazil 2Y Bond Yield (%)"),
    ("WLD_MOVE",    "1164091", "https://www.investing.com/indices/ice-bofaml-move-historical-data",                   "ICE BofA MOVE Bond Volatility Index"),
    ("BDI",          "940793", "https://www.investing.com/indices/baltic-dry-historical-data",                       "Baltic Dry Index (BDI)"),

    # ── FX Pairs (15) ──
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

# Verified Investing.com Economic Event JSON Charts (Physical Supply-Chain + 18-Country PMI / CPI YoY / Unemployment)
INVESTING_ECON_EVENTS = [
    # Physical Trade & Orders
    ("WLD_REAL_KR_EXP",     "1316", "South Korea Exports YoY (%)",             "%"),
    ("WLD_REAL_TW_ORD",     "1317", "Taiwan Export Orders YoY (%)",            "%"),
    ("WLD_REAL_JP_MACH",    "1003", "Japan Core Machinery Orders YoY (%)",     "%"),
    ("WLD_REAL_CN_EXP",     "595",  "China Exports YoY (%)",                   "%"),
    ("WLD_REAL_US_NO",      "1483", "US ISM Manufacturing New Orders",         "pt"),
    # 18-Country Manufacturing PMIs (17/18; Chile has no official S&P Global Mfg PMI)
    ("WLD_MACRO_AU_PMI",    "1838", "Australia S&P Global Manufacturing PMI",  "pt"),
    ("WLD_MACRO_BR_PMI",    "1476", "Brazil S&P Global Manufacturing PMI",     "pt"),
    ("WLD_MACRO_CA_PMI",    "1029", "Canada S&P Global Manufacturing PMI",     "pt"),
    ("WLD_MACRO_ID_PMI",    "1096", "Indonesia S&P Global Manufacturing PMI",  "pt"),
    ("WLD_MACRO_SA_PMI",    "1636", "Saudi Arabia Riyad Bank Non-Oil PMI",     "pt"),
    ("WLD_MACRO_TW_PMI",    "1121", "Taiwan S&P Global Manufacturing PMI",     "pt"),
    ("WLD_REAL_KR_PMI",     "785",  "South Korea S&P Global Manufacturing PMI","pt"),
    ("WLD_MACRO_JP_PMI",    "202",  "Japan S&P Global Manufacturing PMI",      "pt"),
    ("WLD_MACRO_DE_PMI",    "136",  "Germany HCOB Manufacturing PMI",          "pt"),
    ("WLD_REAL_CN_PMI",     "594",  "China Official NBS Manufacturing PMI",    "pt"),
    ("WLD_MACRO_MX_PMI",    "1303", "Mexico S&P Global Manufacturing PMI",     "pt"),
    ("WLD_MACRO_VN_PMI",    "1855", "Vietnam S&P Global Manufacturing PMI",    "pt"),
    ("WLD_MACRO_IN_PMI",    "754",  "India HSBC Manufacturing PMI",            "pt"),
    ("WLD_REAL_US_PMI",     "173",  "US ISM Manufacturing PMI",                "pt"),
    ("WLD_REAL_EU_PMI",     "201",  "Eurozone HCOB Manufacturing PMI",         "pt"),
    ("WLD_MACRO_UK_PMI",    "204",  "UK S&P Global Manufacturing PMI",         "pt"),
    ("WLD_MACRO_CH_PMI",    "278",  "Switzerland procure.ch Manufacturing PMI","pt"),
    # 18-Country Headline CPI Inflation YoY (%) (US uses local FRED CPIAUCSL YoY; CL uses TE)
    ("WLD_MACRO_AU_CPI",    "2215", "Australia ABS Monthly CPI YoY (%)",       "%"),
    ("WLD_MACRO_BR_CPI",    "410",  "Brazil IBGE IPCA CPI YoY (%)",            "%"),
    ("WLD_MACRO_CA_CPI",    "741",  "Canada StatCan CPI YoY (%)",              "%"),
    ("WLD_MACRO_ID_CPI",    "778",  "Indonesia BPS CPI YoY (%)",               "%"),
    ("WLD_MACRO_SA_CPI",    "1631", "Saudi Arabia GASTAT CPI YoY (%)",         "%"),
    ("WLD_MACRO_TW_CPI",    "538",  "Taiwan DGBAS CPI YoY (%)",                "%"),
    ("WLD_MACRO_KR_CPI",    "467",  "South Korea KOSTAT CPI YoY (%)",          "%"),
    ("WLD_MACRO_JP_CPI",    "992",  "Japan National CPI YoY (%)",              "%"),
    ("WLD_MACRO_DE_CPI",    "737",  "Germany Destatis CPI YoY (%)",            "%"),
    ("WLD_MACRO_CN_CPI",    "459",  "China NBS CPI YoY (%)",                   "%"),
    ("WLD_MACRO_MX_CPI",    "417",  "Mexico INEGI CPI YoY (%)",                "%"),
    ("WLD_MACRO_VN_CPI",    "1851", "Vietnam GSO CPI YoY (%)",                 "%"),
    ("WLD_MACRO_IN_CPI",    "973",  "India MOSPI CPI YoY (%)",                 "%"),
    ("WLD_MACRO_EU_CPI",    "68",   "Eurozone Eurostat CPI YoY (%)",           "%"),
    ("WLD_MACRO_UK_CPI",    "67",   "UK ONS CPI YoY (%)",                      "%"),
    ("WLD_MACRO_CH_CPI",    "956",  "Switzerland FSO CPI YoY (%)",             "%"),
    # 18-Country Unemployment Rate (%) (US uses local FRED UNRATE; ID/SA/VN/IN use TE)
    ("WLD_MACRO_AU_UNEMP",  "302",  "Australia ABS Unemployment Rate (%)",     "%"),
    ("WLD_MACRO_BR_UNEMP",  "411",  "Brazil IBGE PNAD Unemployment Rate (%)",  "%"),
    ("WLD_MACRO_CL_UNEMP",  "488",  "Chile INE Unemployment Rate (%)",         "%"),
    ("WLD_MACRO_CA_UNEMP",  "301",  "Canada StatCan Unemployment Rate (%)",    "%"),
    ("WLD_MACRO_TW_UNEMP",  "799",  "Taiwan DGBAS Unemployment Rate (%)",      "%"),
    ("WLD_MACRO_KR_UNEMP",  "469",  "South Korea KOSTAT Unemployment Rate (%)","%"),
    ("WLD_MACRO_JP_UNEMP",  "298",  "Japan MIC Unemployment Rate (%)",         "%"),
    ("WLD_MACRO_DE_UNEMP",  "142",  "Germany BA Unemployment Rate (%)",        "%"),
    ("WLD_MACRO_CN_UNEMP",  "1793", "China NBS Urban Unemployment Rate (%)",   "%"),
    ("WLD_MACRO_MX_UNEMP",  "418",  "Mexico INEGI Unemployment Rate (%)",      "%"),
    ("WLD_MACRO_EU_UNEMP",  "299",  "Eurozone Eurostat Unemployment Rate (%)", "%"),
    ("WLD_MACRO_UK_UNEMP",  "297",  "UK ONS Unemployment Rate (%)",            "%"),
    ("WLD_MACRO_CH_UNEMP",  "959",  "Switzerland SECO Unemployment Rate (%)",  "%"),
]

# 5 Monthly/Quarterly/Semi-Annual Macro Series Not Carried on Investing CDN (fetched from TradingEconomics Highcharts only when stale > 25d)
TE_MACRO_SERIES = [
    ("WLD_MACRO_CL_CPI",   "https://tradingeconomics.com/chile/inflation-cpi",           "Chile INE CPI YoY (%)",                        "%", 25),
    ("WLD_MACRO_ID_UNEMP", "https://tradingeconomics.com/indonesia/unemployment-rate",   "Indonesia BPS Unemployment Rate (%, Semi-Annual)", "%", 60),
    ("WLD_MACRO_SA_UNEMP", "https://tradingeconomics.com/saudi-arabia/unemployment-rate","Saudi Arabia GASTAT Unemployment Rate (%, Quarterly)","%", 45),
    ("WLD_MACRO_VN_UNEMP", "https://tradingeconomics.com/vietnam/unemployment-rate",     "Vietnam GSO Unemployment Rate (%, Quarterly)", "%", 45),
    ("WLD_MACRO_IN_UNEMP", "https://tradingeconomics.com/india/unemployment-rate",       "India MOSPI PLFS Unemployment Rate (%)",       "%", 25),
]

# FRED EM Credit Spread Series (converted to bp * 100 on save so units match CDS/spread panels!)
FRED_EM_SERIES = [
    ("WLD_EM_OAS",    "BAMLEMCBPIOAS",     "ICE BofA Emerging Markets Corporate Plus OAS (bp)"),
    ("WLD_EM_HY_OAS", "BAMLEMHBHYCRPIOAS", "ICE BofA High Yield EM Corporate Plus OAS (bp)"),
]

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


def _get_fred_key():
    k = os.environ.get("FRED_API_KEY", "").strip()
    if k:
        return k
    if os.path.exists(ENV_PATH):
        try:
            for ln in open(ENV_PATH, "r", encoding="utf-8"):
                if ln.startswith("FRED_API_KEY="):
                    return ln.split("=", 1)[1].strip().strip('"').strip("'")
        except Exception:
            pass
    return ""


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
    is_bond = file_id.startswith("WLD_BOND")
    for a, b in windows:
        url = (
            f"https://api.investing.com/api/financialdata/historical/{pid}"
            f"?start-date={a}&end-date={b}&time-frame=Daily&add-missing-rows=false"
        )
        for attempt in range(2):
            try:
                r = s.get(url, headers=hdrs, timeout=20)
                if r.status_code == 200:
                    for row in r.json().get("data", []):
                        rd, lc = row.get("rowDate"), row.get("last_close")
                        if not rd or lc in (None, ""):
                            continue
                        dt_s = _parse_inv_date(rd)
                        val = _parse_num(lc)
                        if not is_bond and val <= 0:
                            continue
                        if dt_s not in by_date:
                            added += 1
                        by_date[dt_s] = val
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

    if by_date:
        vals = save_series(file_id, by_date, {"source": f"Investing.com (pair_id={pid})", "description": desc})
        return file_id, {
            "ok": True,
            "points": len(vals),
            "added": added,
            "firstDate": vals[0][0],
            "lastDate": vals[-1][0],
            "lastValue": vals[-1][1],
        }
    return file_id, {"ok": False, "error": "; ".join(errors) or "empty"}


def update_one_econ_event(spec):
    file_id, eid, desc, unit = spec
    by_date = load_series(file_id)
    s = _session()
    if s is None:
        return file_id, {"ok": False, "error": "curl_cffi_not_installed"}
    try:
        url = f"https://sbcharts.investing.com/events_charts/us/{eid}.json"
        r = s.get(url, headers={"Referer": "https://www.investing.com/"}, timeout=15)
        if r.status_code != 200:
            raise RuntimeError(f"HTTP {r.status_code}")
        arr = r.json().get("attr", [])
        added = 0
        for row in arr:
            ts = row.get("timestamp")
            act = row.get("actual")
            if ts is None or act is None:
                continue
            dt_s = datetime.fromtimestamp(float(ts) / 1000.0, tz=timezone.utc).strftime("%Y-%m-%d")
            val = float(act)
            if dt_s not in by_date:
                added += 1
            by_date[dt_s] = val
        if by_date:
            vals = save_series(
                file_id,
                by_date,
                {"source": f"Investing.com Economic Calendar (event_id={eid})", "description": desc, "unit": unit},
            )
            return file_id, {
                "ok": True, "points": len(vals), "added": added,
                "firstDate": vals[0][0], "lastDate": vals[-1][0], "lastValue": vals[-1][1],
            }
        return file_id, {"ok": False, "error": "empty_series"}
    except Exception as e:
        return file_id, {"ok": False, "error": str(e), "cachedPoints": len(by_date)}


def update_drewry_wci():
    """Fetch weekly Drewry World Container Index ($/40ft FEU) directly from Drewry's official page & Canva chart."""
    file_id = "WLD_REAL_WCI"
    by_date = load_series(file_id)
    s = _session()
    if s is None:
        return {"ok": False, "error": "curl_cffi_not_installed"}
    try:
        pg = s.get(
            "https://www.drewry.co.uk/supply-chain-advisors/supply-chain-expertise/world-container-index-assessed-by-drewry",
            timeout=20,
        )
        if pg.status_code != 200:
            raise RuntimeError(f"Drewry HTTP {pg.status_code}")
        # Dynamically discover Canva embed URLs so design rotations never break weekly updates
        canva_urls = list(dict.fromkeys(re.findall(r'https://www\.canva\.com/design/[^"\'<>\s]+view\?embed', pg.text)))
        added = 0
        for cu in canva_urls:
            rc = s.get(cu, timeout=20)
            if rc.status_code != 200 or "Composite Index" not in rc.text:
                continue
            arrs = re.findall(r'"A":\[([^\]]{120,})\]', rc.text)
            date_arr, val_arr = None, None
            for a in arrs:
                if re.search(r'"\d{2}-[A-Z][a-z]{2}-\d{2}"', a):
                    date_arr = json.loads("[" + a + "]")
                elif date_arr is not None and re.search(r'"\d+\.\d{2,3}"', a):
                    val_arr = json.loads("[" + a + "]")
                    break
            if date_arr and val_arr:
                for ds, vs in zip(date_arr, val_arr):
                    if not ds or not vs:
                        continue
                    try:
                        dt_s = datetime.strptime(ds.strip(), "%d-%b-%y").strftime("%Y-%m-%d")
                        # Drewry Composite chart stores thousands ($4.032 -> $4,032/FEU)
                        raw_v = float(str(vs).replace(",", "").replace("$", ""))
                        usd_feu = raw_v * 1000.0 if raw_v < 50.0 else raw_v
                        if 500.0 <= usd_feu <= 25000.0:
                            if dt_s not in by_date:
                                added += 1
                            by_date[dt_s] = round(usd_feu, 1)
                    except Exception:
                        continue
                break
        if by_date:
            vals = save_series(
                file_id,
                by_date,
                {"source": "Drewry World Container Index (Official Weekly Composite)", "unit": "$/FEU"},
            )
            return {
                "ok": True, "points": len(vals), "added": added,
                "firstDate": vals[0][0], "lastDate": vals[-1][0], "lastValue": vals[-1][1],
            }
        return {"ok": False, "error": "no_wci_points_parsed"}
    except Exception as e:
        return {"ok": False, "error": str(e), "cachedPoints": len(by_date)}


def update_fred_em_oas():
    """Fetch daily Emerging Markets Corporate Plus OAS & EM HY OAS from FRED API (stored in bp)."""
    api_key = _get_fred_key()
    out = {}
    if not api_key:
        for fid, _, _ in FRED_EM_SERIES:
            out[fid] = {"ok": False, "error": "missing_FRED_API_KEY"}
        return out

    s = _session()
    for fid, sid, desc in FRED_EM_SERIES:
        by_date = load_series(fid)
        start = "1999-01-01"
        if len(by_date) >= 200:
            last_dt = datetime.strptime(max(by_date.keys()), "%Y-%m-%d").date()
            start = (last_dt - timedelta(days=30)).strftime("%Y-%m-%d")
        url = (
            f"https://api.stlouisfed.org/fred/series/observations"
            f"?series_id={sid}&api_key={api_key}&file_type=json&observation_start={start}"
        )
        try:
            r = s.get(url, timeout=20) if s is not None else None
            data = r.json() if (r is not None and r.status_code == 200) else json.loads(urllib.request.urlopen(url, timeout=20).read())
            added = 0
            for obs in data.get("observations", []):
                dt_s, v_s = obs.get("date"), obs.get("value")
                if not dt_s or v_s in (None, "", "."):
                    continue
                bp_val = float(v_s) * 100.0  # FRED reports % (e.g. 2.02) -> store in bp (202.0)
                if dt_s not in by_date:
                    added += 1
                by_date[dt_s] = bp_val
            if by_date:
                vals = save_series(fid, by_date, {"source": f"FRED {sid}", "description": desc, "unit": "bp"})
                out[fid] = {
                    "ok": True, "points": len(vals), "added": added,
                    "firstDate": vals[0][0], "lastDate": vals[-1][0], "lastValue": vals[-1][1],
                }
            else:
                out[fid] = {"ok": False, "error": "empty"}
        except Exception as e:
            out[fid] = {"ok": False, "error": str(e), "cachedPoints": len(by_date)}
    return out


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
                "ok": True, "points": len(vals), "added": added,
                "firstDate": vals[0][0], "lastDate": vals[-1][0], "lastValue": vals[-1][1],
            }
        return {"ok": False, "error": "empty_series"}
    except Exception as e:
        return {"ok": False, "error": str(e), "cachedPoints": len(by_date)}


def update_us_treasury_official():
    """Zero-lag official US Treasury Daily Par Yield Curve (home.treasury.gov) — fills FRED H.15 1-2d publication lag."""
    col_map = {
        "3 Mo": "DGS3MO",
        "1 Yr": "DGS1",
        "2 Yr": "DGS2",
        "3 Yr": "DGS3",
        "5 Yr": "DGS5",
        "7 Yr": "DGS7",
        "10 Yr": "DGS10",
        "20 Yr": "DGS20",
        "30 Yr": "DGS30",
    }
    yr = datetime.now(timezone.utc).year
    url = (
        f"https://home.treasury.gov/resource-center/data-chart-center/interest-rates/"
        f"daily-treasury-rates.csv/{yr}/all?type=daily_treasury_yield_curve"
        f"&field_tdr_date_value={yr}&page&_format=csv"
    )
    out = {}
    try:
        s = _session()
        if s is not None:
            r = s.get(url, timeout=20)
            if r.status_code != 200 or not r.text:
                return {"_error": f"HTTP {r.status_code}"}
            text = r.text
        else:
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            text = urllib.request.urlopen(req, timeout=20).read().decode("utf-8")

        parsed_by_id = {fid: {} for fid in col_map.values()}
        reader = csv.DictReader(io.StringIO(text))
        for row in reader:
            raw_dt = (row.get("Date") or "").strip()
            if not raw_dt:
                continue
            try:
                dt_s = datetime.strptime(raw_dt, "%m/%d/%Y").strftime("%Y-%m-%d")
            except Exception:
                continue
            for col, fid in col_map.items():
                v_s = (row.get(col) or "").strip()
                if not v_s:
                    continue
                try:
                    parsed_by_id[fid][dt_s] = float(v_s)
                except Exception:
                    continue

        for fid, new_map in parsed_by_id.items():
            fp = os.path.join(FRED_DIR, f"{fid}.json")
            if not os.path.exists(fp) or not new_map:
                continue
            with open(fp, "r", encoding="utf-8") as f:
                doc = json.load(f)
            vals = doc.get("values", [])
            by_date = {str(d): float(v) for d, v in vals if v is not None}
            last_stored = max(by_date.keys()) if by_date else ""
            added = 0
            for d, v in new_map.items():
                if d > last_stored:
                    by_date[d] = v
                    added += 1
            if added > 0:
                sorted_vals = [[d, round(by_date[d], 4)] for d in sorted(by_date.keys())]
                doc["values"] = sorted_vals
                doc["updated"] = datetime.now(timezone.utc).isoformat()
                with open(fp, "w", encoding="utf-8") as f:
                    json.dump(doc, f)
                out[fid] = {"ok": True, "added": added, "lastDate": sorted_vals[-1][0], "lastValue": sorted_vals[-1][1]}
            else:
                out[fid] = {"ok": True, "added": 0, "lastDate": last_stored, "lastValue": by_date.get(last_stored)}
    except Exception as e:
        out["_error"] = str(e)
    return out


def update_te_macro_series():
    """Fetch 5 official EM macro series (CL CPI, ID/SA/VN/IN Unemp) from TradingEconomics Highcharts only when missing or stale."""
    out = {}
    need = []
    today = datetime.now(timezone.utc).date()
    for fid, url, desc, unit, refresh_days in TE_MACRO_SERIES:
        by_date = load_series(fid)
        if len(by_date) >= 8:
            last_dt = datetime.strptime(max(by_date.keys()), "%Y-%m-%d").date()
            # Check file mtime too so quarterly/semi-annual series don't re-open Chrome daily once checked within 7d
            fp = os.path.join(VAL_DIR, f"{fid}.json")
            mtime_age = (time.time() - os.path.getmtime(fp)) / 86400.0 if os.path.exists(fp) else 999
            if (today - last_dt).days <= refresh_days or mtime_age < 7.0:
                vals = sorted(by_date.items())
                out[fid] = {
                    "ok": True, "points": len(vals), "added": 0,
                    "firstDate": vals[0][0], "lastDate": vals[-1][0], "lastValue": vals[-1][1],
                }
                continue
        need.append((fid, url, desc, unit, by_date))

    if not need:
        return out

    try:
        from playwright.sync_api import sync_playwright
    except Exception as e:
        for fid, _, _, _, by_date in need:
            out[fid] = {"ok": bool(by_date), "error": f"playwright_unavailable:{e}", "points": len(by_date)}
        return out

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(channel="chrome", headless=True)
            ctx = browser.new_context(user_agent="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
            page = ctx.new_page()
            for fid, url, desc, unit, by_date in need:
                try:
                    page.goto(url, wait_until="domcontentloaded", timeout=22000)
                    page.wait_for_timeout(3000)
                    # Try clicking '10Y' or 'MAX' chart span button for full multi-year history!
                    for lbl in ["10Y", "MAX", "5Y"]:
                        btn = page.locator(f"a:has-text('{lbl}'), button:has-text('{lbl}')").first
                        if btn.count() and btn.is_visible():
                            try:
                                btn.click(timeout=1500)
                                page.wait_for_timeout(2200)
                                break
                            except Exception:
                                pass
                    pts = page.evaluate("""() => {
                        if (!window.Highcharts || !window.Highcharts.charts) return [];
                        const ch = window.Highcharts.charts.find(c => c && c.series && c.series.length && c.series[0].data && c.series[0].data.length);
                        if (!ch) return [];
                        const raw = ch.series[0].options.data || ch.series[0].data.map(p => ({x:p.x, y:p.y}));
                        return raw.map(pt => {
                            if (Array.isArray(pt)) return [pt[0], pt[1]];
                            return [pt.date || pt.x, pt.y];
                        });
                    }""")
                    added = 0
                    for x, y in pts:
                        if x is None or y is None:
                            continue
                        try:
                            if isinstance(x, str) and len(x) >= 10 and x[4] == "-":
                                dt_s = x[:10]
                            else:
                                dt_s = datetime.fromtimestamp(float(x) / 1000.0, tz=timezone.utc).strftime("%Y-%m-%d")
                            val = float(y)
                            if dt_s not in by_date:
                                added += 1
                            by_date[dt_s] = val
                        except Exception:
                            continue
                    if by_date:
                        vals = save_series(fid, by_date, {"source": f"TradingEconomics ({url})", "description": desc, "unit": unit})
                        out[fid] = {
                            "ok": True, "points": len(vals), "added": added,
                            "firstDate": vals[0][0], "lastDate": vals[-1][0], "lastValue": vals[-1][1],
                        }
                    else:
                        out[fid] = {"ok": False, "error": "no_te_points"}
                except Exception as e:
                    out[fid] = {"ok": bool(by_date), "error": str(e), "points": len(by_date)}
            browser.close()
    except Exception as e:
        for fid, _, _, _, by_date in need:
            if fid not in out:
                out[fid] = {"ok": bool(by_date), "error": str(e), "points": len(by_date)}
    return out


def main():
    results = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        for fid, res in ex.map(update_one_investing, INVESTING_SERIES):
            results[fid] = res
        for fid, res in ex.map(update_one_econ_event, INVESTING_ECON_EVENTS):
            results[fid] = res
    results["WLD_BOND_SA"] = update_saudi_bond()
    results["WLD_REAL_WCI"] = update_drewry_wci()
    results.update(update_fred_em_oas())
    results.update(update_te_macro_series())
    treasury_res = update_us_treasury_official()

    ok_cnt = sum(1 for v in results.values() if v.get("ok"))
    out = {"ok": ok_cnt >= 90, "okCount": ok_cnt, "total": len(results), "series": results, "treasury": treasury_res}
    print(json.dumps(out))


if __name__ == "__main__":
    main()
