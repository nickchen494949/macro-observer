#!/usr/bin/env python3
"""
update_ai_credit.py
===================
Daily auto-updater for AI Company Corporate Bonds (YTM & Credit Spreads) and 5-Year CDS:

1. AI Corporate Bond Yields & Credit Spreads (Markets Insider daily prices -> exact US semi-annual YTM %
   and Credit Spread in bp over matched-maturity local FRED US Treasury curve DGS2..DGS20):
   - CoreWeave (9.00% 2031), SoftBank (5.25% 2031), Oracle (2.875% 2031), Broadcom (5.00% 2030),
     Intel (4.15% 2032), Dell (6.20% 2030), Meta (4.95% 2033), AMD (3.924% 2032),
     NVIDIA (2.00% 2031), Amazon (2.10% 2031), Alphabet (1.10% 2030), Microsoft (3.45% 2036).
   - Composite: AIC_SPR_AI_AVG (equal-weight avg credit spread across 7 core IG AI titans).

2. AI Single-Name 5Y CDS & CDX Benchmarks (DTCC SEC SBSDR & CFTC SDR Official Public EOD Tape,
   `kgc0418-tdw-data-0.s3.amazonaws.com/{sec,cftc}/eod/...`, daily 2024-09-02 -> present):
   - Single-name 5Y CDS (bp): CoreWeave, SoftBank, Oracle, Broadcom, AMD, NVIDIA, Meta,
     Amazon, Alphabet, Dell, Microsoft (+ Intel if traded).
   - Market Benchmarks (bp): CDX.NA.IG 5Y, CDX.NA.HY 5Y, plus AI Titans 5Y CDS Avg.
   - Strictly real executed trades only (direct `Spread-Leg 1` priority, plus exact ISDA
     upfront-to-par-spread conversion on uncapped `UFRO` trades cross-anchored against each
     company's contemporaneous Bond Credit Spread & direct CDS prints so sign is never ambiguous).

Strictly incremental: after initial historical backfill, daily runs only fetch recent bond prices
and new DTCC EOD business days (~3-5 seconds total).
"""

import calendar
import collections
import concurrent.futures
import csv
import io
import json
import math
import os
import statistics
import threading
import zipfile
from datetime import date, datetime, timedelta, timezone

try:
    from curl_cffi import requests as cf_requests
except ImportError:
    cf_requests = None

import urllib.request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
VAL_DIR = os.path.join(BASE_DIR, "data", "valuation")
FRED_DIR = os.path.join(BASE_DIR, "data", "fred")

DTCC_BASE = "https://kgc0418-tdw-data-0.s3.amazonaws.com"
DTCC_START_DATE = date(2024, 9, 2)  # Earliest hot downloadable S3 EOD date

# Verified liquid USD Senior Unsecured Benchmark Bonds (Markets Insider TKData)
AI_BONDS = [
    {
        "key": "COREWEAVE", "name": "CoreWeave 9.00% 2031",
        "isin": "USU2069EAB66", "tk": "1,147278771,13,333",
        "slug": "coreweave_incdl-notes_202525-31_regs-Bond-2031-usu2069eab66",
        "coupon": 9.000, "maturity": "2031-02-01", "tier": "hy",
    },
    {
        "key": "SOFTBANK", "name": "SoftBank 5.25% 2031",
        "isin": "XS2361253607", "tk": "1,112433282,13,333",
        "slug": "softbank_group_corpdl-notes_202121-31-Bond-2031-xs2361253607",
        "coupon": 5.250, "maturity": "2031-07-06", "tier": "hy",
    },
    {
        "key": "ORACLE", "name": "Oracle 2.875% 2031",
        "isin": "US68389XCE31", "tk": "1,110707354,1330,333",
        "slug": "oracle_corpdl-notes_202121-31-Bond-2031-us68389xce31",
        "coupon": 2.875, "maturity": "2031-03-25", "tier": "ig_core",
    },
    {
        "key": "BROADCOM", "name": "Broadcom 5.00% 2030",
        "isin": "US11135FBD24", "tk": "1,56073569,1330,333",
        "hist_tk": "1,56073569,13,333",
        "slug": "broadcom_incdl-notes_202020-30-Bond-2030-us11135fbd24",
        "coupon": 5.000, "maturity": "2030-04-15", "tier": "ig_core",
    },
    {
        "key": "INTEL", "name": "Intel 4.15% 2032",
        "isin": "US458140CA64", "tk": "1,120848121,1330,333",
        "slug": "intel_corpdl-notes_202222-32-Bond-2032-us458140ca64",
        "coupon": 4.150, "maturity": "2032-08-05", "tier": "ig_semi",
    },
    {
        "key": "DELL", "name": "Dell 6.20% 2030",
        "isin": "US24703TAH95", "tk": "1,112290570,13,333",
        "slug": "dell_intern_llc-Bond-2030-us24703tah95",
        "coupon": 6.200, "maturity": "2030-07-15", "tier": "ig_semi",
    },
    {
        "key": "META", "name": "Meta 4.95% 2033",
        "isin": "US30303M8N52", "tk": "1,126756629,1330,333",
        "slug": "meta_platforms_incdl-notes_202323-33-Bond-2033-us30303m8n52",
        "coupon": 4.950, "maturity": "2033-05-15", "tier": "ig_core",
    },
    {
        "key": "AMD", "name": "AMD 3.924% 2032",
        "isin": "US007903BF39", "tk": "1,119574434,1330,333",
        "slug": "advanced_micro_devices_incdl-notes_202222-32-Bond-2032-us007903bf39",
        "coupon": 3.924, "maturity": "2032-06-01", "tier": "ig_semi",
    },
    {
        "key": "NVIDIA", "name": "NVIDIA 2.00% 2031",
        "isin": "US67066GAN43", "tk": "1,112127058,1330,333",
        "slug": "nvidia_corpdl-notes_202121-31-Bond-2031-us67066gan43",
        "coupon": 2.000, "maturity": "2031-06-15", "tier": "ig_core",
    },
    {
        "key": "AMAZON", "name": "Amazon 2.10% 2031",
        "isin": "US023135BZ81", "tk": "1,111564814,1330,333",
        "slug": "amazoncom_incdl-notes_202121-31-Bond-2031-us023135bz81",
        "coupon": 2.100, "maturity": "2031-05-12", "tier": "ig_core",
    },
    {
        "key": "ALPHABET", "name": "Alphabet 1.10% 2030",
        "isin": "US02079KAD90", "tk": "1,56389112,1330,333",
        "slug": "alphabet_incdl-notes_202020-30-Bond-2030-us02079kad90",
        "coupon": 1.100, "maturity": "2030-08-15", "tier": "ig_core",
    },
    {
        "key": "MICROSOFT", "name": "Microsoft 3.45% 2036",
        "isin": "US594918BS26", "tk": "1,33507337,1330,333",
        "slug": "microsoft_corpdl-notes_201616-36-Bond-2036-us594918bs26",
        "coupon": 3.450, "maturity": "2036-08-08", "tier": "ig_core",
    },
]

# Single-name CDS matching rules (legal names / REDID prefixes / ISIN prefixes)
CDS_ENTITIES = {
    "COREWEAVE": {"kws": ["coreweave"], "ids": ["239fav", "us21873s", "usu2069e"], "ccys": {"USD"}},
    "SOFTBANK":  {"kws": ["softbank group", "softbank corp"], "ids": ["jqcefx"], "ccys": {"USD", "JPY"}},
    "ORACLE":    {"kws": ["oracle corp"], "ids": ["6ec42l", "us68389x"], "ccys": {"USD"}},
    "BROADCOM":  {"kws": ["broadcom inc", "broadcom corp"], "ids": ["1c248k", "us11135f"], "ccys": {"USD"}},
    "AMD":       {"kws": ["advanced micro devices"], "ids": ["007g93", "us007903"], "ccys": {"USD"}},
    "NVIDIA":    {"kws": ["nvidia corp"], "ids": ["6d76cm", "us67066g"], "ccys": {"USD"}},
    "META":      {"kws": ["meta platforms"], "ids": ["uzeaag", "us30303m"], "ccys": {"USD"}},
    "AMAZON":    {"kws": ["amazon.com", "amazon com"], "ids": ["0c5448", "us023135"], "ccys": {"USD"}},
    "ALPHABET":  {"kws": ["alphabet inc"], "ids": ["0c27gt", "us02079k"], "ccys": {"USD"}},
    "DELL":      {"kws": ["dell inc", "dell international", "dell computer", "dell technologies"], "ids": ["26b72t", "us247025", "us24703t"], "ccys": {"USD"}},
    "MICROSOFT": {"kws": ["microsoft corp"], "ids": ["5edda9", "us594918"], "ccys": {"USD"}},
    "INTEL":     {"kws": ["intel corp", "intel;"], "ids": ["4b699a", "us458140"], "ccys": {"USD"}},
}

AI_CORE_IG_KEYS = ["ORACLE", "BROADCOM", "NVIDIA", "META", "AMAZON", "ALPHABET", "MICROSOFT"]

# Verified Investing.com (LSEG/Refinitiv *5YUSAX) historical 5Y USD CDS backfill (pre-DTCC 2015..2024+)
# Overlap-validated against official DTCC SEC SBSDR tape (never overwrites DTCC executed trade prints):
#   MICROSOFT (1253308): 109d overlap, med(DTCC-Inv)=-0.15bp, P50|diff|=1.28bp (also heals 2024-12..2025-10 AAA sparse DTCC gap)
#   AMD       (1253243): 176d overlap, med(DTCC-Inv)=-1.45bp, P50|diff|=4.54bp
#   INTEL     (1253316): 135d 2025-26 overlap, med(DTCC-Inv)=-0.01..-0.34bp, P50|diff|=1.84bp
INVESTING_CDS_BACKFILL = {
    "MICROSOFT": {"pairId": 1253308, "ticker": "MSFT5YUSAX", "fill_until": "2025-10-05"},
    "AMD":       {"pairId": 1253243, "ticker": "AMD5YUSAX",  "fill_until": "2024-09-12"},
    "INTEL":     {"pairId": 1253316, "ticker": "INTC5YUSAX", "fill_until": "2024-09-17"},
}

# Confirmed late-2024/Jan-2025 unsigned UFRO sign-flip glitches on INTEL (Spread-Leg 1 == "" trades
# whose sign mirrored ~61..88bp -> ~131..154bp before 2015-2024 CDS history existed as anchor)
INTEL_UFRO_MIRROR_DATES = {
    "2024-09-18", "2024-09-25", "2024-11-05",
    "2024-12-20", "2024-12-24", "2024-12-26",
    "2025-01-03", "2025-01-17",
}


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


# ============================================================
# 1. US TREASURY YIELD CURVE LOADER (LOCAL FRED JSON)
# ============================================================
def load_treasury_curves():
    """Load local FRED daily Treasury yields (DGS2, DGS3, DGS5, DGS7, DGS10, DGS20) for exact maturity interpolation."""
    tenors = [(2.0, "DGS2"), (3.0, "DGS3"), (5.0, "DGS5"), (7.0, "DGS7"), (10.0, "DGS10"), (20.0, "DGS20")]
    curves = {}
    for yr, sid in tenors:
        p = os.path.join(FRED_DIR, f"{sid}.json")
        if not os.path.exists(p):
            continue
        try:
            with open(p, "r", encoding="utf-8") as f:
                vals = json.load(f).get("values", [])
            curves[yr] = sorted([(str(d), float(v)) for d, v in vals if v is not None])
        except Exception:
            pass
    return curves


def _lookup_le(sorted_pairs, target_date):
    """Binary search latest value on or before target_date."""
    if not sorted_pairs:
        return None
    lo, hi = 0, len(sorted_pairs) - 1
    ans = None
    while lo <= hi:
        mid = (lo + hi) // 2
        if sorted_pairs[mid][0] <= target_date:
            ans = sorted_pairs[mid][1]
            lo = mid + 1
        else:
            hi = mid - 1
    return ans


def interp_treasury(curves, dt_str, rem_years):
    pts = []
    for yr, arr in sorted(curves.items()):
        v = _lookup_le(arr, dt_str)
        if v is not None:
            pts.append((yr, v))
    if not pts:
        return None
    if rem_years <= pts[0][0]:
        return pts[0][1]
    if rem_years >= pts[-1][0]:
        return pts[-1][1]
    for i in range(1, len(pts)):
        t0, y0 = pts[i - 1]
        t1, y1 = pts[i]
        if t0 <= rem_years <= t1:
            frac = (rem_years - t0) / (t1 - t0)
            return y0 + frac * (y1 - y0)
    return pts[-1][1]


# ============================================================
# 2. EXACT BOND YTM SOLVER & MARKETS INSIDER UPDATER
# ============================================================
def bond_ytm_semiannual(clean_price, coupon_pct, settle_dt, mat_dt, freq=2):
    """Exact US bond-equivalent semi-annual Yield to Maturity (%) from clean price (% of par)."""
    if clean_price is None or clean_price <= 5.0 or clean_price > 250.0:
        return None
    rem_days = (mat_dt - settle_dt).days
    if rem_days < 60:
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

    next_cd = c_dates[0]
    period_days = max(1, (next_cd - prev_cd).days)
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

    lo, hi = -0.05, 1.50
    for _ in range(55):
        mid = 0.5 * (lo + hi)
        if pv(mid) > dirty:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi) * 100.0


def update_ai_bonds(curves):
    """Fetch/update daily USD corporate bond prices -> YTM (%) & Credit Spread (bp) for 12 AI companies."""
    today = datetime.now(timezone.utc).date()
    to_str = (today + timedelta(days=2)).strftime("%Y%m%d")
    results = {}
    spread_maps = {}

    session = cf_requests.Session(impersonate="chrome") if cf_requests is not None else None

    for cfg in AI_BONDS:
        key = cfg["key"]
        ytm_id = f"AIC_BOND_{key}"
        spr_id = f"AIC_SPR_{key}"
        ytm_map = load_series(ytm_id)
        spr_map = load_series(spr_id)

        # Incremental lookback if we already have >= 100 pts; otherwise full history since 2016
        if len(ytm_map) >= 100:
            last_dt = max(ytm_map.keys())
            from_dt = datetime.strptime(last_dt, "%Y-%m-%d").date() - timedelta(days=14)
            from_str = from_dt.strftime("%Y%m%d")
        else:
            from_str = "20160101"

        mat_dt = datetime.strptime(cfg["maturity"], "%Y-%m-%d").date()
        url = (
            f"https://markets.businessinsider.com/Ajax/Chart_GetChartData"
            f"?instrumentType=Bond&tkData={cfg['tk']}&from={from_str}&to={to_str}"
        )
        ref = f"https://markets.businessinsider.com/bonds/{cfg['slug']}"

        try:
            if session is not None:
                r = session.get(url, headers={"Referer": ref}, timeout=20)
                if r.status_code != 200:
                    raise RuntimeError(f"HTTP {r.status_code}")
                arr = r.json()
            else:
                req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Referer": ref})
                arr = json.loads(urllib.request.urlopen(req, timeout=20).read().decode("utf-8"))

            added = 0
            def _ingest_bond_rows(rows, only_before=None):
                nonlocal added
                for item in rows:
                    dt_raw = item.get("Date")
                    cl = item.get("Close")
                    if not dt_raw or cl is None:
                        continue
                    dt_s = str(dt_raw)[:10]
                    if only_before is not None and (dt_s >= only_before or dt_s in ytm_map):
                        continue
                    try:
                        settle = datetime.strptime(dt_s, "%Y-%m-%d").date()
                        px = float(cl)
                    except Exception:
                        continue
                    if settle > today:
                        continue
                    ytm = bond_ytm_semiannual(px, cfg["coupon"], settle, mat_dt)
                    if ytm is None or ytm < 0.0 or ytm > 80.0:
                        continue
                    if dt_s not in ytm_map:
                        added += 1
                    ytm_map[dt_s] = ytm

                    rem_yr = (mat_dt - settle).days / 365.25
                    ust = interp_treasury(curves, dt_s, rem_yr)
                    if ust is not None:
                        # Credit spread in bp
                        spr_bp = (ytm - ust) * 100.0
                        # Sanity floor: corporate bond yields occasionally trade slightly tight vs interpolated CMT
                        if -50.0 <= spr_bp <= 8000.0:
                            spr_map[dt_s] = spr_bp

            _ingest_bond_rows(arr)

            # Optional secondary Markets Insider exchange backfill strictly prior to primary exchange start
            hist_tk = cfg.get("hist_tk")
            if hist_tk and (not ytm_map or min(ytm_map.keys()) > "2021-01-01"):
                primary_first = min(ytm_map.keys()) if ytm_map else "9999-12-31"
                hist_url = (
                    f"https://markets.businessinsider.com/Ajax/Chart_GetChartData"
                    f"?instrumentType=Bond&tkData={hist_tk}&from=20160101&to={to_str}"
                )
                try:
                    if session is not None:
                        rh = session.get(hist_url, headers={"Referer": ref}, timeout=20)
                        h_arr = rh.json() if rh.status_code == 200 else []
                    else:
                        req_h = urllib.request.Request(hist_url, headers={"User-Agent": "Mozilla/5.0", "Referer": ref})
                        h_arr = json.loads(urllib.request.urlopen(req_h, timeout=20).read().decode("utf-8"))
                    _ingest_bond_rows(h_arr, only_before=primary_first)
                except Exception:
                    pass

            if ytm_map:
                src_desc = (
                    "Markets Insider (ex=1330 primary + ex=13 pre-2024 backfill -> US semi-annual YTM)"
                    if hist_tk
                    else "Markets Insider (daily clean price -> US semi-annual YTM)"
                )
                meta = {
                    "source": src_desc,
                    "bondName": cfg["name"],
                    "isin": cfg["isin"],
                    "coupon": cfg["coupon"],
                    "maturity": cfg["maturity"],
                    "tkData": cfg["tk"],
                }
                if hist_tk:
                    meta["histTkData"] = hist_tk
                y_vals = save_series(ytm_id, ytm_map, {**meta, "unit": "%"})
                s_vals = save_series(spr_id, spr_map, {**meta, "unit": "bp", "benchmark": "FRED Interpolated US Treasury"})
                spread_maps[key] = spr_map
                results[key] = {
                    "ok": True,
                    "points": len(y_vals),
                    "added": added,
                    "firstDate": y_vals[0][0],
                    "lastDate": y_vals[-1][0],
                    "lastYTM": y_vals[-1][1],
                    "lastSpreadBp": s_vals[-1][1] if s_vals else None,
                }
            else:
                results[key] = {"ok": False, "error": "empty_series"}
        except Exception as e:
            spread_maps[key] = spr_map
            results[key] = {"ok": False, "error": str(e), "cachedPoints": len(ytm_map)}

    # Build AI Core IG Bond Credit Spread Average (equal-weight across active core IG AI titans)
    all_dates = sorted({d for k in AI_CORE_IG_KEYS for d in spread_maps.get(k, {}).keys()})
    avg_spr = {}
    last_known = {}
    for d in all_dates:
        for k in AI_CORE_IG_KEYS:
            if d in spread_maps.get(k, {}):
                last_known[k] = (d, spread_maps[k][d])
        # Use values updated within last 7 calendar days so exchange holidays don't distort average
        cur_dt = datetime.strptime(d, "%Y-%m-%d").date()
        vals = [
            v for (ld, v) in last_known.values()
            if (cur_dt - datetime.strptime(ld, "%Y-%m-%d").date()).days <= 7
        ]
        if len(vals) >= 4:
            avg_spr[d] = sum(vals) / len(vals)
    if avg_spr:
        av = save_series(
            "AIC_SPR_AI_AVG",
            avg_spr,
            {
                "source": "Equal-weight avg credit spread over US Treasury (Oracle, Broadcom, NVIDIA, Meta, Amazon, Alphabet, Microsoft)",
                "unit": "bp",
            },
        )
        results["AI_AVG_SPREAD"] = {
            "ok": True, "points": len(av), "firstDate": av[0][0], "lastDate": av[-1][0], "lastSpreadBp": av[-1][1]
        }

    return results, spread_maps


# ============================================================
# 3. EXACT ISDA 5Y CDS CONVERTER & DTCC SEC/CFTC DAILY TAPE
# ============================================================
def last_imm_date(d: date) -> date:
    """Most recent ISDA quarterly IMM coupon date (Mar 20, Jun 20, Sep 20, Dec 20) <= d."""
    imm_months = [3, 6, 9, 12]
    cands = []
    for y in (d.year - 1, d.year):
        for m in imm_months:
            cd = date(y, m, 20)
            if cd <= d:
                cands.append(cd)
    return max(cands)


def isda_upfront_pct(spread_bp, coupon_bp, tenor_yr, r_rf=0.042, rec=0.40):
    """Standard ISDA clean upfront (% of notional) for a par CDS spread."""
    lam = (spread_bp / 10000.0) / (1.0 - rec)
    n_q = max(1, int(round(tenor_yr * 4.0)))
    dt = tenor_yr / n_q
    rpv01 = 0.0
    for i in range(1, n_q + 1):
        t = i * dt
        rpv01 += dt * math.exp(-(r_rf + lam) * t) * (1.0 + 0.5 * lam * dt)
    return ((spread_bp - coupon_bp) / 10000.0) * rpv01 * 100.0


def isda_par_spread_bp(clean_ufro_pct, coupon_bp, tenor_yr, r_rf=0.042, rec=0.40):
    """Invert ISDA clean upfront (% of notional) -> Par 5Y CDS spread (bp)."""
    # Check lower bound feasibility (spread = 1 bp)
    min_uf = isda_upfront_pct(1.0, coupon_bp, tenor_yr, r_rf, rec)
    if clean_ufro_pct <= min_uf:
        return None
    lo, hi = 1.0, 20000.0
    for _ in range(50):
        mid = 0.5 * (lo + hi)
        if isda_upfront_pct(mid, coupon_bp, tenor_yr, r_rf, rec) < clean_ufro_pct:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


def match_cds_entity(row):
    nm = ((row.get("Underlying Asset Name") or "") + " " + (row.get("UPI Underlier Name") or "")).lower()
    uid = (row.get("Underlier ID-Leg 1") or "").lower()
    ccy = (row.get("Notional currency-Leg 1") or "USD").upper()
    for key, cfg in CDS_ENTITIES.items():
        if ccy not in cfg["ccys"]:
            continue
        if any(kw in nm for kw in cfg["kws"]) or any(uid.startswith(pfx) for pfx in cfg["ids"]):
            # Guard against false positive "SINTELECOM" matching "intel"
            if key == "INTEL" and "sintel" in nm:
                continue
            return key
    return None


_THREAD_LOCAL = threading.local()


def _thread_session():
    if cf_requests is None:
        return None
    s = getattr(_THREAD_LOCAL, "session", None)
    if s is None:
        s = cf_requests.Session(impersonate="chrome")
        _THREAD_LOCAL.session = s
    return s


def parse_dtcc_day(dt_obj, curves):
    """Download & parse one day's DTCC SEC (single-name) & CFTC (CDX index) EOD credit ZIPs."""
    dt_iso = dt_obj.strftime("%Y-%m-%d")
    dt_us = dt_obj.strftime("%Y_%m_%d")
    r_rf = (interp_treasury(curves, dt_iso, 5.0) or 4.2) / 100.0
    imm = last_imm_date(dt_obj)
    accrued_days = max(0, (dt_obj - imm).days)

    s = _thread_session()

    def get_zip(url):
        try:
            if s is not None:
                r = s.get(url, timeout=18)
                if r.status_code != 200 or len(r.content) < 200:
                    return None
                return r.content
            req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=18) as resp:
                return resp.read()
        except Exception:
            return None

    # --- A. SEC Single-Name Corporate CDS ---
    sec_direct = collections.defaultdict(list)   # key -> [spread_bp, ...]
    sec_ufro = collections.defaultdict(list)     # key -> [(ufro_pct, cpn_bp, tenor_yr), ...]
    sec_raw = get_zip(f"{DTCC_BASE}/sec/eod/SEC_CUMULATIVE_CREDITS_{dt_us}.zip")
    sec_ok = sec_raw is not None
    if sec_raw:
        try:
            zf = zipfile.ZipFile(io.BytesIO(sec_raw))
            with zf.open(zf.namelist()[0]) as f:
                for row in csv.DictReader(io.TextIOWrapper(f, encoding="utf-8", errors="ignore")):
                    if row.get("Action type") != "NEWT" or row.get("Event type") != "TRAD":
                        continue
                    if (row.get("Package indicator") or "").upper() == "TRUE":
                        continue
                    fisn = row.get("UPI FISN") or ""
                    if fisn and "CDS Corp SN Sr" not in fisn:
                        continue
                    ent = match_cds_entity(row)
                    if not ent:
                        continue
                    exp_s = (row.get("Expiration Date") or "")[:10]
                    if len(exp_s) != 10 or exp_s[5:] not in ("03-20", "06-20", "09-20", "12-20"):
                        continue
                    try:
                        exp_dt = datetime.strptime(exp_s, "%Y-%m-%d").date()
                    except Exception:
                        continue
                    tenor_yr = (exp_dt - dt_obj).days / 365.25
                    if not (4.1 <= tenor_yr <= 5.65):
                        continue

                    # Priority 1: Direct Spread-Leg 1
                    spr_s = (row.get("Spread-Leg 1") or "").strip()
                    if spr_s:
                        try:
                            sv = float(spr_s.replace(",", ""))
                            # Standard decimal spread (e.g. 0.0148 -> 148 bp); guard against tiny fee noise (<5 bp)
                            if 0.0005 <= sv <= 0.45:
                                sec_direct[ent].append(sv * 10000.0)
                                continue
                            # Occasionally quoted directly in bp (e.g. SoftBank '435')
                            if 10.0 <= sv <= 5000.0 and (row.get("Spread notation-Leg 1") or "") in ("3", "4", ""):
                                sec_direct[ent].append(sv)
                                continue
                        except Exception:
                            pass

                    # Priority 2: Uncapped UFRO -> ISDA par spread candidate
                    notl_s = (row.get("Notional amount-Leg 1") or "").strip()
                    ufro_s = (row.get("Other payment amount") or "").strip()
                    cpn_s = (row.get("Fixed rate-Leg 1") or "").strip()
                    ptype = (row.get("Other payment type") or "").strip().upper()
                    if (
                        notl_s and not notl_s.endswith("+")
                        and ufro_s and ptype == "UFRO"
                        and cpn_s
                    ):
                        try:
                            notl = float(notl_s.replace(",", ""))
                            ufro = abs(float(ufro_s.replace(",", "")))
                            cpn = float(cpn_s.replace(",", ""))
                            cpn_bp = cpn * 10000.0 if cpn < 1.0 else cpn
                            if notl >= 100_000 and cpn_bp in (100.0, 500.0):
                                ufro_pct = (ufro / notl) * 100.0
                                if 0.01 <= ufro_pct <= 75.0:
                                    sec_ufro[ent].append((ufro_pct, cpn_bp, tenor_yr, r_rf, accrued_days))
                        except Exception:
                            pass
        except Exception:
            pass

    # --- B. CFTC Index CDS (CDX.NA.IG & CDX.NA.HY 5Y) ---
    cdx_ig = []
    cdx_hy = []
    cftc_raw = get_zip(f"{DTCC_BASE}/cftc/eod/CFTC_CUMULATIVE_CREDITS_{dt_us}.zip")
    if cftc_raw:
        try:
            zf = zipfile.ZipFile(io.BytesIO(cftc_raw))
            with zf.open(zf.namelist()[0]) as f:
                for row in csv.DictReader(io.TextIOWrapper(f, encoding="utf-8", errors="ignore")):
                    if row.get("Action type") != "NEWT" or row.get("Event type") != "TRAD":
                        continue
                    if (row.get("Package indicator") or "").upper() == "TRUE":
                        continue
                    nm = (
                        (row.get("Underlying Asset Name") or "") + " "
                        + (row.get("UPI Underlier Name") or "") + " "
                        + (row.get("Product name") or "")
                    ).upper()
                    if "CDX.NA.IG" not in nm and "CDX.NA.HY" not in nm:
                        continue
                    exp_s = (row.get("Expiration Date") or "")[:10]
                    if len(exp_s) != 10:
                        continue
                    try:
                        exp_dt = datetime.strptime(exp_s, "%Y-%m-%d").date()
                    except Exception:
                        continue
                    tenor_yr = (exp_dt - dt_obj).days / 365.25
                    if not (4.2 <= tenor_yr <= 5.65):
                        continue

                    spr_s = (row.get("Spread-Leg 1") or "").strip()
                    if not spr_s:
                        continue
                    try:
                        sv = float(spr_s.replace(",", ""))
                    except Exception:
                        continue

                    if "CDX.NA.IG" in nm:
                        # Quoted in decimal spread (e.g. 0.00642 -> 64.2 bp)
                        if 0.0020 <= sv <= 0.0300:
                            cdx_ig.append(sv * 10000.0)
                    elif "CDX.NA.HY" in nm:
                        # CDX.NA.HY is quoted in clean price (e.g. 104.72 or 0.010472 = price/10000!)
                        px = None
                        if 60.0 <= sv <= 120.0:
                            px = sv
                        elif 0.0060 <= sv <= 0.0120:
                            px = sv * 10000.0
                        if px is not None:
                            clean_uf = 100.0 - px  # positive when price < 100 (spread > 500), negative when price > 100 (spread < 500)
                            s_hy = isda_par_spread_bp(clean_uf, 500.0, tenor_yr, r_rf, 0.40)
                            if s_hy is not None and 100.0 <= s_hy <= 2000.0:
                                cdx_hy.append(s_hy)
        except Exception:
            pass

    return {
        "date": dt_iso,
        "sec_ok": sec_ok,
        "sec_direct": dict(sec_direct),
        "sec_ufro": dict(sec_ufro),
        "cdx_ig": statistics.median(cdx_ig) if len(cdx_ig) >= 3 else None,
        "cdx_hy": statistics.median(cdx_hy) if len(cdx_hy) >= 3 else None,
    }


def resolve_ufro_to_spread(ufro_tuple, anchor_bp):
    """Convert an unsigned DTCC UFRO trade to exact ISDA par spread (bp) using independent anchor."""
    ufro_pct, cpn_bp, tenor_yr, r_rf, accrued_days = ufro_tuple
    accrued_pct = (cpn_bp / 10000.0) * (accrued_days / 360.0) * 100.0

    # Candidate A: Spread > Coupon (protection buyer pays dirty = clean - accrued => clean = dirty + accrued)
    clean_pos = ufro_pct + accrued_pct
    s_pos = isda_par_spread_bp(clean_pos, cpn_bp, tenor_yr, r_rf, 0.40)

    # Candidate B: Spread < Coupon (protection seller pays dirty = |clean| + accrued => clean = -(dirty - accrued))
    clean_neg = -(ufro_pct - accrued_pct)
    s_neg = isda_par_spread_bp(clean_neg, cpn_bp, tenor_yr, r_rf, 0.40) if clean_neg < 0 else None

    if s_pos is not None and (s_neg is None or s_neg < 5.0):
        return s_pos
    if s_neg is not None and s_pos is None:
        return s_neg
    if s_pos is None and s_neg is None:
        return None

    # Both physically valid -> pick candidate closest to independent anchor (direct CDS print or Bond Credit Spread)
    if anchor_bp is not None:
        return s_pos if abs(s_pos - anchor_bp) <= abs(s_neg - anchor_bp) else s_neg
    return None


def fetch_investing_cds_history(pair_id, start_date="2015-01-01", end_date="2025-10-10"):
    """Fetch verified historical 5Y USD corporate CDS (bp) from Investing.com (LSEG/Refinitiv *5YUSAX)."""
    url = (
        f"https://api.investing.com/api/financialdata/historical/{pair_id}"
        f"?start-date={start_date}&end-date={end_date}&time-frame=Daily&add-missing-rows=false"
    )
    headers = {
        "domain-id": "www",
        "Accept": "application/json, text/plain, */*",
        "Referer": "https://www.investing.com/",
        "Origin": "https://www.investing.com",
    }
    try:
        if cf_requests is not None:
            r = cf_requests.get(url, headers=headers, impersonate="chrome", timeout=20)
            if r.status_code != 200:
                return {}
            rows = (r.json().get("data") or [])
        else:
            req = urllib.request.Request(url, headers={**headers, "User-Agent": "Mozilla/5.0"})
            rows = json.loads(urllib.request.urlopen(req, timeout=20).read().decode("utf-8")).get("data") or []
    except Exception:
        return {}

    out = {}
    for row in rows:
        dt_raw = row.get("rowDateTimestamp") or row.get("rowDate")
        v = row.get("last_closeRaw") if row.get("last_closeRaw") is not None else row.get("last_close")
        if not dt_raw or v is None:
            continue
        if isinstance(dt_raw, str) and len(dt_raw) >= 10 and dt_raw[4] == "-":
            dt_s = dt_raw[:10]
        else:
            try:
                dt_s = datetime.strptime(str(dt_raw), "%b %d, %Y").strftime("%Y-%m-%d")
            except Exception:
                continue
        try:
            fv = float(str(v).replace(",", ""))
        except Exception:
            continue
        if 1.0 <= fv <= 8000.0:
            out[dt_s] = fv
    return out


def update_dtcc_cds(curves, bond_spread_maps):
    """Incrementally fetch & process DTCC SEC + CFTC EOD credit CDS files from 2024-09-02 -> present,
    preserving verified pre-DTCC Investing.com (LSEG/Refinitiv *5YUSAX) 2015-2024 historical backfills."""
    state_path = os.path.join(VAL_DIR, "AIC_DTCC_STATE.json")
    state = {}
    if os.path.exists(state_path):
        try:
            with open(state_path, "r", encoding="utf-8") as f:
                state = json.load(f)
        except Exception:
            state = {}

    # Load existing cached CDS series
    cds_maps = {k: load_series(f"AIC_CDS_{k}") for k in CDS_ENTITIES}
    cdx_ig_map = load_series("AIC_CDS_CDX_IG")
    cdx_hy_map = load_series("AIC_CDS_CDX_HY")

    # One-time / automatic backfill from Investing.com (LSEG/Refinitiv *5YUSAX) for verified 2015-2024+ series.
    # Strictly fills missing dates <= fill_until (never overwrites official DTCC executed trade prints),
    # plus repairs Intel's 8 confirmed late-2024/Jan-2025 unsigned-UFRO sign-flip dates (>130bp mirror of ~61..88bp).
    for ent, bcfg in INVESTING_CDS_BACKFILL.items():
        mp = cds_maps[ent]
        need_pre = (not mp) or (min(mp.keys()) > "2016-01-01")
        need_msft_gap = (
            ent == "MICROSOFT"
            and sum(1 for d in mp if "2025-01-01" <= d <= "2025-09-30") < 20
        )
        need_intel_fix = (
            ent == "INTEL"
            and any(mp.get(d, 0.0) > 125.0 for d in INTEL_UFRO_MIRROR_DATES)
        )
        if need_pre or need_msft_gap or need_intel_fix:
            inv_hist = fetch_investing_cds_history(
                bcfg["pairId"],
                start_date="2015-01-01",
                end_date="2025-10-10" if ent == "MICROSOFT" else "2025-02-01",
            )
            if inv_hist:
                cutoff = bcfg["fill_until"]
                for d, v in inv_hist.items():
                    if d <= cutoff and d not in mp:
                        mp[d] = v
                if need_intel_fix:
                    for d_bad in INTEL_UFRO_MIRROR_DATES:
                        if mp.get(d_bad, 0.0) > 125.0 and d_bad in inv_hist:
                            mp[d_bad] = inv_hist[d_bad]

    # Determine date range to fetch (incremental lookback 4 days to catch any late EOD uploads)
    today = datetime.now(timezone.utc).date()
    last_proc = state.get("lastProcessedDate")
    if last_proc and len(cdx_ig_map) >= 100:
        start_dt = max(DTCC_START_DATE, datetime.strptime(last_proc, "%Y-%m-%d").date() - timedelta(days=4))
    else:
        start_dt = DTCC_START_DATE

    work_days = []
    cur = start_dt
    while cur <= today:
        if cur.weekday() < 5:  # Mon-Fri
            work_days.append(cur)
        cur += timedelta(days=1)

    if not work_days:
        return {"ok": True, "daysFetched": 0}

    # Fetch in parallel (16 threads for backfill, tiny for daily 1-4 days)
    workers = min(16, max(1, len(work_days)))
    day_results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        for res in ex.map(lambda d: parse_dtcc_day(d, curves), work_days):
            day_results.append(res)
    day_results.sort(key=lambda x: x["date"])

    # Pass 1: Collect all DIRECT Spread-Leg 1 prints & CDX indices first (100% sign-free gold standard!)
    direct_anchors = {k: {} for k in CDS_ENTITIES}
    # Seed anchors from existing cached CDS maps
    for k, mp in cds_maps.items():
        for dt_s, v in mp.items():
            direct_anchors[k][dt_s] = v

    latest_valid_day = last_proc
    for dr in day_results:
        dt_s = dr["date"]
        if dr["sec_ok"]:
            if not latest_valid_day or dt_s > latest_valid_day:
                latest_valid_day = dt_s
        if dr["cdx_ig"] is not None:
            cdx_ig_map[dt_s] = dr["cdx_ig"]
        if dr["cdx_hy"] is not None:
            cdx_hy_map[dt_s] = dr["cdx_hy"]
        for ent, vals in dr["sec_direct"].items():
            if vals:
                med = statistics.median(vals)
                cds_maps[ent][dt_s] = med
                direct_anchors[ent][dt_s] = med

    # Pass 2: Resolve uncapped UFRO trades on days without a direct spread print using nearest anchor
    # (Direct CDS anchor within ±30d OR contemporaneous Bond Credit Spread from Markets Insider/FRED!)
    sorted_direct = {k: sorted(direct_anchors[k].items()) for k in CDS_ENTITIES}
    sorted_bond_spr = {k: sorted(bond_spread_maps.get(k, {}).items()) for k in CDS_ENTITIES}

    def nearest_anchor(ent, dt_s):
        # 1. Nearest direct CDS print within 45 days (both backward and forward)
        arr = sorted_direct.get(ent, [])
        best_v, best_gap = None, 9999
        cur_d = datetime.strptime(dt_s, "%Y-%m-%d").date()
        for ad, av in arr:
            gap = abs((datetime.strptime(ad, "%Y-%m-%d").date() - cur_d).days)
            if gap < best_gap:
                best_gap, best_v = gap, av
        if best_v is not None and best_gap <= 45:
            return best_v
        # 2. Fallback: contemporaneous Bond Credit Spread (YTM - UST in bp)
        b_arr = sorted_bond_spr.get(ent, [])
        bv = _lookup_le(b_arr, dt_s)
        if bv is not None:
            return bv
        # 3. Last resort: any direct CDS print
        return best_v

    # Track which dates came from exact direct Spread-Leg 1 prints (never filtered)
    direct_dates = {k: set(direct_anchors[k].keys()) for k in CDS_ENTITIES}

    for dr in day_results:
        dt_s = dr["date"]
        for ent, ufro_list in dr["sec_ufro"].items():
            # Always prioritize exact direct Spread-Leg 1 executions over UFRO
            if ent in dr["sec_direct"] and dr["sec_direct"][ent]:
                continue
            anc = nearest_anchor(ent, dt_s)
            est = []
            for ut in ufro_list:
                sp = resolve_ufro_to_spread(ut, anc)
                if sp is not None and 5.0 <= sp <= 8000.0:
                    # Reject single-trade DTCC UFRO reporting glitches (e.g., package/unit mismatch > 2.2x anchor)
                    if anc is not None and anc >= 15.0:
                        ratio = sp / anc
                        if ratio > 2.2 or ratio < 0.35:
                            continue
                    est.append(sp)
            if est:
                cds_maps[ent][dt_s] = statistics.median(est)

    # Final 1-day isolated UFRO spike guard (only drops UFRO-derived single-day spikes where both neighbors agree)
    for ent, mp in cds_maps.items():
        dts = sorted(mp.keys())
        to_drop = []
        for i in range(1, len(dts) - 1):
            d_cur = dts[i]
            if d_cur < "2024-09-02" or d_cur in direct_dates.get(ent, set()):
                continue
            v_prev, v_cur, v_next = mp[dts[i - 1]], mp[d_cur], mp[dts[i + 1]]
            nbr_med = 0.5 * (v_prev + v_next)
            if nbr_med > 10.0 and abs(v_prev - v_next) / nbr_med < 0.35:
                if v_cur > nbr_med * 1.85 or v_cur < nbr_med * 0.45:
                    to_drop.append(d_cur)
        for d_bad in to_drop:
            del mp[d_bad]

    # Save all CDS series & compute AI Core IG 5Y CDS Average
    summary = {"ok": True, "daysScanned": len(work_days), "lastProcessedDate": latest_valid_day, "entities": {}}
    for ent, mp in cds_maps.items():
        if len(mp) >= 5:
            if ent in INVESTING_CDS_BACKFILL and min(mp.keys()) < "2024-09-01":
                bcfg = INVESTING_CDS_BACKFILL[ent]
                src_label = (
                    f"Investing.com / LSEG Refinitiv 5Y USD CDS ({bcfg['ticker']}, 2015-01..{bcfg['fill_until']}) "
                    "+ DTCC SEC SBSDR Official Daily EOD Single-Name 5Y CDS Tape"
                )
            else:
                src_label = "DTCC SEC SBSDR Official Daily EOD Single-Name 5Y CDS Tape"
            vals = save_series(
                f"AIC_CDS_{ent}",
                mp,
                {
                    "source": src_label,
                    "entity": ent,
                    "unit": "bp",
                },
            )
            summary["entities"][ent] = {
                "points": len(vals), "firstDate": vals[0][0], "lastDate": vals[-1][0], "lastBp": vals[-1][1]
            }

    if cdx_ig_map:
        v_ig = save_series(
            "AIC_CDS_CDX_IG", cdx_ig_map,
            {"source": "DTCC CFTC SDR Official Daily EOD CDX.NA.IG 5Y Tape", "unit": "bp"},
        )
        summary["CDX_IG"] = {"points": len(v_ig), "firstDate": v_ig[0][0], "lastDate": v_ig[-1][0], "lastBp": v_ig[-1][1]}

    if cdx_hy_map:
        v_hy = save_series(
            "AIC_CDS_CDX_HY", cdx_hy_map,
            {"source": "DTCC CFTC SDR Official Daily EOD CDX.NA.HY 5Y Tape (ISDA 500bp clean-price -> spread)", "unit": "bp"},
        )
        summary["CDX_HY"] = {"points": len(v_hy), "firstDate": v_hy[0][0], "lastDate": v_hy[-1][0], "lastBp": v_hy[-1][1]}

    # AI Core IG 5Y CDS Average (equal-weight across active core IG AI titans, carry latest print up to 14d)
    all_cds_dates = sorted({d for k in AI_CORE_IG_KEYS for d in cds_maps.get(k, {}).keys()})
    avg_cds = {}
    last_k = {}
    for d in all_cds_dates:
        for k in AI_CORE_IG_KEYS:
            if d in cds_maps.get(k, {}):
                last_k[k] = (d, cds_maps[k][d])
        cur_d = datetime.strptime(d, "%Y-%m-%d").date()
        vals = [
            v for (ld, v) in last_k.values()
            if (cur_d - datetime.strptime(ld, "%Y-%m-%d").date()).days <= 14
        ]
        if len(vals) >= 4:
            avg_cds[d] = sum(vals) / len(vals)
    if avg_cds:
        av = save_series(
            "AIC_CDS_AI_AVG",
            avg_cds,
            {
                "source": "Equal-weight avg 5Y CDS across 7 core IG AI titans (Oracle, Broadcom, NVIDIA, Meta, Amazon, Alphabet, Microsoft)",
                "unit": "bp",
            },
        )
        summary["AI_AVG_CDS"] = {"points": len(av), "firstDate": av[0][0], "lastDate": av[-1][0], "lastBp": av[-1][1]}

    # Save state for incremental daily runs
    os.makedirs(VAL_DIR, exist_ok=True)
    with open(state_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "lastProcessedDate": latest_valid_day,
                "updated": datetime.now(timezone.utc).isoformat(),
            },
            f,
            indent=2,
        )

    return summary


def main():
    curves = load_treasury_curves()
    bonds_res, bond_spread_maps = update_ai_bonds(curves)
    cds_res = update_dtcc_cds(curves, bond_spread_maps)
    any_ok = any(v.get("ok") for v in bonds_res.values()) or cds_res.get("ok")
    out = {"ok": any_ok, "bonds": bonds_res, "cds": cds_res}
    print(json.dumps(out))


if __name__ == "__main__":
    main()
