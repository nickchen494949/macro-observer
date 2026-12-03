/**
 * lib/data_watchdog.js — Self-Checking & Self-Healing Per-Component Data Watchdog
 *
 * Audits all 14 dashboard data components against their true release cadences
 * (hourly / daily / weekly / monthly / quarterly / FOMC SEP calendar), automatically
 * triggers release-window refreshes and bounded self-healing retries (max 3/day with
 * 60-min backoff; strictly preserving Yahoo once-per-session IP-ban safety rules),
 * persists state to data/component_health.json, and fires at most 1 macOS notification
 * per day only if an upstream source stays broken after retries.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const SCHEDULED_SEP_DATES = [
  '2024-03-20', '2024-06-12', '2024-09-18', '2024-12-18',
  '2025-03-19', '2025-06-18', '2025-09-17', '2025-12-10',
  '2026-03-18', '2026-06-17', '2026-09-16', '2026-12-09',
  '2027-03-17', '2027-06-16', '2027-09-22', '2027-12-15',
];

function daysBetween(dateStrA, dateStrB) {
  if (!dateStrA || !dateStrB) return null;
  const a = Date.parse(String(dateStrA).slice(0, 10) + 'T00:00:00Z');
  const b = Date.parse(String(dateStrB).slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
}

function lastObsOfArray(arr) {
  if (!Array.isArray(arr) || !arr.length) return null;
  const last = arr[arr.length - 1];
  if (Array.isArray(last)) return typeof last[0] === 'string' ? last[0] : null;
  if (last && typeof last === 'object') return last.date || null;
  return null;
}

function readJsonSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {}
  return null;
}

function notifyMacOS(title, message) {
  if (process.platform !== 'darwin') return;
  const safeT = String(title).replace(/"/g, '\\"');
  const safeM = String(message).replace(/"/g, '\\"');
  execFile('osascript', ['-e', `display notification "${safeM}" with title "${safeT}"`], { timeout: 5000 }, () => {});
}

function createDataWatchdog(opts) {
  const {
    dataDir,
    valuationDir,
    store,
    etNow,
    isNyseDay,
    prevNyseDay,
    lastCompletedSession,
    getYahooBlockedUntil,
    updaters,
  } = opts;

  const HEALTH_FILE = path.join(dataDir, 'component_health.json');
  let state = { lastNotifyDate: null, components: {} };
  const loaded = readJsonSafe(HEALTH_FILE);
  if (loaded && typeof loaded === 'object') {
    state.lastNotifyDate = loaded.lastNotifyDate || null;
    state.components = loaded.components || {};
  }

  let runningLock = false;

  function saveState() {
    try {
      fs.writeFileSync(HEALTH_FILE, JSON.stringify({
        updated: new Date().toISOString(),
        lastNotifyDate: state.lastNotifyDate,
        components: state.components,
      }, null, 2));
    } catch (_) {}
  }

  function getCompState(id) {
    if (!state.components[id]) {
      state.components[id] = {
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastWindowKey: null,
        attemptsTodayDate: null,
        attemptsToday: 0,
        failStreak: 0,
        lastError: null,
      };
    }
    return state.components[id];
  }

  // Build live audit for each of the 14 components directly from store/disk
  function evaluateComponents() {
    const et = etNow();
    const todayStr = et.date;
    const lastSess = lastCompletedSession();
    const prevSess = prevNyseDay(lastSess);
    const prevPrevSess = prevNyseDay(prevSess);

    function inspectSeriesList(getter, keys, maxLagDays) {
      let oldest = null, newest = null;
      const staleItems = [];
      for (const k of keys) {
        const dt = lastObsOfArray(getter(k));
        if (!dt) {
          staleItems.push(`${k}:missing`);
          continue;
        }
        if (!oldest || dt < oldest) oldest = dt;
        if (!newest || dt > newest) newest = dt;
        const age = daysBetween(dt, todayStr);
        if (age != null && age > maxLagDays) {
          staleItems.push(`${k}(${dt})`);
        }
      }
      const ageDays = newest ? daysBetween(newest, todayStr) : null;
      return { latestObsDate: newest, oldestObsDate: oldest, ageDays, staleItems };
    }

    const fredGetter = k => store.fred[k];
    const yahooGetter = k => store.yahoo[k];
    const valGetter = k => {
      if (store.valuation[k]) return store.valuation[k];
      const d = readJsonSafe(path.join(valuationDir, `${k}.json`));
      return d?.values || null;
    };

    const defs = [
      {
        id: 'fred_daily',
        name: 'FRED Daily Rates & Spreads',
        nameZh: 'FRED 日频利率与利差',
        cadence: 'daily',
        cadenceLabel: '每日 2× (09:05 / 17:45 ET)',
        autoRepairable: true,
        maxLagDays: 5,
        check: () => {
          const r = inspectSeriesList(fredGetter, ['DGS10', 'DGS2', 'BAMLH0A0HYM2', 'DFF', 'SOFR', 'IORB', 'RPONTTLD', 'T10YIE'], 5);
          const ok = r.staleItems.length === 0 && r.latestObsDate && r.latestObsDate >= prevPrevSess;
          // 2 windows per US business day: morning (09:05 ET) + close (17:45 ET)
          let winKey = null;
          if (isNyseDay(todayStr)) {
            if (et.min >= 17 * 60 + 45) winKey = `${todayStr}-PM`;
            else if (et.min >= 9 * 60 + 5) winKey = `${todayStr}-AM`;
          }
          return { ...r, fresh: ok, windowKey: winKey };
        },
        run: () => updaters.fred(),
      },
      {
        id: 'fred_macro',
        name: 'FRED Monthly US Macro',
        nameZh: 'FRED 美国月频宏观 (PCE/CPI/非农)',
        cadence: 'monthly',
        cadenceLabel: '月频 (随 FRED 日检)',
        autoRepairable: true,
        maxLagDays: 68,
        check: () => {
          const core = inspectSeriesList(fredGetter, ['PCEPILFE', 'PAYEMS', 'UNRATE', 'U6RATE', 'CPIAUCSL', 'INDPRO', 'PERMIT'], 68);
          // BLS JOLTS is officially published on a 2-month lag (e.g. Sep obs is latest until early Dec)
          const jolts = inspectSeriesList(fredGetter, ['JTSJOL'], 98);
          const staleItems = [...core.staleItems, ...jolts.staleItems];
          return { ...core, staleItems, fresh: staleItems.length === 0 && !!core.latestObsDate, windowKey: null };
        },
        run: () => updaters.fred(),
      },
      {
        id: 'yahoo_daily',
        name: 'Yahoo Equities, FX & Commodities',
        nameZh: 'Yahoo 美股指数 / ETF / 大宗商品',
        cadence: 'daily',
        cadenceLabel: '每交易日 1× (18:15 ET · 防封禁)',
        autoRepairable: true,
        maxLagDays: 5,
        isYahoo: true,
        check: () => {
          // Check US NYSE core tickers only against US lastCompletedSession() (avoid EU/Paris holiday false alarms from MC.PA)
          const r = inspectSeriesList(yahooGetter, ['^GSPC', 'QQQ', '^VIX', '^VIX3M', 'DX-Y.NYB', 'CL=F'], 5);
          const fresh = r.staleItems.length === 0 && !!r.oldestObsDate && r.oldestObsDate >= lastSess;
          const blocked = getYahooBlockedUntil && Date.now() < getYahooBlockedUntil();
          const winKey = (!blocked && !fresh) ? `sess-${lastSess}` : null;
          return { ...r, fresh, windowKey: winKey, note: blocked ? 'HTTP 429 12h 冷却中' : null };
        },
        run: () => updaters.yahoo(),
      },
      {
        id: 'world_markets',
        name: 'World 18-Country Stocks, Bonds, FX & EM Credit (56 daily)',
        nameZh: '全球 18 国股债汇 / MOVE / EM 利差 (56 条全扫)',
        cadence: 'daily',
        cadenceLabel: '每日 2× (11:15 亚欧 / 18:30 美盘 ET)',
        autoRepairable: true,
        maxLagDays: 6,
        check: () => {
          const dailyKeys = [
            'WLD_EQ_AU','WLD_EQ_BR','WLD_EQ_CA','WLD_EQ_CH','WLD_EQ_CL','WLD_EQ_DE','WLD_EQ_ID',
            'WLD_EQ_IN','WLD_EQ_KR','WLD_EQ_MX','WLD_EQ_SA','WLD_EQ_TW','WLD_EQ_UK','WLD_EQ_VN',
            'WLD_BOND_AU','WLD_BOND_BR','WLD_BOND_CA','WLD_BOND_CH','WLD_BOND_CL','WLD_BOND_CN',
            'WLD_BOND_DE','WLD_BOND_FR','WLD_BOND_ID','WLD_BOND_IN','WLD_BOND_JP','WLD_BOND_KR',
            'WLD_BOND_MX','WLD_BOND_SA','WLD_BOND_TW','WLD_BOND_UK','WLD_BOND_VN',
            'WLD_BOND2Y_AU','WLD_BOND2Y_CN','WLD_BOND2Y_DE','WLD_BOND2Y_JP','WLD_BOND2Y_KR','WLD_BOND2Y_UK',
            'WLD_FX_AUDUSD','WLD_FX_EURUSD','WLD_FX_GBPUSD','WLD_FX_USDBRL','WLD_FX_USDCAD',
            'WLD_FX_USDCHF','WLD_FX_USDCLP','WLD_FX_USDCNY','WLD_FX_USDIDR','WLD_FX_USDINR',
            'WLD_FX_USDKRW','WLD_FX_USDMXN','WLD_FX_USDSAR','WLD_FX_USDTWD','WLD_FX_USDVND',
            'WLD_MOVE','WLD_EM_OAS','WLD_EM_HY_OAS',
          ];
          const r = inspectSeriesList(valGetter, dailyKeys, 6);
          const br2y = inspectSeriesList(valGetter, ['WLD_BOND2Y_BR'], 10); // illiquid Brazil 2Y DI tick
          const staleItems = [...r.staleItems, ...br2y.staleItems];
          const fresh = staleItems.length === 0 && !!r.latestObsDate;
          let winKey = null;
          if (isNyseDay(todayStr)) {
            if (et.min >= 18 * 60 + 30) winKey = `${todayStr}-US`;
            else if (et.min >= 11 * 60 + 15) winKey = `${todayStr}-ASIA`;
          }
          return {
            latestObsDate: r.latestObsDate,
            ageDays: r.ageDays,
            staleItems,
            fresh,
            windowKey: winKey,
            note: `全扫 ${dailyKeys.length + 1} 条全球市场日频序列（0 条遗漏）`,
          };
        },
        run: () => updaters.worldChain(),
      },
      {
        id: 'world_macro',
        name: 'World 18-Country PMI, CPI & Unemployment (51 series)',
        nameZh: '全球 18 国宏观 PMI / CPI / 失业率 (51 条全扫)',
        cadence: 'monthly',
        cadenceLabel: '每日随全球链自动抓新公布 (含 5 条 TE 浏览器源)',
        autoRepairable: true,
        maxLagDays: 50,
        check: () => {
          const pmiKeys = [
            'WLD_MACRO_AU_PMI','WLD_MACRO_BR_PMI','WLD_MACRO_CA_PMI','WLD_MACRO_CH_PMI','WLD_MACRO_DE_PMI',
            'WLD_MACRO_ID_PMI','WLD_MACRO_IN_PMI','WLD_MACRO_JP_PMI','WLD_MACRO_MX_PMI','WLD_MACRO_SA_PMI',
            'WLD_MACRO_TW_PMI','WLD_MACRO_UK_PMI','WLD_MACRO_VN_PMI',
            'WLD_REAL_CN_PMI','WLD_REAL_EU_PMI','WLD_REAL_KR_PMI','WLD_REAL_US_PMI',
          ];
          const cpiKeys = [
            'WLD_MACRO_AU_CPI','WLD_MACRO_BR_CPI','WLD_MACRO_CA_CPI','WLD_MACRO_CH_CPI','WLD_MACRO_CL_CPI',
            'WLD_MACRO_CN_CPI','WLD_MACRO_DE_CPI','WLD_MACRO_EU_CPI','WLD_MACRO_ID_CPI','WLD_MACRO_IN_CPI',
            'WLD_MACRO_JP_CPI','WLD_MACRO_KR_CPI','WLD_MACRO_MX_CPI','WLD_MACRO_SA_CPI','WLD_MACRO_TW_CPI',
            'WLD_MACRO_UK_CPI','WLD_MACRO_VN_CPI',
          ];
          const unempMonthly = [
            'WLD_MACRO_AU_UNEMP','WLD_MACRO_BR_UNEMP','WLD_MACRO_CA_UNEMP','WLD_MACRO_CH_UNEMP','WLD_MACRO_CL_UNEMP',
            'WLD_MACRO_CN_UNEMP','WLD_MACRO_DE_UNEMP','WLD_MACRO_EU_UNEMP','WLD_MACRO_IN_UNEMP','WLD_MACRO_JP_UNEMP',
            'WLD_MACRO_KR_UNEMP','WLD_MACRO_MX_UNEMP','WLD_MACRO_TW_UNEMP','WLD_MACRO_UK_UNEMP',
          ];
          const unempQtrSemi = ['WLD_MACRO_SA_UNEMP','WLD_MACRO_VN_UNEMP','WLD_MACRO_ID_UNEMP'];
          const rPmi = inspectSeriesList(valGetter, pmiKeys, 48);
          const rCpi = inspectSeriesList(valGetter, cpiKeys, 72);
          const rUnM = inspectSeriesList(valGetter, unempMonthly, 75);
          const rUnQ = inspectSeriesList(valGetter, unempQtrSemi, 215); // GASTAT Qtr / BPS Semi-annual official lag
          const staleItems = [...rPmi.staleItems, ...rCpi.staleItems, ...rUnM.staleItems, ...rUnQ.staleItems];
          const latest = [rPmi.latestObsDate, rCpi.latestObsDate, rUnM.latestObsDate].filter(Boolean).sort().pop() || null;
          const fresh = staleItems.length === 0 && !!latest;
          return {
            latestObsDate: latest,
            ageDays: latest ? daysBetween(latest, todayStr) : null,
            staleItems,
            fresh,
            windowKey: null,
            note: '17 PMI + 17 CPI + 17 失业率（美国 CPI/失业由 FRED 自动同步）',
          };
        },
        run: () => updaters.worldChain(),
      },
      {
        id: 'world_real',
        name: 'Global Freight (BDI / Drewry WCI) & Export Orders (7 series)',
        nameZh: '全球实体航运 BDI / WCI 与韩台中日出口订单 (7 条)',
        cadence: 'daily',
        cadenceLabel: 'BDI 日频 · WCI 周频 · 出口订单月频',
        autoRepairable: true,
        maxLagDays: 6,
        check: () => {
          const rBdi = inspectSeriesList(valGetter, ['BDI'], 6);
          const rWci = inspectSeriesList(valGetter, ['WLD_REAL_WCI'], 14);
          const rOrd = inspectSeriesList(valGetter, ['WLD_REAL_KR_EXP','WLD_REAL_TW_ORD','WLD_REAL_CN_EXP','WLD_REAL_JP_MACH','WLD_REAL_US_NO'], 72);
          const staleItems = [...rBdi.staleItems, ...rWci.staleItems, ...rOrd.staleItems];
          const latest = [rBdi.latestObsDate, rWci.latestObsDate, rOrd.latestObsDate].filter(Boolean).sort().pop() || null;
          const fresh = staleItems.length === 0 && !!latest;
          return {
            latestObsDate: latest,
            ageDays: latest ? daysBetween(latest, todayStr) : null,
            staleItems,
            fresh,
            windowKey: null,
            note: `BDI ${rBdi.latestObsDate || '—'} · WCI ${rWci.latestObsDate || '—'} · 5 项出口/订单`,
          };
        },
        run: () => updaters.worldChain(),
      },
      {
        id: 'ai_credit',
        name: 'AI 12-Company 5Y CDS & Bonds',
        nameZh: 'AI 企业违约保险 5Y CDS (DTCC)',
        cadence: 'daily',
        cadenceLabel: '每交易日 1× (18:30 ET)',
        autoRepairable: true,
        maxLagDays: 6,
        check: () => {
          const r = inspectSeriesList(valGetter, ['AIC_CDS_AI_AVG', 'AIC_CDS_CDX_HY', 'AIC_SPR_AI_AVG'], 6);
          const fresh = r.staleItems.length === 0 && !!r.latestObsDate;
          const winKey = (isNyseDay(todayStr) && et.min >= 18 * 60 + 30) ? `${todayStr}-D` : null;
          return { ...r, fresh, windowKey: winKey };
        },
        run: () => updaters.aiCredit(),
      },
      {
        id: 'luxury_watches',
        name: 'Luxury Watches & Swiss Exports',
        nameZh: '二手名表 ChronoPulse 与瑞士海关出口',
        cadence: 'daily',
        cadenceLabel: '每日 1× (18:30 ET)',
        autoRepairable: true,
        maxLagDays: 6,
        check: () => {
          const r = inspectSeriesList(valGetter, ['LUX_CP_MARKET', 'LUX_CP_ROLEX'], 6);
          const fresh = r.staleItems.length === 0 && !!r.latestObsDate;
          const winKey = (isNyseDay(todayStr) && et.min >= 18 * 60 + 30) ? `${todayStr}-D` : null;
          return { ...r, fresh, windowKey: winKey };
        },
        run: () => updaters.luxury(),
      },
      {
        id: 'fed_path',
        name: 'CME Fed Funds Futures 12M Path',
        nameZh: 'CME 联邦基金期货 12M 降息路径',
        cadence: 'daily',
        cadenceLabel: '每交易日 1× (18:30 ET)',
        autoRepairable: true,
        maxLagDays: 5,
        check: () => {
          const r = inspectSeriesList(valGetter, ['FED_PATH_HISTORY'], 5);
          const fresh = r.staleItems.length === 0 && !!r.latestObsDate && r.latestObsDate >= prevSess;
          const winKey = (isNyseDay(todayStr) && et.min >= 18 * 60 + 30) ? `${todayStr}-D` : null;
          return { ...r, fresh, windowKey: winKey };
        },
        run: () => updaters.fedPath(),
      },
      {
        id: 'macro_news',
        name: 'Global Macro & CB Curated RSS News',
        nameZh: '全球央行与宏观精选新闻 (6 源 RSS)',
        cadence: 'hourly',
        cadenceLabel: '每小时自动拉取',
        autoRepairable: true,
        maxLagDays: 1,
        check: () => {
          const d = readJsonSafe(path.join(dataDir, 'news', 'macro_news.json'));
          const upd = d?.updated || null;
          const hrs = upd ? (Date.now() - new Date(upd).getTime()) / 3600000 : 999;
          const cnt = d?.articles?.length || 0;
          const fresh = cnt >= 10 && hrs <= 6;
          return {
            latestObsDate: upd ? upd.slice(0, 10) : null,
            ageDays: upd ? +(hrs / 24).toFixed(2) : null,
            staleItems: fresh ? [] : [`news(${cnt}篇, ${hrs.toFixed(1)}h前)`],
            fresh,
            windowKey: hrs >= 1.5 ? `hr-${new Date().toISOString().slice(0, 13)}` : null,
            note: `${cnt} 篇 · ${Number.isFinite(hrs) ? hrs.toFixed(1) + 'h 前更新' : '未更新'}`,
          };
        },
        run: () => updaters.news(),
      },
      {
        id: 'cftc_finra',
        name: 'CFTC Futures Positioning & FINRA Margin',
        nameZh: 'CFTC 期货持仓 (周) 与 FINRA 融资余额 (月)',
        cadence: 'weekly',
        cadenceLabel: '每周五更新 / 每日巡检',
        autoRepairable: true,
        maxLagDays: 14,
        check: () => {
          const cftc = inspectSeriesList(valGetter, ['CFTC_ES_AM_NET', 'CFTC_NQ_LEV_NET'], 14);
          const finra = inspectSeriesList(valGetter, ['FINRA_MARGIN_DEBT'], 65);
          const staleItems = [...cftc.staleItems, ...finra.staleItems];
          const fresh = staleItems.length === 0 && !!cftc.latestObsDate;
          const winKey = (!fresh || (et.min >= 18 * 60 + 30 && new Date().getUTCDay() === 5)) ? `${todayStr}-W` : null;
          return { latestObsDate: cftc.latestObsDate, ageDays: cftc.ageDays, staleItems, fresh, windowKey: winKey };
        },
        run: () => updaters.finraCftc(),
      },
      {
        id: 'bofa_fms',
        name: 'BofA FMS Cash Level',
        nameZh: '美银基金经理现金仓位 (BofA FMS)',
        cadence: 'monthly',
        cadenceLabel: '月频 (月中发布 · 每日巡检)',
        autoRepairable: true,
        maxLagDays: 55,
        check: () => {
          const r = inspectSeriesList(valGetter, ['BOFA_FMS_CASH'], 55);
          const fresh = r.staleItems.length === 0 && !!r.latestObsDate;
          const winKey = (r.ageDays != null && r.ageDays >= 32) ? `${todayStr}-M` : null;
          return { ...r, fresh, windowKey: winKey };
        },
        run: () => updaters.bofaFms(),
      },
      {
        id: 'shiller_valuation',
        name: 'Shiller CAPE & S&P 500 PE / EPS',
        nameZh: '席勒 CAPE / 标普 PE / EPS / 股息率',
        cadence: 'monthly',
        cadenceLabel: '月频 (shillerdata.com 官方表)',
        autoRepairable: true,
        maxLagDays: 45,
        check: () => {
          const cape = inspectSeriesList(valGetter, ['SHILLER_CAPE'], 45);
          const pe = inspectSeriesList(valGetter, ['SP500_PE', 'SP500_EPS'], 115);
          const staleItems = [...cape.staleItems, ...pe.staleItems];
          const fresh = staleItems.length === 0 && !!cape.latestObsDate;
          const winKey = (cape.ageDays != null && cape.ageDays >= 33) ? `${todayStr}-M` : null;
          return { latestObsDate: cape.latestObsDate, ageDays: cape.ageDays, staleItems, fresh, windowKey: winKey };
        },
        run: () => updaters.shiller(),
      },
      {
        id: 'fomc_sep',
        name: 'FOMC SEP Dot Plot, Core PCE & Revisions',
        nameZh: '美联储 SEP 点阵图 / 核心PCE预测 / 修正值',
        cadence: 'quarterly',
        cadenceLabel: '季频 (SEP 发布日 14:15 ET 自动拉取 PDF)',
        autoRepairable: true,
        maxLagDays: 105,
        check: () => {
          const dueSepDates = SCHEDULED_SEP_DATES.filter(d => d <= todayStr);
          const expectedSep = dueSepDates[dueSepDates.length - 1] || null;
          const sepRateDt = lastObsOfArray(valGetter('SEP_HISTORY'));
          const sepPceDt  = lastObsOfArray(valGetter('SEP_CORE_PCE_HISTORY'));
          const revJson = readJsonSafe(path.join(valuationDir, 'sep_revisions.json'));
          const sepRevDt = lastObsOfArray(revJson?.values || []);
          const staleItems = [];
          if (expectedSep) {
            // On the exact release day before 14:15 ET, don't flag stale yet
            const releasedYet = expectedSep < todayStr || et.min >= 14 * 60 + 15;
            if (releasedYet) {
              if (!sepRateDt || sepRateDt < expectedSep) staleItems.push(`SEP_HISTORY(${sepRateDt || 'none'} < ${expectedSep})`);
              if (!sepPceDt  || sepPceDt  < expectedSep) staleItems.push(`SEP_CORE_PCE(${sepPceDt || 'none'} < ${expectedSep})`);
              if (!sepRevDt  || sepRevDt  < expectedSep) staleItems.push(`sep_revisions(${sepRevDt || 'none'} < ${expectedSep})`);
            }
          }
          const latest = [sepRateDt, sepPceDt, sepRevDt].filter(Boolean).sort()[0] || null;
          const fresh = staleItems.length === 0 && !!latest;
          const winKey = (!fresh && expectedSep) ? `sep-${expectedSep}` : null;
          return {
            latestObsDate: latest,
            ageDays: latest ? daysBetween(latest, todayStr) : null,
            staleItems,
            fresh,
            windowKey: winKey,
            note: expectedSep ? `应覆盖至 ${expectedSep}` : null,
          };
        },
        run: () => updaters.sep(),
      },
      {
        id: 'inflation_forecast',
        name: 'Core PCE 3M Ensemble Forecast',
        nameZh: '核心 PCE 三月年化预测模型 (AR3+Ridge+RF)',
        cadence: 'monthly',
        cadenceLabel: '月频 (FRED PCE 更新后自动重跑)',
        autoRepairable: true,
        maxLagDays: 68,
        check: () => {
          const d = readJsonSafe(path.join(dataDir, 'inflation_forecast.json'));
          const predDt = d?.prediction?.date || null;
          const fredPceDt = lastObsOfArray(fredGetter('PCEPILFE'));
          const staleItems = [];
          const predYm = predDt ? predDt.slice(0, 7) : '';
          const fredYm = fredPceDt ? fredPceDt.slice(0, 7) : '';
          if (!predDt) staleItems.push('inflation_forecast.json:missing');
          else if (fredYm && predYm < fredYm) staleItems.push(`预测(${predYm})落后于FRED PCE(${fredYm})`);
          const fresh = staleItems.length === 0;
          return {
            latestObsDate: predDt,
            ageDays: predDt ? daysBetween(predDt, todayStr) : null,
            staleItems,
            fresh,
            windowKey: (!fresh && fredYm) ? `pce-${fredYm}` : null,
            note: d?.prediction ? `${d.prediction.predicted_pce3m_3m?.toFixed(2)}% (${d.prediction.direction})` : null,
          };
        },
        run: () => updaters.inflationForecast(),
      },
      {
        id: 'sector_eps',
        name: 'S&P 500 Sector Operating EPS',
        nameZh: '标普 11 行业季度 EPS (Yardeni Fig 11)',
        cadence: 'weekly',
        cadenceLabel: '每周自动拉取 Yardeni Fig 11 (财报季自动滚动)',
        autoRepairable: true,
        maxLagDays: 14,
        check: () => {
          const meta = readJsonSafe(path.join(dataDir, 'sector_eps', 'sector_eps_meta.json'));
          const asOf = meta?.file_as_of || null;
          const q = meta?.last_actual_quarter?.operating || '';
          const age = asOf ? daysBetween(asOf, todayStr) : null;
          const fresh = age != null && age <= 14;
          const winKey = (age == null || age >= 7) ? `${todayStr}-W` : null;
          return {
            latestObsDate: asOf,
            ageDays: age,
            staleItems: fresh ? [] : [`sector_eps(${asOf || 'missing'})`],
            fresh,
            windowKey: winKey,
            note: q ? `已同步至 ${q}（LSEG Datastream Fig 11 自动识别）` : '未同步',
          };
        },
        run: () => updaters.sectorEps(),
      },
    ];

    return defs.map(def => {
      const ev = def.check();
      const cs = getCompState(def.id);
      let status = 'ok';
      if (ev.fresh) {
        if (cs.failStreak > 0 || cs.lastError) {
          cs.failStreak = 0;
          cs.lastError = null;
        }
      } else {
        if (cs.failStreak >= 3) status = 'error';
        else if (cs.failStreak > 0) status = 'retrying';
        else status = 'due';
      }
      return {
        id: def.id,
        name: def.name,
        nameZh: def.nameZh,
        cadence: def.cadence,
        cadenceLabel: def.cadenceLabel,
        autoRepairable: def.autoRepairable,
        maxLagDays: def.maxLagDays,
        status,
        fresh: ev.fresh,
        latestObsDate: ev.latestObsDate,
        ageDays: ev.ageDays,
        staleItems: ev.staleItems || [],
        note: ev.note || null,
        windowKey: ev.windowKey || null,
        lastAttemptAt: cs.lastAttemptAt,
        lastSuccessAt: cs.lastSuccessAt,
        failStreak: cs.failStreak || 0,
        lastError: cs.lastError || null,
        _def: def,
      };
    });
  }

  function getReport() {
    const evals = evaluateComponents();
    const components = evals.map(({ _def, windowKey, ...pub }) => pub);
    const summary = {
      total: components.length,
      ok: components.filter(c => c.status === 'ok').length,
      due: components.filter(c => c.status === 'due').length,
      retrying: components.filter(c => c.status === 'retrying').length,
      error: components.filter(c => c.status === 'error').length,
      running: runningLock,
      checkedAt: new Date().toISOString(),
    };
    return { summary, components };
  }

  async function runOne(def, windowKey) {
    const cs = getCompState(def.id);
    const todayStr = etNow().date;
    if (cs.attemptsTodayDate !== todayStr) {
      cs.attemptsTodayDate = todayStr;
      cs.attemptsToday = 0;
    }
    cs.lastAttemptAt = new Date().toISOString();
    cs.attemptsToday += 1;
    saveState();
    try {
      console.log(`  🩺 [Watchdog] Updating ${def.id} (${def.nameZh})...`);
      await def.run();
      // Re-verify immediately after run
      const after = def.check();
      cs.lastSuccessAt = new Date().toISOString();
      if (windowKey) cs.lastWindowKey = windowKey;
      if (after.fresh) {
        cs.failStreak = 0;
        cs.lastError = null;
        console.log(`  ✅ [Watchdog] ${def.id} verified fresh (${after.latestObsDate || 'ok'})`);
      } else {
        cs.failStreak = (cs.failStreak || 0) + 1;
        cs.lastError = after.staleItems?.length ? `Still lagging: ${after.staleItems.slice(0, 3).join(', ')}` : 'Not updated yet';
        console.log(`  ⚠️  [Watchdog] ${def.id} ran but still lagging: ${cs.lastError}`);
      }
    } catch (e) {
      cs.failStreak = (cs.failStreak || 0) + 1;
      cs.lastError = e.message || String(e);
      console.log(`  ❌ [Watchdog] ${def.id} failed: ${cs.lastError}`);
    }
    saveState();
  }

  async function tick() {
    if (runningLock) return;
    runningLock = true;
    try {
      const et = etNow();
      const todayStr = et.date;
      const evals = evaluateComponents();

      for (const item of evals) {
        const def = item._def;
        if (!def.autoRepairable || !def.run) continue;
        const cs = getCompState(def.id);
        if (cs.attemptsTodayDate !== todayStr) {
          cs.attemptsTodayDate = todayStr;
          cs.attemptsToday = 0;
        }

        // Strict Yahoo rate-limit guard: max 1 batch per completed NYSE session & never during 429 block
        if (def.isYahoo) {
          if (getYahooBlockedUntil && Date.now() < getYahooBlockedUntil()) continue;
          if (item.fresh) continue;
          if (cs.attemptsToday >= 1) continue;
          await runOne(def, item.windowKey);
          continue;
        }

        // Should we run this component?
        // 1. A scheduled release window opened that we haven't run yet
        const windowDue = item.windowKey && cs.lastWindowKey !== item.windowKey;
        // 2. Or disk check shows it is not fresh and we haven't exhausted today's 3 auto-retries
        const staleRetryDue = !item.fresh && cs.attemptsToday < 3;
        if (!windowDue && !staleRetryDue) continue;

        // Enforce 60-min backoff between retries (except hourly news = 55 min)
        const backoffMin = def.cadence === 'hourly' ? 55 : 60;
        const minsSince = cs.lastAttemptAt ? (Date.now() - new Date(cs.lastAttemptAt).getTime()) / 60000 : 9999;
        if (!windowDue && minsSince < backoffMin) continue;

        await runOne(def, item.windowKey);
      }

      // Send at most ONE macOS desktop alert per day if any component has persistent upstream error (failStreak >= 3)
      const post = evaluateComponents();
      const broken = post.filter(c => c.status === 'error');
      if (broken.length > 0 && state.lastNotifyDate !== todayStr) {
        state.lastNotifyDate = todayStr;
        saveState();
        notifyMacOS(
          '🔭 宏观观察器 · Data Health Alert',
          `${broken.length} component(s) need attention: ${broken.map(b => b.nameZh).join(', ')}`
        );
      }
    } finally {
      runningLock = false;
    }
  }

  async function repairComponent(targetId) {
    if (runningLock) return { ok: false, busy: true, ...getReport() };
    runningLock = true;
    try {
      const evals = evaluateComponents();
      const targets = (targetId === 'all' || !targetId)
        ? evals.filter(e => e.autoRepairable && !e.fresh)
        : evals.filter(e => e.id === targetId && e.autoRepairable);

      for (const t of targets) {
        await runOne(t._def, t.windowKey);
      }
    } finally {
      runningLock = false;
    }
    return { ok: true, ...getReport() };
  }

  return { getReport, tick, repairComponent };
}

module.exports = { createDataWatchdog };
