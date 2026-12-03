'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { evaluateDiagnostics } = require('./macro_engine');
const { fetchAllNews, loadNewsFromDisk } = require('./lib/fetch_news');
const { createDataWatchdog } = require('./lib/data_watchdog');

const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const ajv = new Ajv({ allErrors: true });
addFormats(ajv);

if (!process.env.FRED_API_KEY) {
  throw new Error('FRED_API_KEY is required in .env');
}
if (!process.env.LOCAL_ADMIN_TOKEN) {
  throw new Error('LOCAL_ADMIN_TOKEN is required in .env');
}

const flowApiSchemaStr = fs.readFileSync(path.join(__dirname, 'config/schemas/flow_api_v2.schema.json'), 'utf-8');
const validateFlowSnapshot = ajv.compile(JSON.parse(flowApiSchemaStr));

const flowApiSchemaV3Str = fs.readFileSync(path.join(__dirname, 'config/schemas/flow_api_v3.schema.json'), 'utf-8');
const validateFlowSnapshotV3 = ajv.compile(JSON.parse(flowApiSchemaV3Str));

const PORT = 8765;
const FRED_KEY = process.env.FRED_API_KEY || '';
const DATA_DIR = path.join(__dirname, 'data');
const FRED_DIR = path.join(DATA_DIR, 'fred');
const YAHOO_DIR = path.join(DATA_DIR, 'yahoo');
const VALUATION_DIR = path.join(DATA_DIR, 'valuation');
const CSV_DIR = path.join(__dirname, 'csv');
const CSV_FRED = path.join(CSV_DIR, 'fred');
const CSV_YAHOO = path.join(CSV_DIR, 'yahoo');
// Feature flags
const USE_RULE_ENGINE_V2 = true;
const ENABLE_PCA = false;
const ENABLE_INFLATION_FORECAST = false;

// ============================================
// ALL INDICATORS
// ============================================
const FRED_SERIES_IDS = [
  // Interest rates & Money-market plumbing
  'DFII10','BAMLH0A0HYM2','BAMLC0A0CM','SOFR','IORB','RPONTTLD','DFEDTARL','DFEDTARU',
  'DFF','DGS3MO','DGS1','DGS2','DGS3','DGS5','DGS7','DGS10','DGS20','DGS30','T10Y3M',
  // Commodities (daily)
  'DCOILWTICO',   // WTI Crude Oil
  'DHHNGSP',      // Henry Hub Natural Gas
  // Indices (daily)
  'SP500',        // S&P 500
  'DJIA',         // Dow Jones
  'NASDAQCOM',    // Nasdaq Composite
  // Economy / Macro — inflation & monetary
  'PCEPILFE',     // Core PCE Price Index
  'PCE',          // Personal Consumption Expenditures (nominal)
  'CES0500000003',// Average Hourly Earnings
  'WM2NS',        // M2 Money Stock
  'PCEPI',            // PCE Price Index (headline inflation)
  'PCETRIM12M159SFRBDAL', // Dallas Fed Trimmed Mean PCE (12M)
  'MEDCPIM158SFRBCLE',    // Cleveland Fed Median CPI (1M Ann)
  'MEDCPIM159SFRBCLE',    // Cleveland Fed Median CPI (12M YoY)
  'TRMMEANCPIM158SFRBCLE', // Cleveland 16% Trimmed Mean CPI (1M Ann)
  'TRMMEANCPIM159SFRBCLE', // Cleveland 16% Trimmed Mean CPI (12M YoY)
  'IR',               // Import Price Index
  // Economy / Macro — activity
  'DPCERAM1M225NBEA', // Real PCE MoM %
  'MARTSMPCSM44X72USS', // Retail Sales Control Group
  'INDPRO',       // Industrial Production Index
  'NEWORDER',     // Core Capital Goods Orders (nondefense, ex-aircraft)
  'PERMIT',       // US Building Permits (SAAR, thousands — leading housing cycle indicator)
  'GDPNOW',       // Atlanta Fed GDPNow
  // Economy / Macro — labour
  'PAYEMS',       // Nonfarm Payrolls (level, compute MoM Δ)
  'UNRATE',       // Unemployment Rate (U-3)
  'U6RATE',       // Broad Unemployment Rate (U-6: incl. part-time for economic reasons & marginally attached)
  'ICSA',         // Initial Jobless Claims (weekly)
  'CCSA',         // Continuing Claims (weekly)
  'AWHMAN',       // Average Weekly Hours (manufacturing)
  'TEMPHELPS',    // Temporary Help Services Employment
  'USPRIV',           // Private Payrolls
  'CES0500000017',    // Aggregate Weekly Payrolls Index (Private)
  'SAHMREALTIME',     // Sahm Rule Recession Indicator
  'AWHAE',            // Aggregate Weekly Hours Index (All, Total Private)
  // Economy / Macro — JOLTS
  'JTSJOL',       // JOLTS Job Openings
  'JTSQUR',       // Quits Rate
  // Economy / Macro — fiscal & financial conditions
  'GFDEBTN',      // Federal Debt: Total Public Debt
  'WALCL',        // Fed Total Assets
  'UMCSENT',      // U of Michigan Consumer Sentiment
  'MMMFFAQ027S',  // Money Market Funds Total Assets
  'BUSLOANS',         // C&I Loans
  'CONSUMER',         // Consumer Loans
  'DRCCLACBS',        // CC Delinquency Rate (Q)
  'DRSFRMACBS',       // Mortgage Delinquency Rate (Q)
  'NFCI',             // Chicago Fed NFCI (W)
  'FYFSGDA188S',      // Fiscal Deficit % GDP (A)
  'FGEXPND',          // Federal Expenditures (Q)
  'FYOINT',           // Federal Interest Expense (A)
  'A091RC1Q027SBEA',  // Government current expenditures: Interest payments (Q)
  'W006RC1Q027SBEA',  // Federal government current receipts (Q)
  'GDP',              // Gross Domestic Product (Q)
  'WTREGEN',          // TGA Balance (W)
  'RRPONTSYD',        // RRP Overnight (D)
  'WRESBAL',          // Bank Reserves (W)
  'CUSR0000SACL1E',   // CPI Core Goods (M)
  'CUSR0000SAH1',     // CPI Housing (M)
  'ULCNFB',           // Unit Labor Cost (Q)
  'OPHNFB',           // Productivity (Q)
  'PPIFIS',             // PPI Final Demand – BLS headline (M)
  'T10YIE',           // 10Y Breakeven Inflation Rate (D)
  'THREEFYTP10',      // Term Premium 10Y Zero Coupon (D, NY Fed ACM)
  'DRTSCILM',         // SLOOS C&I Lending Standards (Large/Mid)
  'DRSDCILM',         // SLOOS C&I Loan Demand (Large/Mid)
  'DRTSCIS',          // SLOOS C&I Lending Standards (Small)
  'T5YIFR',           // 5Y5Y Inflation Forward
  'CORCCACBS',        // Charge-Off Rate on Credit Card Loans
  'DBAA',             // Moody's Seasoned Baa Corporate Bond Yield (D)
  'TDSP'              // Household Debt Service Payments as % of DPI (Q)
];

const RATE_ROWS = [
  // unit:'%'   + bpChanges:true  → current shown as %, changes shown in bp (×100)
  // unit:'bp'  + bpValue:true    → current shown as bp (raw×100), changes in bp
  // unit:'bp'                    → current already in bp (spread_pct gives bp directly)
  { id:'tip_yield_10y_tips', label:'TIP Yield (10Y TIPS)',   series:'DFII10',                          unit:'%',  bpChanges:true },
  { id:'-_hy-ig', label:'(垃圾-优质) 利差 HY-IG',  computed:'spread', a:'BAMLH0A0HYM2', b:'BAMLC0A0CM', unit:'bp', bpValue:true },
  { id:'sofr-iorb', label:'(SOFR-IORB) 利差',       computed:'spread_pct', a:'SOFR', b:'IORB',            unit:'bp' },
  { id:'srf_overnight', label:'美联储 SRF 日用量 (Standing Repo)', series:'RPONTTLD', unit:'$B', absoluteChanges:true },
  { id:'fed_fund_rate', label:'Fed Fund Rate',          series:'DFF',                             unit:'%',  bpChanges:true },
  { id:'fed_path_12m', label:'Fed Fund Futures (12M Path)', computed:'fed_path_12m', unit:'bp' },
  { id:'03m', label:'03M',                    series:'DGS3MO',                          unit:'%',  bpChanges:true },
  { id:'1y', label:'1Y',                     series:'DGS1',                            unit:'%',  bpChanges:true },
  { id:'2y', label:'2Y',                     series:'DGS2',                            unit:'%',  bpChanges:true },
  { id:'3y', label:'3Y',                     series:'DGS3',                            unit:'%',  bpChanges:true },
  { id:'5y', label:'5Y',                     series:'DGS5',                            unit:'%',  bpChanges:true },
  { id:'7y', label:'7Y',                     series:'DGS7',                            unit:'%',  bpChanges:true },
  { id:'10y', label:'10Y',                    series:'DGS10',                           unit:'%',  bpChanges:true },
  { id:'20y', label:'20Y',                    series:'DGS20',                           unit:'%',  bpChanges:true },
  { id:'30y', label:'30Y',                    series:'DGS30',                           unit:'%',  bpChanges:true },
  { id:'03m-10y_spread', label:'03M-10Y Spread',         series:'T10Y3M',                          unit:'bp', bpValue:true },
  { id:'10y_breakeven_inflation', label:'10Y Breakeven Inflation', series:'T10YIE',                          unit:'%',  bpChanges:true },
  { id:'5y5y_inflation_forward', label:'5Y5Y Inflation Forward',   series:'T5YIFR',                          unit:'%',  bpChanges:true },
  { id:'10y_acm_term_premium_model_est', label:'10Y ACM Term Premium (Model Est.)', series:'THREEFYTP10',           unit:'%',  bpChanges:true },
];

const COMMODITY_ROWS = [
  { id:'cl_oil', label:'CL Oil 原油',          series:'DCOILWTICO', yahoo:'CL=F', unit:'$' },
  { id:'ng_gas', label:'NG Gas 天然气',        series:'DHHNGSP',    yahoo:'NG=F', unit:'$' },
  { id:'gc_gold', label:'GC Gold 黄金',                              yahoo:'GC=F', unit:'$' },
  { id:'hg_copper', label:'HG Copper 铜',                              yahoo:'HG=F', unit:'$' },
  { id:'zw_wheat', label:'ZW Wheat 小麦',                             yahoo:'ZW=F', unit:'$' },
  { id:'zs_soybean', label:'ZS Soybean 大豆',                           yahoo:'ZS=F', unit:'$' },
  { id:'baltic_dry_index', label:'Baltic Dry Index',   valuation:'BDI',                    unit:'pt' },
];

const ECONOMY_ROWS = [
  // ── Inflation / Monetary ──────────────────────────────
  { id:'core_pce_yoy', label:'Core PCE 通胀 (YoY)',     series:'PCEPILFE',            unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'pce_yoy', label:'PCE Price 通胀 (YoY)',     series:'PCEPI',                unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'trimmed_pce_yoy', label:'Trimmed Mean PCE 12M',     series:'PCETRIM12M159SFRBDAL', unit:'%',   absoluteChanges:true },
  { id:'import_prices_yoy', label:'Import Prices 进口价格 (YoY)', series:'IR',               unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'nominal_pce_yoy', label:'Nominal PCE 名义消费支出 (YoY)',          series:'PCE',                 unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'avg_hourly_wage_yoy', label:'Avg Hourly Wage (YoY)',   series:'CES0500000003',       unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'m2_yoy', label:'M2 增速 (YoY)',           series:'WM2NS',               unit:'%',   transform:'yoy',     absoluteChanges:true },
  // ── Activity ──────────────────────────────────────────
  { id:'real_pce_mom', label:'Real PCE (MoM)',          series:'DPCERAM1M225NBEA',    unit:'%',   absoluteChanges:true },
  { id:'retail_sales_control_mom', label:'Retail Sales Control (MoM)', series:'MARTSMPCSM44X72USS', unit:'%', absoluteChanges:true },
  { id:'industrial_production_yoy', label:'Industrial Production (YoY)', series:'INDPRO',          unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'core_capex_orders_yoy_nsa', label:'Core Capex Orders (YoY, NSA)', series:'NEWORDER',          unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'building_permits', label:'Building Permits 营建许可 (SAAR)', series:'PERMIT',            unit:'k',   absoluteChanges:true },
  { id:'atlanta_fed_gdpnow', label:'Atlanta Fed GDPNow 亚特兰大联储',                  series:'GDPNOW',              unit:'%',   absoluteChanges:true },
  // ── Labour ────────────────────────────────────────────
  { id:'nfp_mom', label:'Nonfarm Payrolls (MoM Δ)', series:'PAYEMS',             unit:'k',   transform:'mom_abs', absoluteChanges:true },
  { id:'private_payrolls_mom', label:'Private Payrolls 私人部门 (MoM Δ)', series:'USPRIV',      unit:'k',   transform:'mom_abs', absoluteChanges:true },
  { id:'real_income_yoy', label:'Agg Weekly Payrolls 实际总周薪 (YoY)', computed:'real_yoy', a:'CES0500000017', b:'PCEPI', unit:'%', absoluteChanges:true },
  { id:'agg_weekly_hours_yoy', label:'Agg Weekly Hours 总工时 (YoY)', series:'AWHAE',            unit:'%',  transform:'yoy',     absoluteChanges:true },
  { id:'unemployment', label:'Unemployment 失业率',     series:'UNRATE',              unit:'%',   absoluteChanges:true },
  { id:'u6_unemployment', label:'U-6 广义失业率 (含被迫兼职)', series:'U6RATE',       unit:'%',   absoluteChanges:true },
  { id:'u6_u3_spread', label:'(U6−U3) 隐性降级利差',      computed:'spread_pp', a:'U6RATE', b:'UNRATE', unit:'pp', absoluteChanges:true },
  { id:'initial_claims', label:'Initial Claims',          series:'ICSA',                unit:'k',   transform:'÷1000',   absoluteChanges:true },
  { id:'continuing_claims', label:'Continuing Claims',       series:'CCSA',                unit:'k',   transform:'÷1000',   absoluteChanges:true },
  { id:'mfg_pns_avg_weekly_hrs', label:'Mfg P&NS Avg Weekly Hrs', series:'AWHMAN',              unit:'hrs', absoluteChanges:true },
  { id:'temp_help_employment_yoy', label:'Temp Help Employment (YoY)', series:'TEMPHELPS',        unit:'%',   transform:'yoy',     absoluteChanges:true },
  // ── JOLTS ─────────────────────────────────────────────
  { id:'jolts_openings', label:'JOLTS Openings',          series:'JTSJOL',              unit:'M',   transform:'÷1000',   absoluteChanges:true },
  { id:'quits_rate', label:'Quits Rate',              series:'JTSQUR',              unit:'%',   absoluteChanges:true },
  // ── Fiscal / Financial Conditions ─────────────────────
  { id:'gov_debt_yoy', label:'Gov Debt 增速 (YoY)',     series:'GFDEBTN',             unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'fed', label:'Fed 资产负债表',          series:'WALCL',               unit:'T$',  transform:'M→T', absoluteChanges:true },
  { id:'money_market_funds', label:'Money Market Funds 现金', series:'MMMFFAQ027S',         unit:'T$',  transform:'M→T', absoluteChanges:true },
  { id:'bofa_fms_cash', label:'BofA FMS 基金现金水位',   valuation:'BOFA_FMS_CASH',    unit:'%',   absoluteChanges:true },
  { id:'finra_margin_yoy', label:'FINRA 融资杠杆同比 (Margin YoY)', valuation:'FINRA_MARGIN_YOY', unit:'%', absoluteChanges:true },
  { id:'cftc_es_am_net', label:'CFTC 标普期货机构净多 (%OI)', valuation:'CFTC_ES_AM_NET', unit:'%', absoluteChanges:true },
  { id:'cftc_nq_lev_net', label:'CFTC 纳指期货对冲基金净多 (%OI)', valuation:'CFTC_NQ_LEV_NET', unit:'%', absoluteChanges:true },
  { id:'consumer_sentiment', label:'Consumer Sentiment',      series:'UMCSENT',             unit:'' },
];

const MACRO_TRANSMISSION_ROWS = [
  // ── Credit Conditions ──────────────────────────────────
  { id:'ci_loans_yoy', label:'C&I Loans (YoY)',           series:'BUSLOANS',        unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'consumer_loans_yoy', label:'Consumer Loans (YoY)',      series:'CONSUMER',        unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'cc_delinquency_rate', label:'CC Delinquency Rate',       series:'DRCCLACBS',       unit:'%',   absoluteChanges:true },
  { id:'mortgage_delinquency_rate', label:'Mortgage Delinquency Rate', series:'DRSFRMACBS',      unit:'%',   absoluteChanges:true },
  { id:'chicago_fed_nfci', label:'Chicago Fed NFCI',          series:'NFCI',            unit:'',    absoluteChanges:true },
  { id:'sloos_ci_standards', label:'SLOOS C&I Standards', series:'DRTSCILM', unit:'%', absoluteChanges:true, directionGood:'lower', neutralBand:[-5,5], sloosType:'standards' },
  { id:'sloos_ci_demand', label:'SLOOS C&I Demand',    series:'DRSDCILM', unit:'%', absoluteChanges:true, directionGood:'higher', neutralBand:[-5,5], sloosType:'demand' },
  { id:'sloos_small_biz_standards', label:'SLOOS Small Biz Standards', series:'DRTSCIS',  unit:'%', absoluteChanges:true, directionGood:'lower', neutralBand:[-5,5], sloosType:'standards' },
  { id:'charge_offs', label:'Charge-Off Rate', series:'CORCCACBS', unit:'%', absoluteChanges:true },
  // ── Fiscal ─────────────────────────────────────────────
  { id:'fiscal_deficit_gdp', label:'Fiscal Deficit % GDP',      series:'FYFSGDA188S',     unit:'%',   absoluteChanges:true },
  { id:'federal_expenditures_yoy', label:'Federal Expenditures (YoY)',series:'FGEXPND',         unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'federal_interest_exp_gdp', label:'Federal Interest Exp / GDP', computed:'ratio', a:'A091RC1Q027SBEA', b:'GDP', unit:'%', absoluteChanges:true },
  { id:'federal_interest_exp_receipts', label:'Federal Interest Exp / Receipts', computed:'ratio', a:'A091RC1Q027SBEA', b:'W006RC1Q027SBEA', unit:'%', absoluteChanges:true },
  { id:'treasury_net_issuance', label:'Treasury Net Issuance',     valuation:'TREASURY_NET_ISSUANCE', unit:'$B', absoluteChanges:true },
  // ── Liquidity ───────────────────────────────────────────
  { id:'tga_balance', label:'TGA Balance',               series:'WTREGEN',         unit:'$B',  transform:'÷1000',   absoluteChanges:true },
  { id:'rrp_overnight', label:'RRP Overnight',             series:'RRPONTSYD',       unit:'$B',  absoluteChanges:true },
  { id:'srf_overnight', label:'SRF Standing Repo (常备回购)', series:'RPONTTLD',     unit:'$B',  absoluteChanges:true },
  { id:'bank_reserves', label:'Bank Reserves',             series:'WRESBAL',         unit:'$B',  transform:'÷1000',   absoluteChanges:true },
  // ── Inflation Breakdown ─────────────────────────────────
  { id:'ppi_final_demand_yoy', label:'PPI Final Demand (YoY)',    series:'PPIFIS',          unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'cpi_core_goods_yoy', label:'CPI Core Goods (YoY)',      series:'CUSR0000SACL1E',  unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'cpi_housing_yoy', label:'CPI Housing (YoY)',         series:'CUSR0000SAH1',    unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'unit_labor_cost_yoy', label:'Unit Labor Cost (YoY)',     series:'ULCNFB',          unit:'%',   transform:'yoy',     absoluteChanges:true },
  { id:'productivity_yoy', label:'Productivity (YoY)',        series:'OPHNFB',          unit:'%',   transform:'yoy',     absoluteChanges:true },
];

const STOCK_GROUPS = [
  { name:'主要指数 Major Indices', items:[
    { id: 'dow_jones', label:'Dow Jones', series:'DJIA', yahoo:'^DJI' },
    { id: 'sp500', label:'S&P 500', series:'SP500', yahoo:'^GSPC' },
    { id: 'VIX', label:'VIX', yahoo:'^VIX' },
    { id: 'nasdaq', label:'Nasdaq', series:'NASDAQCOM', yahoo:'^IXIC' },
    { id: 'russell2000', label:'Russell 2000', yahoo:'^RUT' },
  ]},
  { name:'💻 信息技术 Info Tech', items:[
    { label:'XLK 科技股', yahoo:'XLK' },
    { label:'SOXX 半导体', yahoo:'SOXX' },
    { label:'IGV 软件股', yahoo:'IGV' },
    { label:'MAGS 7巨头', yahoo:'MAGS' },
  ]},
  { name:'🏥 医疗健康 Health Care', items:[
    { label:'XLV 医疗保健', yahoo:'XLV' },
    { label:'IBB 生物科技', yahoo:'IBB' },
  ]},
  { name:'🛒 消费 Consumer', items:[
    { label:'XLY 非必需消费', yahoo:'XLY' },
    { label:'XRT 零售', yahoo:'XRT' },
    { label:'XLP 必需消费', yahoo:'XLP' },
  ]},
  { name:'⚡ 能源 Energy', items:[
    { label:'XLE 石油天然气', yahoo:'XLE' },
    { label:'ICLN 清洁能源', yahoo:'ICLN' },
  ]},
  { name:'🏗️ 原材料 & 房产 Materials & REITs', items:[
    { label:'XLB 原材料', yahoo:'XLB' },
    { label:'GDX 黄金矿业', yahoo:'GDX' },
    { label:'XLRE 房产信托', yahoo:'XLRE' },
  ]},
  { name:'🏦 金融银行 Financials & Banks', items:[
    { label:'XLF 金融股', yahoo:'XLF' },
    { label:'KRE 区域银行', yahoo:'KRE' },
    { label:'KBE 银行业', yahoo:'KBE' },
  ]},
];

const LUXURY_EQUITY_SYMS = ['MC.PA', 'RMS.PA', 'CFR.SW', 'KER.PA', 'RACE'];

const LUXURY_GROUPS = [
  { name:'📊 一、奢侈品整体大盘（先看这两行了解全局）', items:[
    { id:'lux_composite', label:'奢侈品总指数（LV + 爱马仕 + 法拉利 + 卡地亚 + Gucci · 1985起41年）', computed:'lux_composite', unit:'pt' },
    { id:'lux_kshape',    label:'富人 vs 中产差距（爱马仕 ÷ Gucci · 1993起33年，越高=越分化）',       computed:'lux_kshape',    unit:'x' },
  ]},
  { name:'⌚ 二、二手名表真实成交行情（看富豪和中产愿不愿意加价买表）', items:[
    { id:'lux_bobs_daytona',    label:'劳力士迪通拿 Daytona 成交价（2011起15年 · 最火硬通货 · 美元月度）', valuation:'LUX_BOBS_DAYTONA',    unit:'$' },
    { id:'lux_bobs_rolex',      label:'劳力士全系成交均价（2011起15年 · 市场总风向标 · 美元月度）',       valuation:'LUX_BOBS_ROLEX',      unit:'$' },
    { id:'lux_bobs_submariner', label:'劳力士水鬼 Submariner 成交价（2011起15年 · 最经典热门表 · 美元月度）', valuation:'LUX_BOBS_SUBMARINER', unit:'$' },
    { id:'lux_cp_market',       label:'全球二手名表总指数（143款热门表 · 2019起8年日更 · 基准1000）',     valuation:'LUX_CP_MARKET',       unit:'pt' },
    { id:'lux_cp_patek',        label:'百达翡丽二手指数（最贵顶级表，看超级富豪 · 2019起8年日更）',       valuation:'LUX_CP_PATEK',        unit:'pt' },
    { id:'lux_cp_ap',           label:'爱彼二手指数（皇家橡树顶级表，看超级富豪 · 2019起8年日更）',       valuation:'LUX_CP_AP',           unit:'pt' },
    { id:'lux_cp_rolex',        label:'劳力士二手指数（全品牌日更走势 · 2019起8年日更）',                 valuation:'LUX_CP_ROLEX',        unit:'pt' },
    { id:'lux_cp_cartier',      label:'卡地亚二手指数（珠宝名表风向标 · 2019起8年日更）',                 valuation:'LUX_CP_CARTIER',      unit:'pt' },
    { id:'lux_cp_omega',        label:'欧米茄二手指数（几千美元入门名表，看中产 · 2019起8年日更）',       valuation:'LUX_CP_OMEGA',        unit:'pt' },
  ]},
  { name:'📦 三、真实卖表数据（瑞士官方海关出口 · 1988起38年）', items:[
    { id:'lux_swiss_watch_yoy', label:'瑞士手表出口涨跌幅（比去年同月 · 1989起37年 · 瑞士海关官方）',     valuation:'LUX_SWISS_WATCH_YOY', unit:'%', absoluteChanges:true },
    { id:'lux_swiss_watch_ttm', label:'瑞士手表近12个月累计出口额（1988起38年 · 十亿瑞郎 · 无季节波动）', valuation:'LUX_SWISS_WATCH_TTM', unit:'CHF B' },
  ]},
  { name:'🏢 四、五大奢侈品公司股价（代表不同价位消费）', items:[
    { id:'lux_lvmh',      label:'LVMH 集团（LV / Dior / Tiffany · 龙头 · 1985起41年）',     yahoo:'MC.PA',  unit:'€' },
    { id:'lux_hermes',    label:'爱马仕 Hermès（柏金包 · 超富专属 · 1993上市起33年）',       yahoo:'RMS.PA', unit:'€' },
    { id:'lux_ferrari',   label:'法拉利 Ferrari（顶级超跑 · 2015上市起11年）',               yahoo:'RACE',   unit:'$' },
    { id:'lux_richemont', label:'历峰集团 Richemont（卡地亚 / 梵克雅宝 · 1988上市起38年）',  yahoo:'CFR.SW', unit:'CHF' },
    { id:'lux_kering',    label:'开云集团 Kering（Gucci / YSL · 经济差先跌 · 1985起41年）', yahoo:'KER.PA', unit:'€' },
  ]},
];

const AI_CREDIT_GROUPS = [
  { name:'📊 一、AI 信用风险总览（越高=债市越担心违约 · 日更）', items:[
    { id:'aic_cds_ai_avg', label:'AI 七巨头 5年违约保险均价（甲骨文/英伟达/Meta/微软等 · DTCC 日更）', valuation:'AIC_CDS_AI_AVG', unit:'bp' },
    { id:'aic_spr_ai_avg', label:'AI 七巨头债券风险加点均价（比同期美国国债多给多少息 · 2021起）',        valuation:'AIC_SPR_AI_AVG', unit:'bp' },
    { id:'aic_cds_cdx_ig', label:'大盘参照：北美优质大公司 5年违约保险 CDX IG（市场正常水位）',            valuation:'AIC_CDS_CDX_IG', unit:'bp' },
    { id:'aic_cds_cdx_hy', label:'大盘参照：北美高危垃圾债 5年违约保险 CDX HY（市场高危水位）',            valuation:'AIC_CDS_CDX_HY', unit:'bp' },
  ]},
  { name:'🛡️ 二、AI 公司 5 年违约保险 CDS（买1万保违约每年交多少保费，100bp=1% · DTCC 官方日更）', items:[
    { id:'aic_cds_coreweave', label:'CoreWeave 5Y CDS（AI 算力云 · 最高危违约警报）',            valuation:'AIC_CDS_COREWEAVE', unit:'bp' },
    { id:'aic_cds_softbank',  label:'软银 SoftBank 5Y CDS（Stargate / OpenAI 大金主 · 高杠杆）', valuation:'AIC_CDS_SOFTBANK',  unit:'bp' },
    { id:'aic_cds_oracle',    label:'甲骨文 Oracle 5Y CDS（华尔街 AI 举债第一风向标）',           valuation:'AIC_CDS_ORACLE',    unit:'bp' },
    { id:'aic_cds_broadcom',  label:'博通 Broadcom 5Y CDS（AI 定制芯片龙头）',                   valuation:'AIC_CDS_BROADCOM',  unit:'bp' },
    { id:'aic_cds_intel',     label:'英特尔 Intel 5Y CDS（传统芯片转型信用压力）',               valuation:'AIC_CDS_INTEL',     unit:'bp' },
    { id:'aic_cds_amd',       label:'AMD 5Y CDS（AI 芯片第二梯队）',                             valuation:'AIC_CDS_AMD',       unit:'bp' },
    { id:'aic_cds_nvidia',    label:'英伟达 NVIDIA 5Y CDS（芯片霸主，看客户循环融资担忧）',       valuation:'AIC_CDS_NVIDIA',    unit:'bp' },
    { id:'aic_cds_meta',      label:'Meta 5Y CDS（AI 巨额烧钱建机房）',                          valuation:'AIC_CDS_META',      unit:'bp' },
    { id:'aic_cds_amazon',    label:'亚马逊 Amazon 5Y CDS（AWS 算力云巨头）',                    valuation:'AIC_CDS_AMAZON',    unit:'bp' },
    { id:'aic_cds_alphabet',  label:'谷歌 Alphabet 5Y CDS（谷歌云 + TPU）',                      valuation:'AIC_CDS_ALPHABET',  unit:'bp' },
    { id:'aic_cds_dell',      label:'戴尔 Dell 5Y CDS（AI 服务器龙头）',                         valuation:'AIC_CDS_DELL',      unit:'bp' },
    { id:'aic_cds_microsoft', label:'微软 Microsoft 5Y CDS（AAA 级最稳科技标杆）',               valuation:'AIC_CDS_MICROSOFT', unit:'bp' },
  ]},
  { name:'💵 三、AI 公司美元债到期收益率（现在买它家 5–10 年债券能拿多少年息 · 日更，变动单位 bp）', items:[
    { id:'aic_bond_coreweave', label:'CoreWeave 2031 美元债年息（票息 9.00% · 高危垃圾债）',      valuation:'AIC_BOND_COREWEAVE', unit:'%', bpChanges:true },
    { id:'aic_bond_softbank',  label:'软银 2031 美元债年息（票息 5.25% · 2021起5年）',            valuation:'AIC_BOND_SOFTBANK',  unit:'%', bpChanges:true },
    { id:'aic_bond_oracle',    label:'甲骨文 2031 美元债年息（票息 2.875% · 2021起5年）',         valuation:'AIC_BOND_ORACLE',    unit:'%', bpChanges:true },
    { id:'aic_bond_intel',     label:'英特尔 2032 美元债年息（票息 4.15% · 2022起4年）',          valuation:'AIC_BOND_INTEL',     unit:'%', bpChanges:true },
    { id:'aic_bond_dell',      label:'戴尔 2030 美元债年息（票息 6.20% · 2022起4年）',            valuation:'AIC_BOND_DELL',      unit:'%', bpChanges:true },
    { id:'aic_bond_meta',      label:'Meta 2033 美元债年息（票息 4.95% · 2023起3年）',            valuation:'AIC_BOND_META',      unit:'%', bpChanges:true },
    { id:'aic_bond_broadcom',  label:'博通 2030 美元债年息（票息 5.00% · 2024起）',               valuation:'AIC_BOND_BROADCOM',  unit:'%', bpChanges:true },
    { id:'aic_bond_amd',       label:'AMD 2032 美元债年息（票息 3.924% · 2022起4年）',            valuation:'AIC_BOND_AMD',       unit:'%', bpChanges:true },
    { id:'aic_bond_nvidia',    label:'英伟达 2031 美元债年息（票息 2.00% · 2021起5年）',          valuation:'AIC_BOND_NVIDIA',    unit:'%', bpChanges:true },
    { id:'aic_bond_amazon',    label:'亚马逊 2031 美元债年息（票息 2.10% · 2021起5年）',          valuation:'AIC_BOND_AMAZON',    unit:'%', bpChanges:true },
    { id:'aic_bond_microsoft', label:'微软 2036 美元债年息（票息 3.45% · 2016起10年）',           valuation:'AIC_BOND_MICROSOFT', unit:'%', bpChanges:true },
    { id:'aic_bond_alphabet',  label:'谷歌 2030 美元债年息（票息 1.10% · 2020起6年）',            valuation:'AIC_BOND_ALPHABET',  unit:'%', bpChanges:true },
  ]},
  { name:'📏 四、AI 公司债券风险加点（比同期美国国债多付多少息 · 剔除美联储利率干扰，纯看公司风险）', items:[
    { id:'aic_spr_coreweave', label:'CoreWeave 债 vs 美债利差（高危）',    valuation:'AIC_SPR_COREWEAVE', unit:'bp' },
    { id:'aic_spr_softbank',  label:'软银债 vs 美债利差（高杠杆）',         valuation:'AIC_SPR_SOFTBANK',  unit:'bp' },
    { id:'aic_spr_oracle',    label:'甲骨文债 vs 美债利差（AI举债警报）',   valuation:'AIC_SPR_ORACLE',    unit:'bp' },
    { id:'aic_spr_intel',     label:'英特尔债 vs 美债利差',                 valuation:'AIC_SPR_INTEL',     unit:'bp' },
    { id:'aic_spr_dell',      label:'戴尔债 vs 美债利差',                   valuation:'AIC_SPR_DELL',      unit:'bp' },
    { id:'aic_spr_meta',      label:'Meta 债 vs 美债利差',                  valuation:'AIC_SPR_META',      unit:'bp' },
    { id:'aic_spr_broadcom',  label:'博通债 vs 美债利差',                   valuation:'AIC_SPR_BROADCOM',  unit:'bp' },
    { id:'aic_spr_amd',       label:'AMD 债 vs 美债利差',                   valuation:'AIC_SPR_AMD',       unit:'bp' },
    { id:'aic_spr_nvidia',    label:'英伟达债 vs 美债利差',                 valuation:'AIC_SPR_NVIDIA',    unit:'bp' },
    { id:'aic_spr_amazon',    label:'亚马逊债 vs 美债利差',                 valuation:'AIC_SPR_AMAZON',    unit:'bp' },
    { id:'aic_spr_alphabet',  label:'谷歌债 vs 美债利差',                   valuation:'AIC_SPR_ALPHABET',  unit:'bp' },
    { id:'aic_spr_microsoft', label:'微软债 vs 美债利差（AAA最稳）',        valuation:'AIC_SPR_MICROSOFT', unit:'bp' },
  ]},
];

const CTA_ETF_UPDATE_SYMBOLS = ['SPY', 'QQQ', 'IWM', 'IEF', 'USO', 'GLD'];

// World overview tickers (global indices, USD, JPY, equity vol term structure)
const WORLD_YAHOO_SYMBOLS = [
  '^STOXX',     // Euro Stoxx 600
  '^N225',      // Nikkei 225
  '000001.SS',  // Shanghai Composite
  'DX-Y.NYB',   // US Dollar Index (DXY)
  'JPY=X',      // USD/JPY
  '^VIX3M',     // CBOE 3-Month Volatility Index (for VIX / VIX3M term structure)
];

function allYahooSymbols() {
  const s = new Set();
  for (const r of RATE_ROWS) { if (r.yahoo) s.add(r.yahoo); }
  for (const r of COMMODITY_ROWS) { if (r.yahoo) s.add(r.yahoo); }
  for (const g of STOCK_GROUPS) { for (const i of g.items) { if (i.yahoo) s.add(i.yahoo); } }
  for (const g of LUXURY_GROUPS) { for (const i of g.items) { if (i.yahoo) s.add(i.yahoo); } }
  for (const sym of CTA_ETF_UPDATE_SYMBOLS) s.add(sym);
  for (const sym of WORLD_YAHOO_SYMBOLS) s.add(sym);
  return [...s];
}

// ============================================
// STATE
// ============================================
const store = { fred: {}, yahoo: {}, valuation: {} };
let dlStatus = { state:'idle', progress:0, total:0, msg:'' };

// ============================================
// HELPERS
// ============================================
const sleep = ms => new Promise(r => setTimeout(r, ms));
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }

function httpsGet(reqUrl, hdrs = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const req = https.get(reqUrl, {
      headers: {
        'User-Agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept':'application/json,text/plain,*/*',
        ...hdrs,
      },
      timeout,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

// ============================================
// YAHOO AUTH
// ============================================
let yCookies = '', yCrumb = '';

async function getYahooAuth() {
  try {
    const r1 = await httpsGet('https://fc.yahoo.com', {}, 5000).catch(() => ({ headers: {} }));
    const cookies = (r1.headers?.['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
    if (cookies) yCookies = cookies;
    if (!yCookies) return;
    const r2 = await httpsGet('https://query2.finance.yahoo.com/v1/test/getcrumb', { Cookie: yCookies }, 5000);
    const txt = r2.body.toString();
    if (r2.status === 200 && txt && !txt.includes('Too Many') && !txt.includes('<!')) {
      yCrumb = txt.trim();
      console.log('  🍪 Yahoo auth OK');
    }
  } catch(e) { console.log('  ⚠️  Yahoo auth failed:', e.message); }
}

// ============================================
// FRED FETCH
// ============================================
async function fetchFred(seriesId, startDate) {
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${seriesId}&api_key=${FRED_KEY}&file_type=json&observation_start=${startDate}&sort_order=asc`;
  const r = await httpsGet(url);
  if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
  const d = JSON.parse(r.body.toString());
  if (d.error_message) throw new Error(d.error_message);
  return (d.observations || []).filter(o => o.value !== '.').map(o => [o.date, parseFloat(o.value)]);
}

// ============================================
// YAHOO FETCH (via Python subprocess — bypasses Node.js TLS block)
// ============================================
const PYTHON_BIN = fs.existsSync('/Library/Frameworks/Python.framework/Versions/3.11/bin/python3')
  ? '/Library/Frameworks/Python.framework/Versions/3.11/bin/python3'
  : 'python3';
const FETCH_YAHOO_PY = path.join(__dirname, 'fetch_yahoo.py');

function fetchYahoo(symbol, range = '5d') {
  return new Promise((resolve, reject) => {
    execFile(PYTHON_BIN, [FETCH_YAHOO_PY, symbol, range], { timeout: 20000 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(err.message || stderr));
      try {
        const result = JSON.parse(stdout.trim());
        if (!result.ok) {
          if (result.error && result.error.includes('429')) return reject(new Error('RATE_LIMITED'));
          return reject(new Error(result.error || 'unknown'));
        }
        resolve(result.data);
      } catch(e) {
        reject(new Error('parse: ' + e.message));
      }
    });
  });
}

// ============================================
// DISK I/O
// ============================================
function safeName(id) { return id.replace(/[^a-zA-Z0-9._=-]/g, '_'); }

// Compatibility layer: validated Yahoo downloader may store rich OHLC objects,
// while the main macro dashboard expects numeric [date, value] series.
// Keep CTA ETF proxies on adjusted close; keep displayed indices/futures on regular close.
const CTA_ADJ_CLOSE_SYMBOLS = new Set(CTA_ETF_UPDATE_SYMBOLS);
function yahooNumericValue(symbol, raw) {
  if (Number.isFinite(raw)) return raw;
  if (!raw || typeof raw !== 'object') return null;
  if (CTA_ADJ_CLOSE_SYMBOLS.has(symbol) && Number.isFinite(raw.adjClose)) return raw.adjClose;
  if (Number.isFinite(raw.close)) return raw.close;
  if (Number.isFinite(raw.adjClose)) return raw.adjClose;
  return null;
}
function normalizeYahooSeries(symbol, values) {
  if (!Array.isArray(values)) return [];
  const out = [];
  for (const row of values) {
    let date = null;
    let raw = null;
    if (Array.isArray(row)) {
      date = row[0];
      raw = row[1];
    } else if (row && typeof row === 'object') {
      date = row.date;
      raw = row;
    }
    const value = yahooNumericValue(symbol, raw);
    if (typeof date === 'string' && Number.isFinite(value)) out.push([date, value]);
  }
  return out;
}

function saveFile(type, id, values) {
  // Save JSON cache
  const dir = type === 'fred' ? FRED_DIR : YAHOO_DIR;
  ensureDir(dir);
  fs.writeFileSync(path.join(dir, safeName(id) + '.json'), JSON.stringify({ id, updated: new Date().toISOString(), values }));
  // Save CSV
  saveCsv(type, id, values);
}

function saveCsv(type, id, values) {
  const dir = type === 'fred' ? CSV_FRED : CSV_YAHOO;
  ensureDir(dir);
  const header = 'Date,Value';
  const rows = values.map(v => `${v[0]},${v[1]}`);
  fs.writeFileSync(path.join(dir, safeName(id) + '.csv'), header + '\n' + rows.join('\n') + '\n');
}

const VALUATION_CUTOFF = '1973-01-01'; // Only use modern post-Bretton Woods era data

function loadAllFromDisk() {
  let count = 0;
  [['fred', FRED_DIR], ['yahoo', YAHOO_DIR], ['valuation', VALUATION_DIR]].forEach(([type, dir]) => {
    if (!fs.existsSync(dir)) return;
    fs.readdirSync(dir).filter(f => f.endsWith('.json')).forEach(f => {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(dir, f)));
        const key = d.id || d.symbol;
        let vals = d.values;
        if (!vals || !key) return;
        
        // Yahoo may be either legacy numeric rows or validated rich OHLC objects.
        // Normalize to numbers before exposing the series to the macro dashboard.
        if (type === 'yahoo') {
          vals = normalizeYahooSeries(key, vals);
        } else if (vals.length > 0 && !Array.isArray(vals[0])) {
          vals = vals.map(v => [v.date, v]);
        }
        
        // Clip valuation data to post-1973
        if (type === 'valuation') vals = vals.filter(v => v[0] >= VALUATION_CUTOFF);
        if (process.env.TEST_DATE) vals = vals.filter(v => v[0] <= process.env.TEST_DATE);
        store[type][key] = vals;
        count++;
      } catch(e) { /* skip bad files */ }
    });
  });
  return count;
}

// ============================================
// FULL DOWNLOAD
// ============================================
async function downloadAll() {
  const yahooSyms = allYahooSymbols();
  const total = FRED_SERIES_IDS.length + yahooSyms.length;
  dlStatus = { state:'downloading', progress:0, total, msg:'Starting...' };

  // Full history from inception
  const startStr = '1900-01-01';

  // FRED
  console.log('\n  📊 Downloading FRED data...');
  for (let i = 0; i < FRED_SERIES_IDS.length; i++) {
    const id = FRED_SERIES_IDS[i];
    dlStatus.progress = i; dlStatus.msg = `FRED: ${id}`;
    if (store.fred[id] && store.fred[id].length > 0) { console.log(`  ⏭️  FRED ${id}: cached (${store.fred[id].length} obs)`); continue; }
    try {
      const vals = await fetchFred(id, startStr);
      store.fred[id] = vals;
      saveFile('fred', id, vals);
      console.log(`  ✅ FRED ${id}: ${vals.length} obs`);
    } catch(e) { console.log(`  ❌ FRED ${id}: ${e.message}`); }
    await sleep(200);
  }

  // Yahoo: server does NOT fetch from Yahoo API.
  // Use 'node download_yahoo.js' separately, then restart server.
  // Server only loads Yahoo data from disk files in data/yahoo/
  const yLoaded = Object.keys(store.yahoo).length;
  if (yLoaded > 0) {
    console.log(`\n  📈 Yahoo: ${yLoaded}/${yahooSyms.length} loaded from disk cache`);
  } else {
    console.log('\n  📈 Yahoo: no data cached yet. Run: node download_yahoo.js');
  }

  dlStatus = { state:'ready', progress:total, total, msg:'Done' };
  console.log(`\n  ✅ Ready! (FRED: ${Object.keys(store.fred).length}, Yahoo: ${yLoaded}/${yahooSyms.length})\n`);
}

// ============================================
// INCREMENTAL UPDATE (only recent data)
// ============================================
// FED FUNDS FUTURES PATH
// ============================================
async function updateFedPath() {
  console.log('  📈 Updating Fed Funds Futures path...');
  const monthCodes = ['F', 'G', 'H', 'J', 'K', 'M', 'N', 'Q', 'U', 'V', 'X', 'Z'];
  const d = new Date();
  let m = d.getUTCMonth(); 
  let y = d.getUTCFullYear() % 100;
  
  const pathData = [];
  for (let i = 0; i < 18; i++) {
    const symbol = `ZQ${monthCodes[m]}${y}.CBT`;
    const label = `${d.getUTCFullYear()}-${String(m+1).padStart(2,'0')}`;
    try {
      const data = await fetchYahoo(symbol, '1d');
      if (data && data.length > 0) {
        const price = data[data.length - 1][1];
        const rate = 100 - price;
        pathData.push({ month: label, rate: rate, price: price });
      }
    } catch(e) {
      console.log(`  ⚠️  Failed to fetch ${symbol}: ${e.message}`);
    }
    // Random delay 1-2 seconds between requests
    await sleep(1000 + Math.random() * 1000);
    
    m++;
    if (m > 11) {
      m = 0;
      y++;
      d.setUTCFullYear(d.getUTCFullYear() + 1);
    }
  }
  if (pathData.length > 0) {
    const today = new Date().toISOString().slice(0,10);
    const history = store.valuation['FED_PATH_HISTORY'] || [];
    // Replace if same date exists, else append
    const idx = history.findIndex(h => h[0] === today);
    if (idx >= 0) {
      history[idx][1] = pathData;
    } else {
      history.push([today, pathData]);
    }
    store.valuation['FED_PATH_HISTORY'] = history;
    
    ensureDir(VALUATION_DIR);
    fs.writeFileSync(path.join(VALUATION_DIR, 'FED_PATH_HISTORY.json'), JSON.stringify({ id: 'FED_PATH_HISTORY', updated: new Date().toISOString(), values: history }));
    console.log(`  ✅ Saved FED_PATH_HISTORY with ${pathData.length} months for ${today} (total ${history.length} days)`);
  }
}

// ============================================
// FOMC SUMMARY OF ECONOMIC PROJECTIONS (SEP) + SHILLER VALUATION + INFLATION FORECAST
// ============================================
async function updateSepPath() {
  console.log('  📈 Updating FOMC SEP Dot Plot, Core PCE & Revisions...');
  return new Promise((resolve) => {
    execFile(PYTHON_BIN, [path.join(__dirname, 'update_valuation_and_sep.py'), '--mode', 'sep'], { timeout: 60000 }, (err, stdout) => {
      try {
        if (err) throw err;
        const res = JSON.parse((stdout || '').trim());
        if (res?.sep?.ok) {
          for (const key of ['SEP_HISTORY', 'SEP_CORE_PCE_HISTORY']) {
            const p = path.join(VALUATION_DIR, `${key}.json`);
            if (fs.existsSync(p)) {
              const d = JSON.parse(fs.readFileSync(p, 'utf8'));
              if (d && Array.isArray(d.values)) store.valuation[key] = d.values;
            }
          }
          store._releases = null; // refresh /api/releases SEP dates & revisions
          console.log(`  ✅ SEP synced: ${res.sep.sepRateCount} rate / ${res.sep.sepPceCount} PCE / ${res.sep.sepRevCount} revisions (latest ${res.sep.sepRateLast})`);
        } else if (res?.sep?.error) {
          throw new Error(res.sep.error);
        }
      } catch (e) {
        console.log(`  ⚠️  Failed to update SEP data: ${e.message}`);
      }
      resolve();
    });
  });
}

async function updateShillerValuation() {
  console.log('  📈 Updating Shiller CAPE & S&P 500 PE / EPS / Yields...');
  return new Promise((resolve) => {
    execFile(PYTHON_BIN, [path.join(__dirname, 'update_valuation_and_sep.py'), '--mode', 'shiller'], { timeout: 90000 }, (err, stdout) => {
      try {
        if (err) throw err;
        const res = JSON.parse((stdout || '').trim());
        if (res?.shiller?.ok) {
          for (const key of ['SHILLER_CAPE', 'SP500_PE', 'SP500_EPS', 'SP500_EARN_YIELD', 'SP500_DIV_YIELD', 'SP500_EPS_GROWTH']) {
            const p = path.join(VALUATION_DIR, `${key}.json`);
            if (fs.existsSync(p)) {
              const d = JSON.parse(fs.readFileSync(p, 'utf8'));
              if (d && Array.isArray(d.values)) store.valuation[key] = d.values.filter(v => v[0] >= VALUATION_CUTOFF);
            }
          }
          console.log(`  ✅ Shiller Valuation synced: CAPE ${res.shiller.cape?.lastDate}=${res.shiller.cape?.lastValue}, PE ${res.shiller.pe?.lastDate}=${res.shiller.pe?.lastValue}`);
        } else if (res?.shiller?.error) {
          throw new Error(res.shiller.error);
        }
      } catch (e) {
        console.log(`  ⚠️  Shiller valuation update failed: ${e.message}`);
      }
      resolve();
    });
  });
}

async function updateInflationForecast() {
  console.log('  📐 Re-running Core PCE 3M Inflation Forecast Ensemble...');
  return new Promise((resolve) => {
    execFile(PYTHON_BIN, [path.join(__dirname, 'inflation_forecast.py')], { timeout: 90000 }, (err) => {
      if (err) console.log(`  ⚠️  Inflation forecast update failed: ${err.message}`);
      else console.log('  ✅ Inflation forecast updated');
      resolve();
    });
  });
}

async function updateSectorEps() {
  console.log('  📊 Updating Yardeni S&P 500 Sector Operating EPS (Fig 11)...');
  return new Promise((resolve) => {
    execFile(PYTHON_BIN, [path.join(__dirname, 'scripts', 'sector_eps', 'update_yardeni_auto.py')], { timeout: 90000 }, (err, stdout) => {
      try {
        if (err) throw err;
        const res = JSON.parse((stdout || '').trim());
        if (res && res.ok) {
          console.log(`  ✅ Yardeni Sector EPS synced: ${res.quarter} (added ${res.added}, revised ${res.revised}, total ${res.totalRows})`);
        } else {
          throw new Error(res?.error || 'unknown error');
        }
      } catch (e) {
        console.log(`  ⚠️  Yardeni Sector EPS update failed: ${e.message}`);
      }
      resolve();
    });
  });
}

// ============================================
// BOFA GLOBAL FUND MANAGER SURVEY CASH LEVEL (%)
// ============================================
async function updateBofaFmsCash() {
  console.log('  📈 Updating BofA FMS Cash Level...');
  return new Promise((resolve) => {
    execFile(PYTHON_BIN, [path.join(__dirname, 'update_bofa_fms_cash.py')], { timeout: 25000 }, (err, stdout) => {
      try {
        if (err) throw err;
        const res = JSON.parse((stdout || '').trim());
        if (res && res.ok) {
          const d = JSON.parse(fs.readFileSync(path.join(VALUATION_DIR, 'BOFA_FMS_CASH.json'), 'utf8'));
          if (d && Array.isArray(d.values)) {
            store.valuation['BOFA_FMS_CASH'] = d.values.filter(v => v[0] >= VALUATION_CUTOFF);
            console.log(`  ✅ BofA FMS Cash Level: ${res.points} months (latest ${res.lastDate}: ${res.lastValue}%)`);
          }
        }
      } catch (e) {
        console.log(`  ⚠️  BofA FMS Cash update failed: ${e.message}`);
      }
      resolve();
    });
  });
}

// ============================================
// FINRA MARGIN DEBT & CFTC FUTURES POSITIONING
// ============================================
async function updateFinraAndCftc() {
  console.log('  📈 Updating FINRA Margin Debt & CFTC Futures Positioning...');
  return new Promise((resolve) => {
    execFile(PYTHON_BIN, [path.join(__dirname, 'update_finra_cftc.py')], { timeout: 35000 }, (err, stdout) => {
      try {
        if (err) throw err;
        const res = JSON.parse((stdout || '').trim());
        if (res && res.ok) {
          for (const key of ['FINRA_MARGIN_YOY', 'FINRA_MARGIN_DEBT', 'CFTC_ES_AM_NET', 'CFTC_NQ_LEV_NET']) {
            const p = path.join(VALUATION_DIR, `${key}.json`);
            if (fs.existsSync(p)) {
              const d = JSON.parse(fs.readFileSync(p, 'utf8'));
              if (d && Array.isArray(d.values)) {
                store.valuation[key] = d.values.filter(v => v[0] >= VALUATION_CUTOFF);
              }
            }
          }
          console.log(`  ✅ FINRA & CFTC updated (FINRA YoY: ${res.finra?.lastYoY}%, CFTC ES AM: ${res.cftc_es_am?.lastNetOI}%, NQ Lev: ${res.cftc_nq_lev?.lastNetOI}%)`);
        }
      } catch (e) {
        console.log(`  ⚠️  FINRA/CFTC update failed: ${e.message}`);
      }
      resolve();
    });
  });
}

// ============================================
// LUXURY MARKET INDICES (CHRONO24 CHRONOPULSE + BOB'S WATCHES + BAZG SWISS WATCH EXPORTS)
// ============================================
async function updateLuxuryIndices() {
  console.log('  💎 Updating Luxury Watch & Swiss Export Indices...');
  return new Promise((resolve) => {
    execFile(PYTHON_BIN, [path.join(__dirname, 'update_luxury_indices.py')], { timeout: 90000 }, (err, stdout) => {
      try {
        if (err) throw err;
        const res = JSON.parse((stdout || '').trim());
        if (res && res.ok) {
          for (const key of [
            'LUX_CP_MARKET', 'LUX_CP_PATEK', 'LUX_CP_AP', 'LUX_CP_ROLEX', 'LUX_CP_CARTIER', 'LUX_CP_OMEGA',
            'LUX_BOBS_DAYTONA', 'LUX_BOBS_ROLEX', 'LUX_BOBS_SUBMARINER',
            'LUX_SWISS_WATCH_EXPORTS', 'LUX_SWISS_WATCH_TTM', 'LUX_SWISS_WATCH_YOY',
          ]) {
            const p = path.join(VALUATION_DIR, `${key}.json`);
            if (fs.existsSync(p)) {
              const d = JSON.parse(fs.readFileSync(p, 'utf8'));
              if (d && Array.isArray(d.values)) {
                store.valuation[key] = d.values.filter(v => v[0] >= VALUATION_CUTOFF);
              }
            }
          }
          const cpm = res.chronopulse?.LUX_CP_MARKET;
          const bazg = res.bazg_swiss_watches;
          console.log(`  ✅ Luxury Indices updated (ChronoPulse: ${cpm?.lastValue} pt, BAZG Swiss Watch YoY: ${bazg?.lastYoY}% [${bazg?.lastDate}])`);
        }
      } catch (e) {
        console.log(`  ⚠️  Luxury indices update failed: ${e.message}`);
      }
      resolve();
    });
  });
}

// ============================================
// AI CREDIT: CORPORATE BOND YIELDS/SPREADS (MARKETS INSIDER) + 5Y CDS (DTCC SEC/CFTC)
// ============================================
async function updateAiCredit() {
  console.log('  🤖 Updating AI Corporate Bonds & DTCC 5Y CDS...');
  return new Promise((resolve) => {
    execFile(PYTHON_BIN, [path.join(__dirname, 'update_ai_credit.py')], { timeout: 120000 }, (err, stdout) => {
      try {
        if (err) throw err;
        const res = JSON.parse((stdout || '').trim());
        if (res && res.ok) {
          for (const g of AI_CREDIT_GROUPS) {
            for (const item of g.items) {
              if (!item.valuation) continue;
              const p = path.join(VALUATION_DIR, `${item.valuation}.json`);
              if (fs.existsSync(p)) {
                const d = JSON.parse(fs.readFileSync(p, 'utf8'));
                if (d && Array.isArray(d.values)) {
                  store.valuation[item.valuation] = d.values.filter(v => v[0] >= VALUATION_CUTOFF);
                }
              }
            }
          }
          const orclCds = res.cds?.entities?.ORACLE?.lastBp;
          const orclYtm = res.bonds?.ORACLE?.lastYTM;
          const crwvCds = res.cds?.entities?.COREWEAVE?.lastBp;
          console.log(`  ✅ AI Credit updated (Oracle 5Y CDS: ${orclCds} bp / Bond: ${orclYtm}%, CoreWeave 5Y CDS: ${crwvCds} bp)`);
        }
      } catch (e) {
        console.log(`  ⚠️  AI Credit update failed: ${e.message}`);
      }
      resolve();
    });
  });
}

// ============================================
// WORLD GLOBAL SUPPLY-CHAIN MATRIX (18 ECONOMIES: STOCKS + 10Y BONDS + FX)
// ============================================
async function updateWorldChain() {
  console.log('  🌍 Updating Global Supply-Chain Stocks, 10Y Bonds & FX...');
  return new Promise((resolve) => {
    execFile(PYTHON_BIN, [path.join(__dirname, 'update_world_chain.py')], { timeout: 120000 }, (err, stdout) => {
      try {
        if (err) throw err;
        const res = JSON.parse((stdout || '').trim());
        if (res && res.ok) {
          let loaded = 0;
          for (const key of Object.keys(res.series || {})) {
            const p = path.join(VALUATION_DIR, `${key}.json`);
            if (fs.existsSync(p)) {
              const d = JSON.parse(fs.readFileSync(p, 'utf8'));
              if (d && Array.isArray(d.values)) {
                store.valuation[key] = d.values.filter(v => v[0] >= VALUATION_CUTOFF);
                loaded++;
              }
            }
          }
          let fredLoaded = 0;
          for (const [fid, tr] of Object.entries(res.treasury || {})) {
            if (!tr || !tr.ok) continue;
            const fp = path.join(FRED_DIR, `${fid}.json`);
            if (fs.existsSync(fp)) {
              const d = JSON.parse(fs.readFileSync(fp, 'utf8'));
              if (d && Array.isArray(d.values)) {
                store.fred[fid] = d.values;
                fredLoaded++;
              }
            }
          }
          console.log(`  ✅ World Supply-Chain updated (${res.okCount}/${res.total} series, ${loaded} loaded, ${fredLoaded} US Treasury yields synced)`);
        }
      } catch (e) {
        console.log(`  ⚠️  World Supply-Chain update failed: ${e.message}`);
      }
      resolve();
    });
  });
}


// ============================================
let lastYahooUpdate = 0;
let lastYahooOk = 0;
let lastYahooComplete = false;
let isUpdating = false; // lock to prevent concurrent updates

// The daily store only keeps COMPLETED sessions, so "Current"/"1D Δ" always mean the last finished day
// (today's live move lives in the 实时 % column). A bar dated today (New York date) is dropped until the
// symbol's session is over: US stocks/ETFs/futures/VIX/FX after 18:00 ET, Asia/Europe indices earlier.
const BAR_COMPLETE_AFTER_ET_MIN = {
  '^N225': 180, '000001.SS': 240, '^STOXX': 720,
  'MC.PA': 720, 'RMS.PA': 720, 'CFR.SW': 720, 'KER.PA': 720,
};
function dropUnfinishedBar(sym, vals) {
  const et = etNow();
  const cutoff = BAR_COMPLETE_AFTER_ET_MIN[sym] ?? 18 * 60;
  return vals.filter(v => v[0] < et.date || (v[0] === et.date && et.min >= cutoff));
}

async function smartUpdate(includeYahoo = false, includeFred = true, includeExtras = true) {
  if (isUpdating) {
    console.log('  ⏭️  Update already running, skipping.');
    return;
  }
  isUpdating = true;
  try {
  console.log('\n  🔄 Incremental update...');
  dlStatus = { state:'updating', progress:0, total:0, msg:'Updating...' };

  // Always reload Yahoo from disk (picks up manual download_all_history.js runs)
  const yahooBefore = Object.keys(store.yahoo).length;
  if (fs.existsSync(YAHOO_DIR)) {
    fs.readdirSync(YAHOO_DIR).filter(f => f.endsWith('.json')).forEach(f => {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(YAHOO_DIR, f)));
        const key = d.id || d.symbol;
        if (key && Array.isArray(d.values) && (!store.yahoo[key] || d.values.length > store.yahoo[key].length)) {
          store.yahoo[key] = normalizeYahooSeries(key, d.values);
        }
      } catch(e) {}
    });
  }
  const yahooAfter = Object.keys(store.yahoo).length;
  if (yahooAfter > yahooBefore) console.log(`  📂 Reloaded Yahoo from disk: ${yahooAfter} files`);

  // Also reload FRED from disk (picks up manual download_all_history.js runs)
  if (fs.existsSync(FRED_DIR)) {
    fs.readdirSync(FRED_DIR).filter(f => f.endsWith('.json')).forEach(f => {
      try {
        const d = JSON.parse(fs.readFileSync(path.join(FRED_DIR, f)));
        // Only replace if disk has more data (don't overwrite full history with partial)
        if (!store.fred[d.id] || d.values.length > store.fred[d.id].length) {
          store.fred[d.id] = d.values;
        }
      } catch(e) {}
    });
  }

  // FRED: update when requested
  // Use 90-day lookback to catch monthly data (observation_date may be weeks before publication)
  // MERGE logic: update existing dates (handles BLS revisions) + append new dates
  if (includeFred) {
  const lookbackDate = new Date();
  lookbackDate.setDate(lookbackDate.getDate() - 90);
  const startStr = lookbackDate.toISOString().split('T')[0];
  for (const id of FRED_SERIES_IDS) {
    try {
      const newVals = await fetchFred(id, startStr);
      if (newVals.length && store.fred[id]) {
        const existing = store.fred[id];
        // Build a map of existing dates for fast lookup
        const dateMap = new Map();
        for (let k = 0; k < existing.length; k++) {
          dateMap.set(existing[k][0], k);
        }
        let merged = 0, appended = 0;
        for (const [d, v] of newVals) {
          const idx = dateMap.get(d);
          if (idx !== undefined) {
            // Update existing date if value changed (handles BLS/BEA revisions)
            if (existing[idx][1] !== v) {
              existing[idx][1] = v;
              merged++;
            }
          } else {
            // New date — append
            existing.push([d, v]);
            dateMap.set(d, existing.length - 1);
            appended++;
          }
        }
        if (appended > 0) {
          // Re-sort after appending (monthly obs may arrive out of order)
          existing.sort((a, b) => a[0].localeCompare(b[0]));
        }
        if (merged > 0 || appended > 0) {
          store.fred[id] = existing;
          saveFile('fred', id, store.fred[id]);
          if (merged > 0) console.log(`  🔄 FRED ${id}: ${merged} revised, ${appended} new`);
        }
      }
    } catch(e) {
      console.log(`  ⚠️  FRED ${id} failed: ${e.message}`);
    }
    await sleep(100);
  }
  }

  // Yahoo: only if requested (daily after close, or catching up missed symbols)
  if (includeYahoo) {
    console.log('  📈 Updating Yahoo...');

    // Shuffle symbol order so same symbol doesn't always hit rate limit first
    const yahooSyms = allYahooSymbols().sort(() => Math.random() - 0.5);
    const targetSess = lastCompletedSession();
    let yOk = 0, yFail = 0, ySkipped = 0, consecutiveFails = 0;
    for (const sym of yahooSyms) {
      // Back off after 3 consecutive failures
      if (consecutiveFails >= 3) {
        console.log(`  ⏸️  Yahoo: 3 consecutive fails, backing off remaining symbols`);
        break;
      }
      // If retrying an incomplete session, skip symbols already caught up to targetSess
      const curExisting = store.yahoo[sym] || [];
      if (curExisting.length > 0 && curExisting[curExisting.length - 1][0] >= targetSess && updateState.lastYahooSession !== targetSess) {
        ySkipped++;
        continue;
      }
      try {
        let newVals = await fetchYahoo(sym, '1mo');
        newVals = dropUnfinishedBar(sym, newVals);
        if (!newVals.length) { yFail++; continue; }
        const existing = store.yahoo[sym] || [];
        if (existing.length > 0) {
          // Detect unadjusted stock split on overlapping dates (e.g. SOXX 3-for-1 split)
          const idx = new Map(existing.map((v, k) => [v[0], k]));
          const ratios = [];
          for (const v of newVals) {
            const k = idx.get(v[0]);
            if (k !== undefined && v[1] > 0 && existing[k][1] > 0) {
              ratios.push(existing[k][1] / v[1]);
            }
          }
          let splitDetected = false;
          if (ratios.length >= 3) {
            ratios.sort((a, b) => a - b);
            const medRatio = ratios[Math.floor(ratios.length / 2)];
            if (medRatio > 1.35 || medRatio < 0.75) {
              splitDetected = true;
              console.log(`  🔀 Stock split detected for ${sym} (median ratio ${medRatio.toFixed(3)}) — re-fetching full split-adjusted history`);
              await sleep(5000 + Math.random() * 3000);
              let fullVals = await fetchYahoo(sym, 'full');
              fullVals = dropUnfinishedBar(sym, fullVals);
              if (fullVals.length > 0) {
                const firstFull = fullVals[0][0];
                const preBackfill = existing
                  .filter(v => v[0] < firstFull)
                  .map(v => [v[0], +(v[1] / medRatio).toFixed(4)]);
                store.yahoo[sym] = preBackfill.concat(fullVals);
              }
            }
          }
          if (!splitDetected) {
            // Overwrite every overlapping date (fixes bars captured mid-session, e.g. VIX/futures at 08:15 ET),
            // then append newer dates.
            for (const v of newVals) {
              const k = idx.get(v[0]);
              if (k !== undefined) existing[k][1] = v[1];
              else { existing.push([v[0], v[1]]); idx.set(v[0], existing.length - 1); }
            }
            existing.sort((a, b) => a[0].localeCompare(b[0]));
            store.yahoo[sym] = existing;
          }
        } else {
          store.yahoo[sym] = newVals;
        }
        saveFile('yahoo', sym, store.yahoo[sym]);
        yOk++;
        consecutiveFails = 0; // reset on success
      } catch(e) {
        if (e.message === 'RATE_LIMITED') {
          console.log(`  🔴 Yahoo ${sym}: rate-limited`);
          consecutiveFails++;
          await sleep(10000); // extra cooldown on rate limit
        } else {
          console.log(`  ⚠️  Yahoo ${sym}: ${e.message}`);
          consecutiveFails++;
        }
        yFail++;
      }
      // Random delay 5-10 seconds between requests
      await sleep(5000 + Math.random() * 5000);
    }
    console.log(`  📈 Yahoo: ${yOk} ok, ${ySkipped} already current, ${yFail} failed`);
    lastYahooUpdate = Date.now();
    lastYahooOk = yOk + ySkipped;
    lastYahooComplete = (yFail === 0 && consecutiveFails < 3);
  }

  if (includeExtras) {
    // Update Fed Path
    await updateFedPath();
    // Update SEP Path
    await updateSepPath();
    // Update BofA FMS Cash Level
    await updateBofaFmsCash();
    // Update FINRA Margin Debt & CFTC Futures Positioning
    await updateFinraAndCftc();
    // Update Luxury Secondary Watch & Swiss Watch Export Indices
    await updateLuxuryIndices();
    // Update AI Corporate Bonds & DTCC 5Y CDS
    await updateAiCredit();
    // Update Global Supply-Chain Stocks, 10Y Bonds & FX (/world)
    await updateWorldChain();

    // Update macro news (curated RSS)
    try { await fetchAllNews(); } catch(e) { console.log(`  ⚠️  News update failed: ${e.message}`); }
  }

  dlStatus = { state:'ready', progress:0, total:0, msg:'Updated' };
  console.log('  ✅ Update done\n');
  } finally {
    isUpdating = false;
  }
}

// ============================================
// LIVE PRICES — fully automatic (see README "Live column")
// Yahoo via Python only. Request budget per NYSE trading day ≈ 200:
//   pre-market 04:00–09:30 ET : index futures via 1 spark request every 15 min
//                               + ETF pre-market quotes (1 request each, 5–10s apart) once per hour
//   regular   09:30–16:05 ET  : all ETFs + indices via spark (2 requests) every 10 min
//   after close 16:05–20:00   : one final spark run (closing move)
// Shares the isUpdating lock with the daily batch; an HTTP 429 pauses everything for 12h.
// This NEVER writes today's bar into the daily store — "1D Δ" stays the last completed session.
// ============================================
const PREMARKET_FILE = path.join(DATA_DIR, 'premarket.json');
const LIVE_BLOCK_MS = 12 * 60 * 60 * 1000; // after an HTTP 429
// Indices have no pre-market quote on Yahoo → approximate with the matching futures.
const PREMARKET_FUTURES = { '^DJI': 'YM=F', '^GSPC': 'ES=F', '^IXIC': 'NQ=F', '^RUT': 'RTY=F' };
const premarket = { session: null, fetchedAt: 0, updating: false, items: {}, blockedUntil: 0, error: null,
                    lastFut: 0, lastPreEtf: 0, lastSpark: 0, closeDoneFor: null };
try {
  const saved = JSON.parse(fs.readFileSync(PREMARKET_FILE, 'utf8'));
  if (saved && saved.session) Object.assign(premarket, saved, { updating: false });
} catch (e) { /* no snapshot yet */ }

function premarketSymbols() {
  const etfs = [], indices = [];
  for (const g of STOCK_GROUPS) for (const i of g.items) {
    if (!i.yahoo) continue;
    (i.yahoo.startsWith('^') ? indices : etfs).push(i.yahoo);
  }
  // commodity futures trade ~23h/day → included in every spark call (no extra requests)
  const commods = COMMODITY_ROWS.filter(r => r.yahoo).map(r => r.yahoo);
  // luxury equities included in batched spark calls only (zero extra single-symbol pre-market calls)
  const luxury = LUXURY_EQUITY_SYMS.slice();
  return { etfs, indices, commods, luxury, futures: Object.values(PREMARKET_FUTURES) };
}

// ---- New York clock + NYSE calendar (data/nyse_calendar.json; falls back to weekdays if not covered)
const _etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
function etNow() {
  const p = _etFmt.formatToParts(new Date());
  const g = t => p.find(x => x.type === t).value;
  return { date: `${g('year')}-${g('month')}-${g('day')}`, min: +g('hour') * 60 + +g('minute') };
}
let _nyseDays = null;
function nyseDays() {
  if (!_nyseDays) {
    try { _nyseDays = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'nyse_calendar.json'), 'utf8')); } catch (e) { _nyseDays = []; }
  }
  return _nyseDays;
}
function calendarCovers(d) { const c = nyseDays(); return c.length && d >= c[0] && d <= c[c.length - 1]; }
function isNyseDay(d) {
  if (calendarCovers(d)) return nyseDays().includes(d);
  const wd = new Date(d + 'T00:00:00Z').getUTCDay();
  return wd !== 0 && wd !== 6;
}
function prevNyseDay(today) {
  const d = new Date(today + 'T00:00:00Z');
  for (let k = 0; k < 10; k++) {
    d.setUTCDate(d.getUTCDate() - 1);
    const s = d.toISOString().slice(0, 10);
    if (isNyseDay(s)) return s;
  }
  return null;
}
// Session whose move the live column shows: today from 04:00 ET on a trading day, else the last trading day.
function currentSessionDate() {
  const et = etNow();
  if (isNyseDay(et.date) && et.min >= 240) return et.date;
  return prevNyseDay(et.date);
}

// Yahoo's daily chart sometimes drops a bar (e.g. 2026-10-21 missing for US equities while today's bar exists).
// Then "1D Δ" is computed vs two sessions ago. The live quote carries the true previous close, so use it to
// fill exactly one missing bar: the NYSE trading day before the live session. Never overwrites.
function fillPrevCloseGap(sym, prevClose, sessionDate) {
  const s = store.yahoo[sym];
  if (!Array.isArray(s) || s.length < 2 || !prevClose || !sessionDate) return false;
  const pd = prevNyseDay(sessionDate);
  if (!pd) return false;
  let i = s.length - 1;
  while (i >= 0 && s[i][0] >= sessionDate) i--;
  if (i < 0 || s[i][0] >= pd) return false; // bar for the previous session already stored
  s.splice(i + 1, 0, [pd, +(+prevClose).toFixed(4)]);
  saveFile('yahoo', sym, s);
  console.log(`  🩹 ${sym}: filled missing ${pd} close ${prevClose} from live quote`);
  return true;
}

function runPy(script, arg, timeout) {
  return new Promise((resolve, reject) => {
    execFile(PYTHON_BIN, [path.join(__dirname, script), arg], { timeout }, (err, stdout, stderr) => {
      if (err) return reject(new Error(err.message || stderr));
      try {
        const r = JSON.parse(stdout.trim());
        if (!r.ok) return reject(new Error(r.error && r.error.includes('429') ? 'RATE_LIMITED' : (r.error || 'unknown')));
        resolve(r);
      } catch (e) { reject(new Error('parse: ' + e.message)); }
    });
  });
}
const fetchYahooLive = sym => runPy('fetch_yahoo_live.py', sym, 25000);
async function fetchYahooSpark(syms) {
  const out = {};
  for (let k = 0; k < syms.length; k += 20) {
    const r = await runPy('fetch_yahoo_spark.py', syms.slice(k, k + 20).join(','), 30000);
    Object.assign(out, r.data || {});
    if (k + 20 < syms.length) await sleep(5000 + Math.random() * 5000);
  }
  return out;
}

function premarketStatus() {
  const active = !!premarket.session && premarket.session === currentSessionDate();
  let items = active ? premarket.items : {};
  // Once the daily batch has stored this session's official closes, derive the column from the SAME daily data,
  // so after the close / on weekends "实时 %" and "1D Δ" agree exactly (VIX settles 16:15 ET; futures use
  // settlement prices and roll contracts — a 16:05 ET last-trade snapshot would differ slightly).
  if (active && updateState.lastYahooSession && updateState.lastYahooSession >= premarket.session) {
    items = {};
    for (const [sym, it] of Object.entries(premarket.items)) {
      const s = store.yahoo[sym];
      const n = s ? s.length : 0;
      if (n >= 2 && s[n - 1][0] === premarket.session && s[n - 2][1]) {
        const price = s[n - 1][1], prev = s[n - 2][1];
        items[sym] = { ...it, price, prev, pct: pct(price, prev), kind: 'close', source: 'daily' };
      } else {
        items[sym] = it;
      }
    }
  }
  return {
    updating: premarket.updating, error: premarket.error, fetchedAt: premarket.fetchedAt,
    session: premarket.session, active, blockedUntil: premarket.blockedUntil, items,
  };
}

function saveLive() {
  const { updating, ...rest } = premarket;
  fs.writeFileSync(PREMARKET_FILE, JSON.stringify(rest));
}

const pct = (p, prev) => +((p / prev - 1) * 100).toFixed(2);

// ---- Daily update scheduler (see app.listen): Yahoo once per completed NYSE session, FRED once per day
const UPDATE_STATE_FILE = path.join(DATA_DIR, 'update_state.json');
const updateState = { lastYahooSession: null, lastFredDate: null };
try { Object.assign(updateState, JSON.parse(fs.readFileSync(UPDATE_STATE_FILE, 'utf8'))); } catch (e) {}
function lastCompletedSession() {
  const et = etNow();
  return (isNyseDay(et.date) && et.min >= 18 * 60 + 15) ? et.date : prevNyseDay(et.date);
}
async function dailyTick() {
  if (isUpdating) return;
  const et = etNow();
  const sess = lastCompletedSession();
  const needYahoo = !updateState.lastYahooSession || sess > updateState.lastYahooSession;
  const needFred = updateState.lastFredDate !== et.date;
  if (!needYahoo && !needFred) return;
  console.log(`  🗓️  Daily update: ${needYahoo ? 'Yahoo (session ' + sess + ')' : ''}${needYahoo && needFred ? ' + ' : ''}${needFred ? 'FRED' : ''}`);
  lastYahooOk = 0;
  lastYahooComplete = false;
  await smartUpdate(needYahoo, needFred);
  if (needYahoo && lastYahooComplete) updateState.lastYahooSession = sess;
  if (needFred) updateState.lastFredDate = et.date;
  try { fs.writeFileSync(UPDATE_STATE_FILE, JSON.stringify(updateState)); } catch (e) {}
}

// Per-Component Self-Checking & Self-Healing Data Watchdog (14 components)
const dataWatchdog = createDataWatchdog({
  dataDir: DATA_DIR,
  valuationDir: VALUATION_DIR,
  store,
  etNow,
  isNyseDay,
  prevNyseDay,
  lastCompletedSession,
  getYahooBlockedUntil: () => premarket.blockedUntil || 0,
  updaters: {
    fred: async () => {
      await smartUpdate(false, true, false);
      updateState.lastFredDate = etNow().date;
      store._releases = null;
      try { fs.writeFileSync(UPDATE_STATE_FILE, JSON.stringify(updateState)); } catch (_) {}
    },
    yahoo: async () => {
      lastYahooOk = 0;
      lastYahooComplete = false;
      await smartUpdate(true, false, false);
      if (lastYahooComplete) {
        updateState.lastYahooSession = lastCompletedSession();
        try { fs.writeFileSync(UPDATE_STATE_FILE, JSON.stringify(updateState)); } catch (_) {}
      }
    },
    worldChain:        () => updateWorldChain(),
    aiCredit:          () => updateAiCredit(),
    luxury:            () => updateLuxuryIndices(),
    fedPath:           () => updateFedPath(),
    news:              () => fetchAllNews(),
    finraCftc:         () => updateFinraAndCftc(),
    bofaFms:           () => updateBofaFmsCash(),
    shiller:           () => updateShillerValuation(),
    sep:               () => updateSepPath(),
    inflationForecast: () => updateInflationForecast(),
    sectorEps:         () => updateSectorEps(),
  },
});

async function liveTick() {
  if (isUpdating || premarket.updating) return;
  if (Date.now() < premarket.blockedUntil) return;
  const et = etNow();
  if (!isNyseDay(et.date)) return;
  const m = et.min, now = Date.now();
  const PRE = m >= 240 && m < 570, REG = m >= 570 && m < 965, AFTER = m >= 980 && m < 1200; // close run after 16:20 ET (VIX settles 16:15)
  const dueFut = PRE && now - premarket.lastFut >= 15 * 60000 - 30000;
  const duePreEtf = PRE && m >= 245 && now - premarket.lastPreEtf >= 60 * 60000 - 30000;
  const dueSpark = REG && now - premarket.lastSpark >= 10 * 60000 - 30000;
  const dueClose = AFTER && premarket.closeDoneFor !== et.date;
  if (!dueFut && !duePreEtf && !dueSpark && !dueClose) return;

  isUpdating = true; premarket.updating = true;
  const { etfs, indices, commods, luxury, futures } = premarketSymbols();
  if (premarket.session !== et.date) { premarket.session = et.date; premarket.items = {}; premarket.closeDoneFor = null; }
  const items = premarket.items;
  try {
    if (dueSpark || dueClose) {
      const kind = dueClose ? 'close' : 'regular';
      const data = await fetchYahooSpark([...etfs, ...indices, ...commods, ...luxury]);
      for (const [sym, r] of Object.entries(data)) {
        items[sym] = { price: r.price, prev: r.prev, pct: pct(r.price, r.prev), ts: r.ts, kind };
        try { fillPrevCloseGap(sym, r.prev, et.date); } catch (e) { console.log(`  ⚠️  gap-fill ${sym}: ${e.message}`); }
      }
      premarket.lastSpark = now;
      if (dueClose) premarket.closeDoneFor = et.date;
    }
    if (dueFut) {
      const data = await fetchYahooSpark([...futures, ...commods]);
      for (const [idx, fut] of Object.entries(PREMARKET_FUTURES)) {
        const r = data[fut];
        if (r) items[idx] = { price: r.price, prev: r.prev, pct: pct(r.price, r.prev), ts: r.ts, kind: 'fut', proxy: fut };
      }
      for (const sym of commods) {
        const r = data[sym];
        if (r) items[sym] = { price: r.price, prev: r.prev, pct: pct(r.price, r.prev), ts: r.ts, kind: 'live' };
      }
      premarket.lastFut = now;
    }
    if (duePreEtf) {
      let fails = 0;
      for (const sym of etfs) {
        try {
          const r = await fetchYahooLive(sym);
          fails = 0;
          if (r.session === 'pre' && r.prev_close && r.price) {
            items[sym] = { price: r.price, prev: r.prev_close, pct: pct(r.price, r.prev_close), ts: r.price_ts, kind: 'pre' };
          }
        } catch (e) {
          if (e.message === 'RATE_LIMITED') throw e;
          if (++fails >= 3) { premarket.error = '盘前连续 3 次失败: ' + e.message; break; }
        }
        await sleep(5000 + Math.random() * 5000);
      }
      premarket.lastPreEtf = now;
    }
    premarket.error = null;
    premarket.fetchedAt = Date.now();
    console.log(`  📡 Live ${dueClose ? 'close' : dueSpark ? 'regular' : 'pre-market'} snapshot: ${Object.keys(items).length} symbols`);
  } catch (e) {
    if (e.message === 'RATE_LIMITED') {
      premarket.blockedUntil = Date.now() + LIVE_BLOCK_MS;
      premarket.error = 'Yahoo 429 — 实时价暂停 12 小时';
    } else {
      premarket.error = e.message;
    }
    console.log(`  ⚠️  Live snapshot: ${premarket.error}`);
  } finally {
    premarket.updating = false; isUpdating = false;
    try { saveLive(); } catch (e) {}
  }
}

// ============================================
// METRICS CALCULATION
// ============================================
// absoluteChanges=true: changes are pp differences, not % of %. Use for series that are already rates/percentages.
function calcMetrics(values, absoluteChanges = false) {
  if (!values || values.length < 5) return null;
  const current = values[values.length - 1][1];
  if (current == null || !Number.isFinite(current)) return null;
  const currentDate = new Date(values[values.length - 1][0] + 'T00:00:00Z');

  // Z-score percentile (4 years ≈ 1008 trading days)
  const n4y = Math.min(values.length, 1008);
  const d4y = values.slice(-n4y).map(v => v[1]);
  let zscore = null;
  if (d4y.length >= 20) {
    const below = d4y.filter(v => v < current).length;
    const equal = d4y.filter(v => v === current).length;
    zscore = Math.round(((below + 0.5 * equal) / d4y.length) * 100);
  }

  // All-time Z-score percentile
  const allVals = values.map(v => v[1]);
  let zscoreAll = null;
  if (allVals.length >= 20) {
    const belowAll = allVals.filter(v => v < current).length;
    const equalAll = allVals.filter(v => v === current).length;
    zscoreAll = Math.round(((belowAll + 0.5 * equalAll) / allVals.length) * 100);
  }

  // Calendar-based lookbacks: use month offsets for 1m+ to handle monthly/quarterly data correctly
  // (91 days != 3 months for monthly data — May 1 - 91d = Jan 30 → finds Jan, not Feb)
  const lookbackDays = { '1d':1, '1w':7 };
  const lookbackMonths = { '1m':1, '1q':3, '6m':6, '1y':12 };
  const changes = {};

  // Build date->value map for quick lookup
  const dateMap = new Map(values.map(v => [v[0], v[1]]));
  const allDates = values.map(v => v[0]); // sorted ascending

  // Detect typical data frequency from last few gaps (in days)
  const recentDates = allDates.slice(-10);
  const gaps = [];
  for (let i = 1; i < recentDates.length; i++) {
    gaps.push((new Date(recentDates[i]) - new Date(recentDates[i-1])) / 86400000);
  }
  gaps.sort((a, b) => a - b);
  const medianGap = gaps[Math.floor(gaps.length / 2)] || 1;

  // Map median gap → minimum meaningful lookback (days)
  let minLookback;
  if      (medianGap < 2)   minLookback = 1;
  else if (medianGap < 10)  minLookback = 2;
  else if (medianGap < 50)  minLookback = 8;
  else if (medianGap < 120) minLookback = 31;
  else                      minLookback = 92;

  // Helper: find the closest observation on or before a target date string
  function findPast(targetStr) {
    for (let i = allDates.length - 1; i >= 0; i--) {
      if (allDates[i] <= targetStr) return allDates[i];
    }
    return null;
  }

  function computeChange(oldVal) {
    if (!isFinite(oldVal)) return null;
    if (absoluteChanges) return +(current - oldVal).toFixed(2);
    if (oldVal !== 0) return +((current - oldVal) / Math.abs(oldVal) * 100).toFixed(2);
    return null;
  }

  // Day-based lookbacks (1d, 1w)
  for (const [period, days] of Object.entries(lookbackDays)) {
    if (days < minLookback) { changes[period] = null; continue; }
    const targetDate = new Date(currentDate);
    targetDate.setUTCDate(targetDate.getUTCDate() - days);
    const targetStr = targetDate.toISOString().split('T')[0];
    const bestDate = findPast(targetStr);
    changes[period] = bestDate ? computeChange(dateMap.get(bestDate)) : null;
  }

  // Month-based lookbacks (1m, 1q, 6m, 1y)
  for (const [period, months] of Object.entries(lookbackMonths)) {
    // Convert months to approximate days for the minLookback filter
    const approxDays = months * 30;
    if (approxDays < minLookback) { changes[period] = null; continue; }
    const targetDate = new Date(currentDate);
    targetDate.setUTCMonth(targetDate.getUTCMonth() - months);
    const targetStr = targetDate.toISOString().split('T')[0];
    const bestDate = findPast(targetStr);
    changes[period] = bestDate ? computeChange(dateMap.get(bestDate)) : null;
  }


  return { current: +current.toFixed(4), zscore, zscoreAll, changes, absoluteChanges };
}

function computeSpread(a, b, mult = 1) {
  const da = store.fred[a], db = store.fred[b];
  if (!da || !db) return null;
  const mapB = new Map(db);
  return da.filter(([d]) => mapB.has(d)).map(([d, v]) => [d, +((v - mapB.get(d)) * mult).toFixed(2)]);
}

function computeVixRatioSeries() {
  const vix = store.yahoo['^VIX'];
  const vix3m = store.yahoo['^VIX3M'];
  if (!vix || !vix3m || !vix.length || !vix3m.length) return [];
  const map3m = new Map(vix3m);
  const out = [];
  for (const [d, v] of vix) {
    const v3 = map3m.get(d);
    if (v != null && v3 != null && v > 0 && v3 > 0) {
      out.push([d, +(v / v3).toFixed(3)]);
    }
  }
  return out;
}

// Official Federal Reserve scheduled FOMC decision dates (2026-2028)
const FOMC_DECISION_DATES = [
  '2026-01-28','2026-03-18','2026-04-29','2026-06-17','2026-07-29','2026-09-16','2026-10-28','2026-12-09',
  '2027-01-27','2027-03-17','2027-04-28','2027-06-09','2027-07-28','2027-09-15','2027-10-27','2027-11-17',
  '2028-01-26',
];

function computeFedTerminalSeries() {
  const hist = store.valuation['FED_PATH_HISTORY'] || [];
  const out = [];
  for (const [dateStr, arr] of hist) {
    if (!Array.isArray(arr) || !arr.length) continue;
    const rates = arr.map(x => Number(x.rate)).filter(Number.isFinite);
    if (!rates.length) continue;
    const r0 = rates[0];
    const maxR = Math.max(...rates);
    const minR = Math.min(...rates);
    // Pick peak in hiking cycles, trough in cutting cycles
    const term = (maxR - r0 >= r0 - minR) ? maxR : minR;
    out.push([dateStr, +term.toFixed(3)]);
  }
  return out;
}

function computeFedPricing() {
  const hist = store.valuation['FED_PATH_HISTORY'] || [];
  if (!hist.length) return null;
  const [asOf, curve] = hist[hist.length - 1];
  if (!Array.isArray(curve) || !curve.length) return null;

  const todayEt = etNow().date;
  const nextDate = FOMC_DECISION_DATES.find(d => d >= todayEt) || null;
  const daysUntil = nextDate
    ? Math.max(0, Math.round((Date.parse(nextDate + 'T00:00:00Z') - Date.parse(todayEt + 'T00:00:00Z')) / 86400000))
    : null;

  // Target range from official FRED DFEDTARL / DFEDTARU (fallback to DFF band)
  const dffArr = store.fred['DFF'] || [];
  const dffLatest = dffArr.length ? Number(dffArr[dffArr.length - 1][1]) : null;
  const tarLArr = store.fred['DFEDTARL'] || [];
  const tarUArr = store.fred['DFEDTARU'] || [];
  let tarL = tarLArr.length ? Number(tarLArr[tarLArr.length - 1][1]) : null;
  let tarU = tarUArr.length ? Number(tarUArr[tarUArr.length - 1][1]) : null;
  if (tarL == null || tarU == null) {
    const base = dffLatest != null ? Math.floor(dffLatest * 4) / 4 : 3.75;
    tarL = base; tarU = base + 0.25;
  }

  // Prevailing pre-meeting EFFR anchor: 5-day median DFF clamped to [tarL, tarU] (avoids 1bp month-end repo noise)
  const recentDff = dffArr.slice(-5).map(x => Number(x[1])).filter(Number.isFinite).sort((a, b) => a - b);
  let effrAnchor = recentDff.length ? recentDff[recentDff.length >> 1] : (tarL + tarU) / 2;
  effrAnchor = Math.max(tarL, Math.min(tarU, effrAnchor));

  const curveMap = new Map(curve.map(x => [x.month, Number(x.rate)]));
  const meetMonthSet = new Set(FOMC_DECISION_DATES.map(d => d.slice(0, 7)));

  let impliedPostRate = null;
  let impliedMoveBp = null;
  let outcomes = [];
  if (nextDate) {
    const ym = nextDate.slice(0, 7);
    const yr = parseInt(ym.slice(0, 4), 10);
    const mo = parseInt(ym.slice(5, 7), 10);
    const daysInMonth = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
    const meetDay = parseInt(nextDate.slice(8, 10), 10);
    const postDays = daysInMonth - meetDay;
    const nextYm = mo === 12 ? `${yr + 1}-01` : `${yr}-${String(mo + 1).padStart(2, '0')}`;
    const rMeet = curveMap.get(ym);

    // Standard CME FedWatch convention: for end-of-month meetings (<=5 post days) followed by a non-meeting month, use next month ZQ directly
    if (postDays <= 5 && !meetMonthSet.has(nextYm) && curveMap.has(nextYm)) {
      impliedPostRate = curveMap.get(nextYm);
    } else if (rMeet != null && postDays > 0) {
      impliedPostRate = (daysInMonth * rMeet - meetDay * effrAnchor) / postDays;
    } else if (curveMap.has(nextYm)) {
      impliedPostRate = curveMap.get(nextYm);
    }

    if (impliedPostRate != null && Number.isFinite(impliedPostRate)) {
      impliedMoveBp = +((impliedPostRate - effrAnchor) * 100).toFixed(1);
      const kLow = Math.floor(impliedMoveBp / 25);
      const kHigh = kLow + 1;
      const pHigh = Math.max(0, Math.min(100, Math.round(((impliedMoveBp - kLow * 25) / 25) * 100)));
      const pLow = 100 - pHigh;
      const mkOutcome = (k, prob) => {
        const bp = k * 25;
        const lo = +(tarL + bp / 100).toFixed(2);
        const hi = +(tarU + bp / 100).toFixed(2);
        return {
          moveBp: bp,
          label: bp === 0 ? '按兵不动' : `${bp > 0 ? '+' : ''}${bp}bp`,
          range: `${lo.toFixed(2)}–${hi.toFixed(2)}%`,
          prob,
        };
      };
      outcomes = [mkOutcome(kLow, pLow), mkOutcome(kHigh, pHigh)]
        .filter(o => o.prob > 0)
        .sort((a, b) => b.prob - a.prob);
    }
  }

  // Market Implied Terminal Rate across forward ZQ curve
  const nextYmKey = nextDate ? nextDate.slice(0, 7) : curve[0].month;
  const fwd = curve.filter(x => x.month >= nextYmKey && Number.isFinite(Number(x.rate)));
  const scan = fwd.length ? fwd : curve;
  let maxPt = scan[0], minPt = scan[0];
  for (const pt of scan) {
    if (Number(pt.rate) > Number(maxPt.rate)) maxPt = pt;
    if (Number(pt.rate) < Number(minPt.rate)) minPt = pt;
  }
  const upMove = Number(maxPt.rate) - effrAnchor;
  const dnMove = effrAnchor - Number(minPt.rate);
  let termPt = scan[scan.length - 1], cycleDir = 'flat';
  if (upMove >= dnMove && upMove > 0.05) { termPt = maxPt; cycleDir = 'hike'; }
  else if (dnMove > 0.05) { termPt = minPt; cycleDir = 'cut'; }

  const terminalRate = +Number(termPt.rate).toFixed(2);
  const terminalMonth = termPt.month;
  const terminalDeltaBp = Math.round((terminalRate - effrAnchor) * 100);

  const tailOutcomes = outcomes.filter(o => Math.abs(o.moveBp) >= 50);
  const tailProb = tailOutcomes.reduce((s, o) => s + o.prob, 0);
  const tailOutcome = tailOutcomes[0] || null;
  const baseOutcome = outcomes[0] || null;
  const level = tailProb >= 25 ? 'danger' : (tailProb >= 10 ? 'warn' : 'calm');

  const nextMeetingLabel = nextDate ? `${nextDate.slice(5, 7)}/${nextDate.slice(8, 10)}` : '—';
  const probTxt = outcomes.map(o => `${o.label} ${o.prob}%`).join(' · ');
  const termMoShort = terminalMonth ? terminalMonth.slice(2) : '—';
  const summaryLine = `${nextMeetingLabel} FOMC: ${probTxt || '—'} · 终端 ${terminalRate.toFixed(2)}% (${termMoShort})`;

  return {
    asOf,
    nextMeetingDate: nextDate,
    nextMeetingLabel,
    daysUntil,
    currentRange: `${tarL.toFixed(2)}–${tarU.toFixed(2)}%`,
    effrAnchor: +effrAnchor.toFixed(2),
    impliedPostRate: impliedPostRate != null ? +impliedPostRate.toFixed(3) : null,
    impliedMoveBp,
    outcomes,
    baseOutcome,
    tailOutcome,
    tailProb,
    terminalRate,
    terminalMonth,
    terminalDeltaBp,
    cycleDir,
    level,
    summaryLine,
    chartKey: 'fed_terminal',
  };
}

function computeLuxuryComposite() {
  const maps = [];
  for (const sym of LUXURY_EQUITY_SYMS) {
    const arr = store.yahoo[sym];
    if (!arr || arr.length < 20) continue;
    maps.push(new Map(arr));
  }
  if (maps.length < 2) return null;

  // Dynamic equal-weight daily-rebalanced index starting as soon as >=2 luxury titans have data
  // (1985-01: LVMH/Kering -> 1988-10: Richemont -> 1993-06: Hermès -> 2015-10: Ferrari RACE seamlessly)
  const dateSet = new Set();
  for (const m of maps) {
    for (const d of m.keys()) dateSet.add(d);
  }
  const dates = [...dateSet].sort();
  const prev = new Array(maps.length).fill(null);
  let level = 100.0;
  const out = [];

  for (const d of dates) {
    let sumRet = 0;
    let activeNow = 0;
    let activeWithPrev = 0;
    for (let k = 0; k < maps.length; k++) {
      const cur = maps[k].get(d);
      if (cur != null && Number.isFinite(cur) && cur > 0) {
        if (prev[k] != null) {
          sumRet += (cur / prev[k] - 1);
          activeWithPrev++;
        }
        prev[k] = cur;
        activeNow++;
      } else if (prev[k] != null) {
        activeNow++;
        activeWithPrev++; // exchange holiday: 0% return, carry prior close
      }
    }
    if (activeNow >= 2) {
      if (out.length > 0 && activeWithPrev >= 2) {
        level *= (1 + sumRet / activeWithPrev);
      }
      out.push([d, +level.toFixed(2)]);
    }
  }
  return out.length >= 5 ? out : null;
}

function computeLuxuryKShape() {
  const hermes = store.yahoo['RMS.PA'];
  const kering = store.yahoo['KER.PA'];
  if (!hermes || !kering) return null;
  const mapK = new Map(kering);
  const out = [];
  for (const [d, vH] of hermes) {
    const vK = mapK.get(d);
    if (vH != null && vK != null && vK > 0) {
      out.push([d, +(vH / vK).toFixed(4)]);
    }
  }
  return out.length >= 5 ? out : null;
}

// ============================================================
// GLOBAL SUPPLY-CHAIN WORLD MATRIX CONFIG & DERIVED SERIES
// Shared between /api/world and /api/chart (USD equity + 2Y carry + 10Y-2Y curves)
// ============================================================
const WORLD_STAGE_CONFIGS = [
  {
    id: 'upstream',
    title: '⛏️ 资源国：能源、矿产与大宗原材料',
    shortTitle: '① 资源国',
    subtitle: '铁矿 / 铜 / 石油 / 锂 / 农产品出口核心 · 最先感知全球通胀与补库周期',
    countries: [
      { code:'AU', emoji:'🇦🇺', name:'澳大利亚', role:'铁矿 / 锂 / 煤 · 亚洲资源晴雨表',
        eq:{ label:'ASX 200', val:'WLD_EQ_AU' }, bond:{ label:'澳债 10Y', val:'WLD_BOND_AU' }, bond2y:{ label:'澳债 2Y', val:'WLD_BOND2Y_AU' }, fx:{ label:'澳元', pair:'AUD/USD', val:'WLD_FX_AUDUSD', mode:'fx_direct' },
        macro:{ pmi:{ val:'WLD_MACRO_AU_PMI', sub:'S&P Global' }, cpi:{ val:'WLD_MACRO_AU_CPI', sub:'ABS 月度CPI' }, unemp:{ val:'WLD_MACRO_AU_UNEMP', sub:'ABS 失业率' } } },
      { code:'BR', emoji:'🇧🇷', name:'巴西', role:'铁矿 / 大豆 / 原油 · 拉美高息龙头',
        eq:{ label:'Bovespa', val:'WLD_EQ_BR' }, bond:{ label:'巴西 10Y', val:'WLD_BOND_BR' }, bond2y:{ label:'巴西 2Y', val:'WLD_BOND2Y_BR' }, fx:{ label:'雷亚尔', pair:'USD/BRL', val:'WLD_FX_USDBRL', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_MACRO_BR_PMI', sub:'S&P Global' }, cpi:{ val:'WLD_MACRO_BR_CPI', sub:'IBGE IPCA' }, unemp:{ val:'WLD_MACRO_BR_UNEMP', sub:'IBGE PNAD' } } },
      { code:'CL', emoji:'🇨🇱', name:'智利', role:'全球铜矿心脏 · 工业金属风向标',
        eq:{ label:'IPSA', val:'WLD_EQ_CL' }, bond:{ label:'智利 10Y', val:'WLD_BOND_CL' }, fx:{ label:'智利比索', pair:'USD/CLP', val:'WLD_FX_USDCLP', mode:'fx_indirect' },
        macro:{ pmi:null, cpi:{ val:'WLD_MACRO_CL_CPI', sub:'INE 官方CPI' }, unemp:{ val:'WLD_MACRO_CL_UNEMP', sub:'INE 失业率' } } },
      { code:'CA', emoji:'🇨🇦', name:'加拿大', role:'油砂 / 木材 / 北美资源出口',
        eq:{ label:'S&P/TSX', val:'WLD_EQ_CA' }, bond:{ label:'加债 10Y', val:'WLD_BOND_CA' }, fx:{ label:'加元', pair:'USD/CAD', val:'WLD_FX_USDCAD', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_MACRO_CA_PMI', sub:'S&P Global' }, cpi:{ val:'WLD_MACRO_CA_CPI', sub:'StatCan CPI' }, unemp:{ val:'WLD_MACRO_CA_UNEMP', sub:'StatCan 失业率' } } },
      { code:'ID', emoji:'🇮🇩', name:'印尼', role:'镍 / 动力煤 · 新能源金属大户',
        eq:{ label:'IDX 综指', val:'WLD_EQ_ID' }, bond:{ label:'印尼 10Y', val:'WLD_BOND_ID' }, fx:{ label:'印尼盾', pair:'USD/IDR', val:'WLD_FX_USDIDR', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_MACRO_ID_PMI', sub:'S&P Global' }, cpi:{ val:'WLD_MACRO_ID_CPI', sub:'BPS 官方CPI' }, unemp:{ val:'WLD_MACRO_ID_UNEMP', sub:'BPS 半年频', freq:'半年频' } } },
      { code:'SA', emoji:'🇸🇦', name:'沙特', role:'全球原油定价权 · 美元主权债 2035',
        eq:{ label:'Tadawul', val:'WLD_EQ_SA' }, bond:{ label:'沙特美元 10Y', val:'WLD_BOND_SA' }, fx:{ label:'里亚尔 (盯美元)', pair:'USD/SAR', val:'WLD_FX_USDSAR', mode:'fx_peg' },
        macro:{ pmi:{ val:'WLD_MACRO_SA_PMI', sub:'非石油 PMI' }, cpi:{ val:'WLD_MACRO_SA_CPI', sub:'GASTAT CPI' }, unemp:{ val:'WLD_MACRO_SA_UNEMP', sub:'GASTAT 季频', freq:'季频' } } },
    ],
  },
  {
    id: 'chips',
    title: '🔬 芯片与设备国：高端算力、存储与工业母机',
    shortTitle: '② 芯片与设备',
    subtitle: 'AI 算力代工 + HBM 存储 + 工业母机心脏 · 全球资本开支最灵敏温度计',
    countries: [
      { code:'TW', emoji:'🇹🇼', name:'中国台湾', role:'台积电 · AI 芯片代工绝对心脏',
        eq:{ label:'加权 TAIEX', val:'WLD_EQ_TW' }, bond:{ label:'台债 10Y', val:'WLD_BOND_TW' }, fx:{ label:'新台币', pair:'USD/TWD', val:'WLD_FX_USDTWD', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_MACRO_TW_PMI', sub:'S&P Global' }, cpi:{ val:'WLD_MACRO_TW_CPI', sub:'主计总处 CPI' }, unemp:{ val:'WLD_MACRO_TW_UNEMP', sub:'主计总处 失业率' } } },
      { code:'KR', emoji:'🇰🇷', name:'韩国', role:'HBM 存储芯片 + 全球出口金丝雀',
        eq:{ label:'KOSPI', val:'WLD_EQ_KR' }, bond:{ label:'韩债 10Y', val:'WLD_BOND_KR' }, bond2y:{ label:'韩债 2Y', val:'WLD_BOND2Y_KR' }, fx:{ label:'韩元', pair:'USD/KRW', val:'WLD_FX_USDKRW', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_REAL_KR_PMI', sub:'S&P Global' }, cpi:{ val:'WLD_MACRO_KR_CPI', sub:'KOSTAT CPI' }, unemp:{ val:'WLD_MACRO_KR_UNEMP', sub:'KOSTAT 失业率' } } },
      { code:'JP', emoji:'🇯🇵', name:'日本', role:'精密设备/光刻胶 + 全球套息资金总闸门',
        eq:{ label:'日经 225', yahoo:'^N225' }, bond:{ label:'日债 10Y', val:'WLD_BOND_JP' }, bond2y:{ label:'日债 2Y', val:'WLD_BOND2Y_JP' }, fx:{ label:'日元', pair:'USD/JPY', yahoo:'JPY=X', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_MACRO_JP_PMI', sub:'au Jibun/S&P' }, cpi:{ val:'WLD_MACRO_JP_CPI', sub:'全国 CPI YoY' }, unemp:{ val:'WLD_MACRO_JP_UNEMP', sub:'总务省 失业率' } } },
      { code:'DE', emoji:'🇩🇪', name:'德国', role:'欧洲工业母机与高端制造核心',
        eq:{ label:'DAX 40', val:'WLD_EQ_DE' }, bond:{ label:'德债 10Y', val:'WLD_BOND_DE' }, bond2y:{ label:'德债 2Y', val:'WLD_BOND2Y_DE' }, fx:{ label:'欧元', pair:'EUR/USD', val:'WLD_FX_EURUSD', mode:'fx_direct' },
        macro:{ pmi:{ val:'WLD_MACRO_DE_PMI', sub:'HCOB 制造业' }, cpi:{ val:'WLD_MACRO_DE_CPI', sub:'Destatis CPI' }, unemp:{ val:'WLD_MACRO_DE_UNEMP', sub:'联邦劳工局' } } },
    ],
  },
  {
    id: 'factory',
    title: '🏭 制造与组装国：世界工厂与近岸代工',
    shortTitle: '③ 制造与组装',
    subtitle: '把资源矿产与高端芯片组装成终端商品 · 盯紧全球外贸订单与关税冲击',
    countries: [
      { code:'CN', emoji:'🇨🇳', name:'中国大陆', role:'世界第一制造中心 + 大宗商品最大买家',
        eq:{ label:'上证综指', yahoo:'000001.SS' }, bond:{ label:'中债 10Y', val:'WLD_BOND_CN' }, bond2y:{ label:'中债 2Y', val:'WLD_BOND2Y_CN' }, fx:{ label:'人民币', pair:'USD/CNY', val:'WLD_FX_USDCNY', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_REAL_CN_PMI', sub:'统计局官方' }, cpi:{ val:'WLD_MACRO_CN_CPI', sub:'统计局 CPI' }, unemp:{ val:'WLD_MACRO_CN_UNEMP', sub:'城镇调查失业率' } } },
      { code:'MX', emoji:'🇲🇽', name:'墨西哥', role:'美国近岸外包前哨 + 关税晴雨表',
        eq:{ label:'BMV IPC', val:'WLD_EQ_MX' }, bond:{ label:'墨债 10Y', val:'WLD_BOND_MX' }, fx:{ label:'墨比索', pair:'USD/MXN', val:'WLD_FX_USDMXN', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_MACRO_MX_PMI', sub:'S&P Global' }, cpi:{ val:'WLD_MACRO_MX_CPI', sub:'INEGI CPI' }, unemp:{ val:'WLD_MACRO_MX_UNEMP', sub:'INEGI 失业率' } } },
      { code:'VN', emoji:'🇻🇳', name:'越南', role:'东南亚电子 / 消费品组装承接中心',
        eq:{ label:'VN-Index', val:'WLD_EQ_VN' }, bond:{ label:'越债 10Y', val:'WLD_BOND_VN' }, fx:{ label:'越南盾', pair:'USD/VND', val:'WLD_FX_USDVND', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_MACRO_VN_PMI', sub:'S&P Global' }, cpi:{ val:'WLD_MACRO_VN_CPI', sub:'统计总局 CPI' }, unemp:{ val:'WLD_MACRO_VN_UNEMP', sub:'统计总局 季频', freq:'季频' } } },
      { code:'IN', emoji:'🇮🇳', name:'印度', role:'新兴制造替代 + 超大内需增长引擎',
        eq:{ label:'Nifty 50', val:'WLD_EQ_IN' }, bond:{ label:'印债 10Y', val:'WLD_BOND_IN' }, fx:{ label:'印度卢比', pair:'USD/INR', val:'WLD_FX_USDINR', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_MACRO_IN_PMI', sub:'HSBC 制造业' }, cpi:{ val:'WLD_MACRO_IN_CPI', sub:'MOSPI CPI' }, unemp:{ val:'WLD_MACRO_IN_UNEMP', sub:'PLFS 失业率' } } },
    ],
  },
  {
    id: 'demand',
    title: '🏦 消费与金融中心：终端需求与全球定价锚',
    shortTitle: '④ 消费与金融',
    subtitle: '全球需求终点 + 美元利率总锚与避险资金中枢',
    countries: [
      { code:'US', emoji:'🇺🇸', name:'美国', role:'全球终极消费 + 美元与无风险利率总锚', link:'/',
        eq:{ label:'S&P 500', yahoo:'^GSPC' }, bond:{ label:'美债 10Y', fred:'DGS10' }, bond2y:{ label:'美债 2Y', fred:'DGS2' }, fx:{ label:'美元指数', pair:'DXY', yahoo:'DX-Y.NYB', mode:'fx_direct' },
        macro:{ pmi:{ val:'WLD_REAL_US_PMI', sub:'ISM 制造业' }, cpi:{ fredYoy:'CPIAUCSL', chartKey:'wldyoy:CPIAUCSL', sub:'BLS 官方 CPI' }, unemp:{ fred:'UNRATE', sub:'BLS 官方失业率' } } },
      { code:'EU', emoji:'🇪🇺', name:'欧元区', role:'欧洲消费中心（债看法债 OAT 财政压力）',
        eq:{ label:'STOXX 600', yahoo:'^STOXX' }, bond:{ label:'法债 10Y', val:'WLD_BOND_FR' }, fx:{ label:'欧元', pair:'EUR/USD', val:'WLD_FX_EURUSD', mode:'fx_direct' },
        macro:{ pmi:{ val:'WLD_REAL_EU_PMI', sub:'HCOB 制造业' }, cpi:{ val:'WLD_MACRO_EU_CPI', sub:'Eurostat CPI' }, unemp:{ val:'WLD_MACRO_EU_UNEMP', sub:'Eurostat 失业率' } } },
      { code:'UK', emoji:'🇬🇧', name:'英国', role:'全球离岸金融中心 + 英债财政警报器',
        eq:{ label:'FTSE 100', val:'WLD_EQ_UK' }, bond:{ label:'英债 10Y', val:'WLD_BOND_UK' }, bond2y:{ label:'英债 2Y', val:'WLD_BOND2Y_UK' }, fx:{ label:'英镑', pair:'GBP/USD', val:'WLD_FX_GBPUSD', mode:'fx_direct' },
        macro:{ pmi:{ val:'WLD_MACRO_UK_PMI', sub:'S&P Global' }, cpi:{ val:'WLD_MACRO_UK_CPI', sub:'ONS CPI' }, unemp:{ val:'WLD_MACRO_UK_UNEMP', sub:'ONS 失业率' } } },
      { code:'CH', emoji:'🇨🇭', name:'瑞士', role:'全球避险瑞郎 + 顶级高端制造出口',
        eq:{ label:'SMI 指数', val:'WLD_EQ_CH' }, bond:{ label:'瑞债 10Y', val:'WLD_BOND_CH' }, fx:{ label:'瑞郎', pair:'USD/CHF', val:'WLD_FX_USDCHF', mode:'fx_indirect' },
        macro:{ pmi:{ val:'WLD_MACRO_CH_PMI', sub:'procure.ch' }, cpi:{ val:'WLD_MACRO_CH_CPI', sub:'FSO 官方 CPI' }, unemp:{ val:'WLD_MACRO_CH_UNEMP', sub:'SECO 失业率' } } },
    ],
  },
];

const WORLD_SPREAD_SPECS = {
  // 2Y Carry Spreads (US 2Y - Foreign 2Y, in bp)
  us_jp_2y: { group:'carry2y', emoji:'🇺🇸🇯🇵', label:'美日 2Y 利差', sub:'USD/JPY 套息核心锚 (US−JP)', a:{ fred:'DGS2' }, b:{ val:'WLD_BOND2Y_JP' } },
  us_de_2y: { group:'carry2y', emoji:'🇺🇸🇩🇪', label:'美德 2Y 利差', sub:'EUR/USD 政策预期锚 (US−DE)', a:{ fred:'DGS2' }, b:{ val:'WLD_BOND2Y_DE' } },
  us_cn_2y: { group:'carry2y', emoji:'🇺🇸🇨🇳', label:'美中 2Y 利差', sub:'USD/CNY 跨境资金锚 (US−CN)', a:{ fred:'DGS2' }, b:{ val:'WLD_BOND2Y_CN' } },
  us_uk_2y: { group:'carry2y', emoji:'🇺🇸🇬🇧', label:'美英 2Y 利差', sub:'GBP/USD 短端利差锚 (US−UK)', a:{ fred:'DGS2' }, b:{ val:'WLD_BOND2Y_UK' } },
  // 10Y - 2Y Sovereign Yield Curves (in bp; < 0 = inverted)
  us_10_2:  { group:'curve', code:'US', emoji:'🇺🇸', label:'美国 10Y−2Y', sub:'美联储紧缩 / 衰退曲线', a:{ fred:'DGS10' }, b:{ fred:'DGS2' } },
  jp_10_2:  { group:'curve', code:'JP', emoji:'🇯🇵', label:'日本 10Y−2Y', sub:'日央行正常化陡峭度', a:{ val:'WLD_BOND_JP' }, b:{ val:'WLD_BOND2Y_JP' } },
  de_10_2:  { group:'curve', code:'DE', emoji:'🇩🇪', label:'德国 10Y−2Y', sub:'欧元区无风险曲线', a:{ val:'WLD_BOND_DE' }, b:{ val:'WLD_BOND2Y_DE' } },
  cn_10_2:  { group:'curve', code:'CN', emoji:'🇨🇳', label:'中国 10Y−2Y', sub:'国内宽货币 / 增长斜率', a:{ val:'WLD_BOND_CN' }, b:{ val:'WLD_BOND2Y_CN' } },
  uk_10_2:  { group:'curve', code:'UK', emoji:'🇬🇧', label:'英国 10Y−2Y', sub:'英债财政与通胀斜率', a:{ val:'WLD_BOND_UK' }, b:{ val:'WLD_BOND2Y_UK' } },
};

function computeFredYoYSeries(fid) {
  const raw = store.fred[fid];
  if (!raw || raw.length < 13) return null;
  const out = [];
  for (let i = 12; i < raw.length; i++) {
    const prev = raw[i - 12][1];
    const cur = raw[i][1];
    if (prev && prev > 0 && cur != null) {
      out.push([raw[i][0], +((cur / prev - 1) * 100).toFixed(2)]);
    }
  }
  return out.length >= 2 ? out : null;
}

function getWorldSeries(spec) {
  if (!spec) return null;
  if (spec.fredYoy) return computeFredYoYSeries(spec.fredYoy);
  if (spec.yahoo) return store.yahoo[spec.yahoo] || null;
  if (spec.fred) return store.fred[spec.fred] || null;
  if (spec.val) return store.valuation[spec.val] || null;
  return null;
}

function findWorldCountryCfg(code) {
  const cUp = String(code || '').toUpperCase();
  for (const st of WORLD_STAGE_CONFIGS) {
    for (const c of st.countries) {
      if (c.code === cUp) return c;
    }
  }
  return null;
}

function computeWorldUsdEquity(countryCfg) {
  if (!countryCfg) return null;
  const eqVals = getWorldSeries(countryCfg.eq);
  if (!eqVals || eqVals.length < 2) return null;
  if (countryCfg.code === 'US') return eqVals; // S&P 500 is already in USD
  const fxVals = getWorldSeries(countryCfg.fx);
  if (!fxVals || fxVals.length < 2) return null;

  const isDirect = countryCfg.fx.mode === 'fx_direct';
  const out = [];
  let fi = 0;
  for (let i = 0; i < eqVals.length; i++) {
    const [ed, ev] = eqVals[i];
    if (ev == null || !Number.isFinite(ev) || ev <= 0) continue;
    while (fi + 1 < fxVals.length && fxVals[fi + 1][0] <= ed) fi++;
    if (fxVals[fi][0] > ed) continue;
    const gapDays = (Date.parse(ed + 'T00:00:00Z') - Date.parse(fxVals[fi][0] + 'T00:00:00Z')) / 86400000;
    if (gapDays > 7) continue;
    const fv = fxVals[fi][1];
    if (fv == null || !Number.isFinite(fv) || fv <= 0) continue;
    const usdVal = isDirect ? (ev * fv) : (ev / fv);
    const rounded = usdVal < 1 ? +usdVal.toFixed(5) : (usdVal < 100 ? +usdVal.toFixed(3) : +usdVal.toFixed(2));
    out.push([ed, rounded]);
  }
  return out.length >= 2 ? out : null;
}

function computeWorldSpreadBp(specA, specB) {
  const arrA = getWorldSeries(specA);
  const arrB = getWorldSeries(specB);
  if (!arrA || !arrB || arrA.length < 2 || arrB.length < 2) return null;
  const startDt = arrA[0][0] > arrB[0][0] ? arrA[0][0] : arrB[0][0];
  const dateSet = new Set();
  for (const [d] of arrA) if (d >= startDt) dateSet.add(d);
  for (const [d] of arrB) if (d >= startDt) dateSet.add(d);
  const dates = [...dateSet].sort();

  const out = [];
  let ia = 0, ib = 0;
  for (const d of dates) {
    while (ia + 1 < arrA.length && arrA[ia + 1][0] <= d) ia++;
    while (ib + 1 < arrB.length && arrB[ib + 1][0] <= d) ib++;
    if (arrA[ia][0] > d || arrB[ib][0] > d) continue;
    const ts = Date.parse(d + 'T00:00:00Z');
    const gapA = (ts - Date.parse(arrA[ia][0] + 'T00:00:00Z')) / 86400000;
    const gapB = (ts - Date.parse(arrB[ib][0] + 'T00:00:00Z')) / 86400000;
    if (gapA > 7 || gapB > 7) continue;
    const va = arrA[ia][1], vb = arrB[ib][1];
    if (va == null || vb == null || !Number.isFinite(va) || !Number.isFinite(vb)) continue;
    out.push([d, +((va - vb) * 100).toFixed(1)]);
  }
  return out.length >= 2 ? out : null;
}

function medianGapToFrequency(vals) {
  if (!vals || vals.length < 5) return 'unknown';
  const recent = vals.slice(-10);
  const gaps = [];
  for (let i = 1; i < recent.length; i++) {
    gaps.push((new Date(recent[i][0]) - new Date(recent[i-1][0])) / 86400000);
  }
  gaps.sort((a, b) => a - b);
  const mg = gaps[Math.floor(gaps.length / 2)] || 1;
  if (mg < 2) return 'daily';
  if (mg < 10) return 'weekly';
  if (mg < 50) return 'monthly';
  if (mg < 120) return 'quarterly';
  return 'annual';
}

function gradeFreshness(daysSince, frequency) {
  if (daysSince == null) return 'unknown';
  const t = {
    daily:     { fresh: 3,  due: 5,   stale: 10 },
    weekly:    { fresh: 10, due: 14,  stale: 21 },
    monthly:   { fresh: 40, due: 50,  stale: 65 },
      quarterly: { fresh: 100, due: 120, stale: 150 },
    annual:    { fresh: 380, due: 400, stale: 420 },
    unknown:   { fresh: 30, due: 60,  stale: 90 },
  };
  const th = t[frequency] || t.unknown;
  if (daysSince <= th.fresh) return 'fresh';
  if (daysSince <= th.due) return 'due';
  if (daysSince <= th.stale) return 'stale';
  return 'very_stale';
}

function getClosestPrior(data, targetDate) {
  for (let i = data.length - 1; i >= 0; i--) {
    if (data[i][0] <= targetDate) return data[i][1];
  }
  return null;
}

function getYearAgoValue(vals, currentIndex) {
  const [date] = vals[currentIndex];
  const yr = parseInt(date.slice(0,4)) - 1;
  const target = `${yr}${date.slice(4)}`;
  // Find index near target
  for (let i = currentIndex; i >= 0; i--) {
    if (vals[i][0] <= target) {
      if (Math.abs(new Date(vals[i][0]) - new Date(target)) < 20 * 86400000) return vals[i][1];
      break;
    }
  }
  return null;
}

// ============================================
// BUILD DASHBOARD RESPONSE
// ============================================
function buildYieldCurveHistory() {
  try {
    const TENORS = [
      { series: 'DGS3MO', label: '3M' },
      { series: 'DGS1',   label: '1Y' },
      { series: 'DGS2',   label: '2Y' },
      { series: 'DGS3',   label: '3Y' },
      { series: 'DGS5',   label: '5Y' },
      { series: 'DGS7',   label: '7Y' },
      { series: 'DGS10',  label: '10Y' },
      { series: 'DGS20',  label: '20Y' },
      { series: 'DGS30',  label: '30Y' },
    ];
    const maps = {};
    for (const t of TENORS) {
      const vals = store.fred[t.series] || [];
      maps[t.series] = new Map(vals.map(([d, v]) => [d, v]));
    }
    const allDates = (store.fred['DGS10'] || []).map(([d]) => d);
    const history = [];
    for (const date of allDates) {
      const curve = [];
      for (const t of TENORS) {
        const v = maps[t.series].get(date);
        if (v == null) continue;
        curve.push({ tenor: t.label, rate: v });
      }
      if (curve.length >= 4) history.push([date, curve]);
    }
    const result = history.filter((_, i) => i % 5 === 0 || i === history.length - 1);
    console.log(`  📐 Yield curve history: ${result.length} weekly snapshots (${result[0]?.[0]} → ${result[result.length-1]?.[0]})`);
    return result;
  } catch (e) {
    console.error('  ❌ buildYieldCurveHistory error:', e.message);
    return [];
  }
}

function buildDashboard() {
  // Helper: pick the source with the most recent data point
  function pickBest(fredKey, yahooKey) {
    const f = fredKey && store.fred[fredKey];
    const y = yahooKey && store.yahoo[yahooKey];
    if (!f && !y) return null;
    if (!f) return y;
    if (!y) return f;
    const fDate = f.length ? f[f.length - 1][0] : '';
    const yDate = y.length ? y[y.length - 1][0] : '';
    return yDate >= fDate ? y : f;
  }

  // Get current DFF for futures implied-rate diff
  const dffVals = store.fred['DFF'];
  const currentDFF = dffVals && dffVals.length ? dffVals[dffVals.length - 1][1] : null;

  // Align T10YIE to same last date as DGS10 so table shows the same breakeven change
  const _dgs10Last = (store.fred['DGS10']||[]).reduce((a,[d]) => d > a ? d : a, '');
  // Align T10Y3M spread to min of DGS10 and DGS3MO so components and spread show same date
  const _dgs3moLast = (store.fred['DGS3MO']||[]).reduce((a,[d]) => d > a ? d : a, '');
  const _spreadClipDate = _dgs10Last && _dgs3moLast ? (_dgs10Last < _dgs3moLast ? _dgs10Last : _dgs3moLast) : (_dgs10Last || _dgs3moLast);

  const rates = RATE_ROWS.map(r => {
    let vals = [];
    if (r.computed === 'spread' || r.computed === 'spread_pct' || r.computed === 'real_yoy' || r.computed === 'ratio') {
      const dataA = store.fred[r.a];
      const dataB = store.fred[r.b];
      if (dataA && dataB) {
        const mapB = new Map(dataB.map(([d, v]) => [d, v]));
        for (const [date, valA] of dataA) {
          const valB = mapB.get(date) || getClosestPrior(dataB, date);
          if (valB != null) {
            if (r.computed === 'spread') vals.push([date, valA - valB]);
            else if (r.computed === 'spread_pct') vals.push([date, (valA - valB) * 100]); 
            else if (r.computed === 'ratio') vals.push([date, (valA / valB) * 100]);
            else if (r.computed === 'real_yoy') {
              vals.push([date, valA / valB]);
            }
          }
        }
      }
    } else if (r.computed === 'fed_path_12m') {
      const pathHist = store.valuation['FED_PATH_HISTORY'] || [];
      for (const [dateStr, pathArray] of pathHist) {
        if (!pathArray || !pathArray.length) continue;
        const currentRate = pathArray[0].rate;
        const forwardRate = pathArray.length > 11 ? pathArray[11].rate : pathArray[pathArray.length-1].rate;
        vals.push([dateStr, (forwardRate - currentRate) * 100]);
      }
    } else {
      vals = pickBest(r.series, r.yahoo);
    }

    // Clip T10YIE to same last date as DGS10 for date-aligned breakeven calculation
    if (r.series === 'T10YIE' && vals && _dgs10Last) {
      vals = vals.filter(([d]) => d <= _dgs10Last);
    }
    // Clip T10Y3M spread to same date as its components (DGS10 & DGS3MO)
    if (r.series === 'T10Y3M' && vals && _spreadClipDate) {
      vals = vals.filter(([d]) => d <= _spreadClipDate);
    }

    // bpValue: multiply raw values ×100 (e.g. spread 1.93% → 193 bp)
    if (r.bpValue && vals) vals = vals.map(([d, v]) => [d, +(v * 100).toFixed(2)]);

    // Fed Fund Futures: convert price → implied rate (100 - price)
    if (r.unit === 'futures' && vals) {
      const impliedVals = vals.map(([d, v]) => [d, +(100 - v).toFixed(4)]);
      const m = calcMetrics(impliedVals, true); 
      const impliedRate = m ? m.current : null;
      const diffBP = (impliedRate != null && currentDFF != null)
        ? +((impliedRate - currentDFF) * 100).toFixed(1)
        : null;
      const bpChanges = {};
      if (m) for (const [p, v] of Object.entries(m.changes)) bpChanges[p] = v != null ? +(v * 100).toFixed(1) : null;
      return {
        id: r.id, label: r.label,
        unit: 'futures',
        chartKey: r.yahoo || '',
        current: impliedRate,
        diffBP,
        zscore: m?.zscore ?? null,
        zscoreAll: m?.zscoreAll ?? null,
        changes: bpChanges,
        absoluteChanges: true,
      };
    }

    const alreadyBp = (r.unit === 'bp' && !r.bpValue);
    const m = calcMetrics(vals, r.bpChanges || !!r.bpValue || alreadyBp || !!r.absoluteChanges);
    const chartKey = r.computed === 'spread_pct'
      ? `spread:${r.a}:${r.b}:_pct`
      : (r.computed ? `spread:${r.a}:${r.b}` : (r.series || r.yahoo || ''));
    let changes = m?.changes || {};
    if (r.bpChanges && m) {
      changes = {};
      for (const [p, v] of Object.entries(m.changes)) changes[p] = v != null ? +(v * 100).toFixed(1) : null;
    }
    return { id: r.id, label: r.label, unit: r.unit, chartKey, bpChanges: r.bpChanges || false, absoluteChanges: r.absoluteChanges || false,
      ...(m || { current:null, zscore:null, zscoreAll:null, changes:{} }), changes };
  });

  const commodities = COMMODITY_ROWS.map(r => {
    const vals = r.valuation ? store.valuation[r.valuation] : pickBest(r.series, r.yahoo);
    const m = calcMetrics(vals);
    const chartKey = r.valuation ? ('val:' + r.valuation) : (r.yahoo || r.series || '');
    const extra = (r.valuation && vals?.length) ? { lastDate: vals[vals.length - 1][0] } : {};
    return { id: r.id, label: r.label, unit: r.unit || '$', chartKey, ...extra, ...(m || { current:null, zscore:null, zscoreAll:null, changes:{} }) };
  });

  const economy = ECONOMY_ROWS.map(r => {
    let vals = [];
    if (r.valuation) {
      vals = store.valuation[r.valuation];
    } else if (r.computed === 'real_yoy' || r.computed === 'ratio' || r.computed === 'spread_pp') {
      const dataA = store.fred[r.a];
      const dataB = store.fred[r.b];
      if (dataA && dataB) {
        const mapB = new Map(dataB.map(([d, v]) => [d, v]));
        for (const [date, valA] of dataA) {
          const valB = mapB.get(date) ?? getClosestPrior(dataB, date);
          if (valB != null) {
            if (r.computed === 'ratio') vals.push([date, (valA / valB) * 100]);
            else if (r.computed === 'real_yoy') vals.push([date, valA / valB]);
            else if (r.computed === 'spread_pp') vals.push([date, +(valA - valB).toFixed(2)]);
          }
        }
      }
    } else {
      vals = store.fred[r.series];
    }
    const econChartKey = r.valuation ? ('val:' + r.valuation)
      : (r.computed === 'spread_pp' ? `spread:${r.a}:${r.b}` : r.series);
    if (!vals || vals.length === 0) return { id: r.id, label: r.label, unit: r.unit, chartKey: econChartKey, current:null, zscore:null, zscoreAll:null, changes:{} };

    if (r.transform === 'yoy' || r.computed === 'real_yoy') {
      const yoyVals = [];
      for (let i = 0; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prevVal = getYearAgoValue(vals, i);
        if (prevVal && prevVal !== 0) yoyVals.push([date, +((val / prevVal - 1) * 100).toFixed(4)]);
      }
      vals = yoyVals;
    } else if (r.transform === '÷1000') {
      vals = vals.map(([d, v]) => [d, +(v / 1000).toFixed(3)]);
    } else if (r.transform === 'mom_pct') {
      const momVals = [];
      for (let i = 1; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 1][1];
        if (prev && prev !== 0) momVals.push([date, +((val / prev - 1) * 100).toFixed(4)]);
      }
      vals = momVals;
    } else if (r.transform === 'mom_abs') {
      const momVals = [];
      for (let i = 1; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 1][1];
        if (prev != null) momVals.push([date, +(val - prev).toFixed(1)]);
      }
      vals = momVals;
    } else if (r.transform === 'ann_1m') {
      const annVals = [];
      for (let i = 1; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 1][1];
        if (prev && prev > 0 && val > 0) {
          annVals.push([date, +((Math.pow(val / prev, 12) - 1) * 100).toFixed(4)]);
        }
      }
      vals = annVals;
    } else if (r.transform === 'ann_3m') {
      const annVals = [];
      for (let i = 3; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 3][1];
        if (prev && prev > 0 && val > 0) {
          annVals.push([date, +((Math.pow(val / prev, 4) - 1) * 100).toFixed(4)]);
        }
      }
      vals = annVals;
    } else if (r.transform === 'ann_6m') {
      const annVals = [];
      for (let i = 6; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 6][1];
        if (prev && prev > 0 && val > 0) {
          annVals.push([date, +((Math.pow(val / prev, 2) - 1) * 100).toFixed(4)]);
        }
      }
      vals = annVals;
    } else if (r.transform === 'M→T') {
      vals = vals.map(([d, v]) => [d, +(v / 1_000_000).toFixed(4)]);
    } else if (r.transform === 'B→T') {
      vals = vals.map(([d, v]) => [d, +(v / 1000).toFixed(4)]);
    }
    if (r.postScale && vals) vals = vals.map(([d, v]) => [d, +(v * r.postScale).toFixed(2)]);

    const m = calcMetrics(vals, !!r.absoluteChanges);
    const lastObsDate = vals && vals.length ? vals[vals.length - 1][0] : null;
    const frequency = medianGapToFrequency(vals);
    const daysSinceObs = lastObsDate ? Math.floor((Date.now() - new Date(lastObsDate + 'T00:00:00Z').getTime()) / 86400000) : null;
    const freshness = gradeFreshness(daysSinceObs, frequency);
    let dynEconLabel = r.label;
    if (m && m.current != null) {
      if (r.id === 'bofa_fms_cash') {
        if (m.current <= 4.0) dynEconLabel = `${r.label} 🔴 阶段顶警告(≤4.0%)`;
        else if (m.current >= 5.3) dynEconLabel = `${r.label} 🟢 铁底抄底区(≥5.3%)`;
        else dynEconLabel = `${r.label} ⚪ 常态区间`;
      } else if (r.id === 'finra_margin_yoy' && vals && vals.length >= 12) {
        const max12 = Math.max(...vals.slice(-12).map(v => v[1]));
        if (max12 > 45.0 && m.current <= max12 - 10.0) dynEconLabel = `${r.label} 🔴 狂热见顶回落(12M峰${max12.toFixed(1)}%)`;
        else if (m.current > 40.0) dynEconLabel = `${r.label} 🟠 杠杆狂热区(>40%)`;
        else if (m.current <= -15.0) dynEconLabel = `${r.label} 🟢 去杠杆铁底区(≤-15%)`;
        else dynEconLabel = `${r.label} ⚪ 常态扩张`;
      } else if ((r.id === 'cftc_es_am_net' || r.id === 'cftc_nq_lev_net') && vals && vals.length >= 52) {
        const w = vals.slice(-156).map(v => v[1]);
        const mean = w.reduce((a, b) => a + b, 0) / w.length;
        const std = Math.sqrt(w.reduce((a, b) => a + (b - mean) ** 2, 0) / w.length) || 1;
        const z = (m.current - mean) / std;
        const zStr = `${z >= 0 ? '+' : ''}${z.toFixed(1)}σ`;
        if (r.id === 'cftc_es_am_net') {
          if (z >= 1.2) dynEconLabel = `${r.label} 🔴 机构多头拥挤(3Y Z=${zStr})`;
          else if (z <= -1.2) dynEconLabel = `${r.label} 🟢 机构砍仓铁底(3Y Z=${zStr})`;
          else dynEconLabel = `${r.label} ⚪ 持仓中性(3Y Z=${zStr})`;
        } else {
          if (z >= 1.2) dynEconLabel = `${r.label} 🔴 对冲基金拥挤(3Y Z=${zStr})`;
          else if (z <= -1.2) dynEconLabel = `${r.label} 🟢 对冲基金极空(3Y Z=${zStr})`;
          else dynEconLabel = `${r.label} ⚪ 持仓中性(3Y Z=${zStr})`;
        }
      }
    }
    return { id: r.id, label: dynEconLabel, unit: r.unit, chartKey: econChartKey, lastObsDate, frequency, daysSinceObs, freshness, ...(m || { current:null, zscore:null, zscoreAll:null, changes:{} }) };
  });

  const macroTransmission = MACRO_TRANSMISSION_ROWS.map(r => {
    let vals = [];
    if (r.valuation) {
      vals = store.valuation[r.valuation];
    } else if (r.computed === 'real_yoy' || r.computed === 'ratio') {
      const dataA = store.fred[r.a];
      const dataB = store.fred[r.b];
      if (dataA && dataB) {
        const mapB = new Map(dataB.map(([d, v]) => [d, v]));
        for (const [date, valA] of dataA) {
          const valB = mapB.get(date) || getClosestPrior(dataB, date);
          if (valB != null) {
            if (r.computed === 'ratio') vals.push([date, (valA / valB) * 100]);
            else if (r.computed === 'real_yoy') vals.push([date, valA / valB]);
          }
        }
      }
    } else {
      vals = store.fred[r.series];
    }
    if (!vals || vals.length === 0) return { id: r.id, label: r.label, unit: r.unit, chartKey: r.series, current:null, zscore:null, zscoreAll:null, changes:{} };
    if (r.transform === 'yoy' || r.computed === 'real_yoy') {
      const yoyVals = [];
      for (let i = 0; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prevVal = getYearAgoValue(vals, i);
        if (prevVal && prevVal !== 0) yoyVals.push([date, +((val / prevVal - 1) * 100).toFixed(4)]);
      }
      vals = yoyVals;
    } else if (r.transform === '÷1000') {
      vals = vals.map(([d, v]) => [d, +(v / 1000).toFixed(3)]);
    } else if (r.transform === 'mom_abs') {
      const momVals = [];
      for (let i = 1; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 1][1];
        if (prev != null) momVals.push([date, +(val - prev).toFixed(1)]);
      }
      vals = momVals;
    } else if (r.transform === 'mom_pct') {
      const momVals = [];
      for (let i = 1; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 1][1];
        if (prev && prev !== 0) momVals.push([date, +((val / prev - 1) * 100).toFixed(4)]);
      }
      vals = momVals;
    } else if (r.transform === 'ann_1m') {
      // 1-month annualized: (current / prev_1m)^12 - 1
      const annVals = [];
      for (let i = 1; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 1][1];
        if (prev && prev > 0 && val > 0) {
          annVals.push([date, +((Math.pow(val / prev, 12) - 1) * 100).toFixed(4)]);
        }
      }
      vals = annVals;
    } else if (r.transform === 'ann_3m') {
      // 3-month annualized: (current / prev_3m)^4 - 1
      const annVals = [];
      for (let i = 3; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 3][1];
        if (prev && prev > 0 && val > 0) {
          annVals.push([date, +((Math.pow(val / prev, 4) - 1) * 100).toFixed(4)]);
        }
      }
      vals = annVals;
    } else if (r.transform === 'ann_6m') {
      // 6-month annualized: (current / prev_6m)^2 - 1
      const annVals = [];
      for (let i = 6; i < vals.length; i++) {
        const [date, val] = vals[i];
        const prev = vals[i - 6][1];
        if (prev && prev > 0 && val > 0) {
          annVals.push([date, +((Math.pow(val / prev, 2) - 1) * 100).toFixed(4)]);
        }
      }
      vals = annVals;
    } else if (r.transform === 'M→T') {
      vals = vals.map(([d, v]) => [d, +(v / 1_000_000).toFixed(4)]);
    } else if (r.transform === 'B→T') {
      vals = vals.map(([d, v]) => [d, +(v / 1000).toFixed(4)]);
    }
    if (r.postScale && vals) vals = vals.map(([d, v]) => [d, +(v * r.postScale).toFixed(2)]);
    const m = calcMetrics(vals, !!r.absoluteChanges);
    // Freshness metadata
    const lastObsDate = vals && vals.length ? vals[vals.length - 1][0] : null;
    const frequency = medianGapToFrequency(vals);
    const daysSinceObs = lastObsDate ? Math.floor((Date.now() - new Date(lastObsDate + 'T00:00:00Z').getTime()) / 86400000) : null;
    const freshness = gradeFreshness(daysSinceObs, frequency);
    // Dynamic SLOOS classification based on Fed's official bands
    let dynLabel = r.label;
    if (r.sloosType && m && m.current != null) {
      const v = Math.abs(m.current);
      let magnitude;
      if (v < 5) magnitude = '基本不变';
      else if (v < 10) magnitude = '小幅';
      else if (v < 20) magnitude = '中等';
      else magnitude = '大幅';
      if (r.sloosType === 'standards') {
        const dir = m.current > 0 ? '收紧' : m.current < 0 ? '放宽' : '';
        dynLabel = `${r.label} ${magnitude === '基本不变' ? magnitude : magnitude + dir}`;
      } else if (r.sloosType === 'demand') {
        const dir = m.current > 0 ? '增强' : m.current < 0 ? '减弱' : '';
        dynLabel = `${r.label} ${magnitude === '基本不变' ? magnitude : magnitude + dir}`;
      }
    }
    return { id: r.id, label: dynLabel, unit: r.unit, chartKey: r.series, lastObsDate, frequency, daysSinceObs, freshness, ...(m || { current:null, zscore:null, zscoreAll:null, changes:{} }) };
  });

  // Valuation items to inject after S&P 500
  const VALUATION_ITEMS = [
    { id: 'SP500_PE',        label: '  └ S&P 500 PE Ratio',           unit: 'x' },
    { id: 'SHILLER_CAPE',    label: '  └ Shiller CAPE Ratio',          unit: 'x' },
    { id: 'SP500_EPS_GROWTH',label: '  └ S&P 500 EPS Growth (YoY)',    unit: '%', absoluteChanges: true },
    { id: 'BOFA_FMS_CASH',   label: '  └ BofA FMS 基金现金水位',       unit: '%', absoluteChanges: true },
    { id: 'FINRA_MARGIN_YOY',label: '  └ FINRA 融资杠杆同比 (Margin YoY)', unit: '%', absoluteChanges: true },
    { id: 'CFTC_ES_AM_NET',  label: '  └ CFTC 标普期货机构净多 (%OI)', unit: '%', absoluteChanges: true },
    { id: 'CFTC_NQ_LEV_NET', label: '  └ CFTC 纳指期货对冲基金净多 (%OI)', unit: '%', absoluteChanges: true },
  ];

  let synthPeSeries = store.valuation['SP500_PE'];
  let synthCapeSeries = store.valuation['SHILLER_CAPE'];

  const stocks = STOCK_GROUPS.map(g => {
    const items = [];
    for (const i of g.items) {
      const vals = pickBest(i.series, i.yahoo);
      const m = calcMetrics(vals);
      const chartKey = i.yahoo || i.series || '';
      const fallbackId = i.yahoo ? i.yahoo.replace('^', '').toLowerCase() : null;
      items.push({ id: i.id || fallbackId, label: i.label, unit: '$', chartKey, ...(m || { current:null, zscore:null, zscoreAll:null, changes:{} }) });

      // Inject valuation rows after S&P 500
      // Synthesize daily PE and CAPE using daily S&P price + last known EPS/CAPE anchor
      if (i.label === 'S&P 500') {
        const spDaily = store.yahoo['^GSPC'];
        
        // --- Daily PE Synthesis ---
        const peMonthly = store.valuation['SP500_PE'];
        let peDailyVals = peMonthly; // fallback to monthly
        if (spDaily && spDaily.length > 20 && peMonthly && peMonthly.length > 5) {
          // Find last known PE anchor point and derive implied trailing EPS
          // EPS = Price / PE at anchor date
          const lastPeDate = peMonthly[peMonthly.length - 1][0];
          const lastPeVal = peMonthly[peMonthly.length - 1][1];
          // Find S&P price on or near last PE date
          let anchorPrice = null;
          for (let k = spDaily.length - 1; k >= 0; k--) {
            if (spDaily[k][0] <= lastPeDate) { anchorPrice = spDaily[k][1]; break; }
          }
          if (anchorPrice && lastPeVal > 0) {
            const impliedEps = anchorPrice / lastPeVal;
            // Build daily PE = daily_price / implied_EPS
            // Keep monthly history, then append daily estimates after last PE date
            const dailyPe = [...peMonthly];
            const peSet = new Set(peMonthly.map(v => v[0]));
            for (const [d, p] of spDaily) {
              if (d > lastPeDate && !peSet.has(d)) {
                dailyPe.push([d, +(p / impliedEps).toFixed(2)]);
              }
            }
            dailyPe.sort((a, b) => a[0].localeCompare(b[0]));
            peDailyVals = dailyPe;
          }
        }
        
        // --- Daily CAPE Synthesis ---
        const capeMonthly = store.valuation['SHILLER_CAPE'];
        let capeDailyVals = capeMonthly; // fallback to monthly
        if (spDaily && spDaily.length > 20 && capeMonthly && capeMonthly.length > 5) {
          const lastCapeDate = capeMonthly[capeMonthly.length - 1][0];
          const lastCapeVal = capeMonthly[capeMonthly.length - 1][1];
          // Find S&P price on or near last CAPE date
          let capeAnchorPrice = null;
          for (let k = spDaily.length - 1; k >= 0; k--) {
            if (spDaily[k][0] <= lastCapeDate) { capeAnchorPrice = spDaily[k][1]; break; }
          }
          if (capeAnchorPrice && capeAnchorPrice > 0 && lastCapeVal > 0) {
            // daily CAPE ≈ last_CAPE × (today_price / anchor_price)
            // because CAPE denominator (10yr avg earnings) barely changes day-to-day
            const dailyCape = [...capeMonthly];
            const capeSet = new Set(capeMonthly.map(v => v[0]));
            for (const [d, p] of spDaily) {
              if (d > lastCapeDate && !capeSet.has(d)) {
                dailyCape.push([d, +(lastCapeVal * (p / capeAnchorPrice)).toFixed(2)]);
              }
            }
            dailyCape.sort((a, b) => a[0].localeCompare(b[0]));
            capeDailyVals = dailyCape;
          }
        }
        
        synthPeSeries = peDailyVals;
        synthCapeSeries = capeDailyVals;
        // Build lookup for synthesized series
        const synthVals = { 'SP500_PE': peDailyVals, 'SHILLER_CAPE': capeDailyVals };
        
        for (const vi of VALUATION_ITEMS) {
          let vvals = synthVals[vi.id] || store.valuation[vi.id];
          const vm = calcMetrics(vvals, !!vi.absoluteChanges);
          const unit = vi.unit;
          const lastObsDate = vvals && vvals.length ? vvals[vvals.length - 1][0] : null;
          const daysSinceObs = lastObsDate ? Math.floor((Date.now() - new Date(lastObsDate + 'T00:00:00Z').getTime()) / 86400000) : null;
          const isSynthesized = synthVals[vi.id] && synthVals[vi.id] !== store.valuation[vi.id];
          let vLabel = vi.label;
          if (vm && vm.current != null) {
            if (vi.id === 'BOFA_FMS_CASH') {
              if (vm.current <= 4.0) vLabel = `${vi.label} 🔴 阶段顶警告(≤4.0%)`;
              else if (vm.current >= 5.3) vLabel = `${vi.label} 🟢 铁底抄底区(≥5.3%)`;
              else vLabel = `${vi.label} ⚪ 常态区间`;
            } else if (vi.id === 'FINRA_MARGIN_YOY' && vvals && vvals.length >= 12) {
              const max12 = Math.max(...vvals.slice(-12).map(v => v[1]));
              if (max12 > 45.0 && vm.current <= max12 - 10.0) vLabel = `${vi.label} 🔴 狂热见顶回落(12M峰${max12.toFixed(1)}%)`;
              else if (vm.current > 40.0) vLabel = `${vi.label} 🟠 杠杆狂热区(>40%)`;
              else if (vm.current <= -15.0) vLabel = `${vi.label} 🟢 去杠杆铁底区(≤-15%)`;
              else vLabel = `${vi.label} ⚪ 常态扩张`;
            } else if ((vi.id === 'CFTC_ES_AM_NET' || vi.id === 'CFTC_NQ_LEV_NET') && vvals && vvals.length >= 52) {
              const w = vvals.slice(-156).map(v => v[1]);
              const mean = w.reduce((a, b) => a + b, 0) / w.length;
              const std = Math.sqrt(w.reduce((a, b) => a + (b - mean) ** 2, 0) / w.length) || 1;
              const z = (vm.current - mean) / std;
              const zStr = `${z >= 0 ? '+' : ''}${z.toFixed(1)}σ`;
              if (vi.id === 'CFTC_ES_AM_NET') {
                if (z >= 1.2) vLabel = `${vi.label} 🔴 机构多头拥挤(3Y Z=${zStr})`;
                else if (z <= -1.2) vLabel = `${vi.label} 🟢 机构砍仓铁底(3Y Z=${zStr})`;
                else vLabel = `${vi.label} ⚪ 持仓中性(3Y Z=${zStr})`;
              } else {
                if (z >= 1.2) vLabel = `${vi.label} 🔴 对冲基金拥挤(3Y Z=${zStr})`;
                else if (z <= -1.2) vLabel = `${vi.label} 🟢 对冲基金极空(3Y Z=${zStr})`;
                else vLabel = `${vi.label} ⚪ 持仓中性(3Y Z=${zStr})`;
              }
            }
          }
          items.push({ id: vi.id, label: vLabel, unit, chartKey: 'val:' + vi.id, lastObsDate, daysSinceObs, synthesized: isSynthesized || undefined, ...(vm || { current:null, zscore:null, zscoreAll:null, changes:{} }) });
        }
      }
    }
    return { group: g.name, items };
  });

  const valItems = stocks.flatMap(g => g.items).filter(i => i.id && VALUATION_ITEMS.some(vi => vi.id === i.id));

  // Luxury Market section (Secondary Watch Market + Pure Luxury Composites + Global Bellwethers)
  const luxury = LUXURY_GROUPS.map(g => {
    const items = g.items.map(i => {
      let vals = null;
      let chartKey = '';
      if (i.valuation) {
        vals = store.valuation[i.valuation];
        chartKey = 'val:' + i.valuation;
      } else if (i.computed === 'lux_composite') {
        vals = computeLuxuryComposite();
        chartKey = 'lux:composite';
      } else if (i.computed === 'lux_kshape') {
        vals = computeLuxuryKShape();
        chartKey = 'lux:kshape';
      } else if (i.yahoo) {
        vals = store.yahoo[i.yahoo];
        chartKey = i.yahoo;
      }
      const m = calcMetrics(vals, !!i.absoluteChanges);
      const lastObsDate = vals && vals.length ? vals[vals.length - 1][0] : null;
      const daysSinceObs = lastObsDate ? Math.floor((Date.now() - new Date(lastObsDate + 'T00:00:00Z').getTime()) / 86400000) : null;
      return {
        id: i.id,
        label: i.label,
        unit: i.unit || '$',
        chartKey,
        absoluteChanges: !!i.absoluteChanges,
        lastObsDate,
        daysSinceObs,
        ...(m || { current:null, zscore:null, zscoreAll:null, changes:{} }),
      };
    });
    return { group: g.name, items };
  });

  // AI Credit & CDS section (Daily USD Bond Yields/Spreads + Official DTCC 5Y CDS)
  const aiCredit = AI_CREDIT_GROUPS.map(g => {
    const items = g.items.map(i => {
      const vals = i.valuation ? store.valuation[i.valuation] : null;
      const chartKey = i.valuation ? ('val:' + i.valuation) : '';
      const isAbs = !!i.bpChanges || i.unit === 'bp' || !!i.absoluteChanges;
      const m = calcMetrics(vals, isAbs);
      let changes = m?.changes || {};
      if (i.bpChanges && m) {
        changes = {};
        for (const [p, v] of Object.entries(m.changes)) changes[p] = v != null ? +(v * 100).toFixed(1) : null;
      }
      const lastObsDate = vals && vals.length ? vals[vals.length - 1][0] : null;
      const daysSinceObs = lastObsDate ? Math.floor((Date.now() - new Date(lastObsDate + 'T00:00:00Z').getTime()) / 86400000) : null;
      return {
        id: i.id,
        label: i.label,
        unit: i.unit || 'bp',
        chartKey,
        bpChanges: !!i.bpChanges,
        absoluteChanges: isAbs,
        lastObsDate,
        daysSinceObs,
        ...(m || { current:null, zscore:null, zscoreAll:null, changes:{} }),
        changes,
      };
    });
    return { group: g.name, items };
  });
  
  // Bank Equity Stress Injection (SP500 vs KRE outperformance over 6M)
  const sp500Item = stocks.flatMap(g => g.items).find(i => i.label === 'S&P 500');
  const kreItem = stocks.flatMap(g => g.items).find(i => i.label === 'KRE 区域银行');
  let bank_equity_stress_val = null;
  if (sp500Item && kreItem && sp500Item.changes && kreItem.changes) {
    const sp500_6m = sp500Item.changes['6m'];
    const kre_6m = kreItem.changes['6m'];
    if (sp500_6m != null && kre_6m != null) {
      bank_equity_stress_val = (sp500_6m - kre_6m); 
    }
  }
  const bankEquityStressInd = { id: 'bank_equity_stress', current: bank_equity_stress_val, daysSinceObs: kreItem ? kreItem.daysSinceObs : null, lastObsDate: kreItem ? kreItem.lastObsDate : null, label: 'Bank Equity Stress (SP500 - KRE)' };
  
  const vixItem = stocks.flatMap(g => g.items).find(i => i.id === 'VIX');

  const allDataList = [...economy, ...macroTransmission, ...rates, ...valItems, bankEquityStressInd];
  if (vixItem) allDataList.push(vixItem);
  // Add stock and commodity items for V2 horizon engine
  const allStockItems = stocks.flatMap(g => g.items).filter(i => i.id !== 'VIX'); // VIX already added
  allDataList.push(...allStockItems);
  allDataList.push(...commodities);
  
  const diagnosticEngineOutput = evaluateDiagnostics(allDataList);

  const resPayload = {
    meta: {
      schemaVersion: '2.0.0',
      rulebookVersion: '2.0.0',
      engineVersion: '2.0.0',
      generatedAt: new Date().toISOString(),
      asOf: new Date().toISOString().split('T')[0],
      vintageMode: 'latest_available',
      featureFlags: {
        ruleEngineV2: true,
        pca: false,
        inflationForecast: false
      }
    },
    engineStatus: {
      coreDiagnosis: 'ok',
      qqqStrategy: 'ok'
    },
    updated: new Date().toISOString(),
    fredLoaded: Object.keys(store.fred).length,
    yahooLoaded: Object.keys(store.yahoo).length,
    rates, commodities, stocks, luxury, aiCredit,
    fedPathHistory: store.valuation['FED_PATH_HISTORY'] || [],
    fedPricing: computeFedPricing(),
    vixRatio: (() => {
      const vr = computeVixRatioSeries();
      if (!vr.length) return null;
      const last = vr[vr.length - 1];
      const prev = vr.length >= 2 ? vr[vr.length - 2] : null;
      const peak5 = vr.slice(-5).reduce((mx, p) => (p[1] > mx[1] ? p : mx), vr[vr.length - 1]);
      const vixArr = store.yahoo['^VIX'] || [], v3Arr = store.yahoo['^VIX3M'] || [];
      return {
        value: last[1], date: last[0],
        delta1d: prev ? +(last[1] - prev[1]).toFixed(3) : null,
        peak5d: peak5[1], peak5dDate: peak5[0],
        vix: vixArr.length ? vixArr[vixArr.length - 1][1] : null,
        vix3m: v3Arr.length ? v3Arr[v3Arr.length - 1][1] : null,
        inverted: last[1] >= 1.0,
        chartKey: 'vix_ratio',
      };
    })(),
    yieldCurveHistory: buildYieldCurveHistory(),
    sepHistory: (store.valuation['SEP_HISTORY'] || []).filter(([_d, curve]) => curve.length >= 3),
    sepCorePceHistory: (store.valuation['SEP_CORE_PCE_HISTORY'] || []).filter(([_d, curve]) => curve.length >= 2),
    macroState: economy, economy, macroTransmission,
    // conclusions removed — user requested deletion
    cycleAnalysis: generateCycleAnalysis(economy, macroTransmission, rates),
    diagnostics: diagnosticEngineOutput,
    leverageTrafficLight: buildLeverageTrafficLight(synthCapeSeries, synthPeSeries)
  };
  
  if (ENABLE_PCA) {
    resPayload.factorModel = loadFactorModel();
  }
  if (ENABLE_INFLATION_FORECAST) {
    resPayload.inflationForecast = loadInflationForecast();
  }

  // V2 Rule Engine Injection (Shadow Run)
  if (USE_RULE_ENGINE_V2) {
    try {
      const ruleEngine = require('./lib/rule_engine');
      const horizonEngine = require('./lib/horizon_engine');
      const registryPath = require('path').join(__dirname, 'config/indicator_registry.json');
      let registry = {};
      try { registry = JSON.parse(require('fs').readFileSync(registryPath, 'utf8')); } catch(e){}

      const v2Classified = {};
      
      // allDataList is just current snapshot (an array of metric objects), we need the historical series for percentiles
      // So we use store.fred and store.yahoo 
      for (const item of allDataList) {
        if (!item.id) continue;
        const storeRef = store.fred[item.id] || store.yahoo[item.id] || store.valuation[item.id] || (item.chartKey && store.yahoo[item.chartKey]) || (item.chartKey && store.fred[item.chartKey]);
        const series = Array.isArray(storeRef) ? storeRef : (storeRef ? storeRef.values : []) || [];
        const indicatorData = {
          current: item.current,
          lastObsDate: item.lastObsDate,
          daysSinceObs: item.daysSinceObs,
          series: series
        };
        
        // 1. Rule Layer (Level / Extremity)
        const ruleEval = ruleEngine.evaluateIndicator(item.id, indicatorData);
        
        // 2. Multi-Horizon Layer (Trend Coherence)
        let horizonEval = null;
        if (series && series.length > 0) {
           const regInfo = registry[item.id];
           if (regInfo && regInfo.frequency && regInfo.horizonMethod) {
              try {
                horizonEval = horizonEngine.calculateTrend({
                  series: series,
                  type: regInfo.horizonMethod,
                  frequency: regInfo.frequency,
                  transformation: regInfo.transformation || 'level',
                  horizonScale: regInfo.horizonScale || 1,
                  changes: item.changes || {},
                  current: item.current
                });
              } catch(e){ console.error(`Horizon error for ${item.id}:`, e.message); }
           }
        }
        
        v2Classified[item.id] = {
           level: ruleEval,
           trend: horizonEval
        };
      }
      
      const actionContextEngine = require('./lib/action_context_engine');
      
      // Map legacy diagnostics to V2 four-module layout for coverage calculation
      const legDiag = resPayload.diagnostics || {};
      const v2ModuleMapping = {
        growth:          [legDiag.recession],
        inflation:       [legDiag.inflation],
        financialSystem: [legDiag.credit, legDiag.longEnd, legDiag.liquidity],
        marketRisk:      [legDiag.stagflation, legDiag.valuation]
      };
      
      const v2Diagnostics = {};
      let implementedCount = 0;
      let totalEvidenceCov = 0;
      let totalStageCount = 0;
      let maxPressureSev = 0;
      let maxDamageSev = 0;
      let hasDamage = false;
      
      // Only recession (growth) module damage counts as systemic stress
      const systemicModules = new Set(['growth']);
      // Only growth + credit damage counts as private-economy damage
      // longEnd damage = fiscal burden, valuation damage = market pricing — tracked separately
      const privateEconomyDamageModules = new Set(['growth']);
      // Which legacy diagnostics count as private damage: recession, credit
      const privateDamageDiags = new Set(['recession', 'credit']);
      
      for (const [modName, legacySources] of Object.entries(v2ModuleMapping)) {
        const validSources = legacySources.filter(s => s && s.stages);
        if (validSources.length > 0) {
          implementedCount++;
          let hasPressureRed = false;
          let hasDamageRed = false;
          for (const src of validSources) {
            const srcQuestion = (src.question || '').toLowerCase();
            // Detect if this source is a private-economy diagnostic
            const isPrivateDamage = privateDamageDiags.has(
              srcQuestion.includes('recession') ? 'recession' :
              srcQuestion.includes('credit') ? 'credit' : ''
            );
            for (const st of src.stages) {
              totalEvidenceCov += (st.coverage || 0);
              totalStageCount++;
              const sev = st.status === 'red' ? 3 : st.status === 'yellow' ? 2 : st.status === 'green' ? 1 : 0;
              // Track pressure severity (all modules)
              if (st.name && /pressure/i.test(st.name)) {
                if (sev > maxPressureSev) maxPressureSev = sev;
                if (st.status === 'red') hasPressureRed = true;
              }
              // Only count private-economy damage for the damage label
              if (st.name && /damage/i.test(st.name) && isPrivateDamage) {
                if (sev > maxDamageSev) maxDamageSev = sev;
                if (st.status === 'red') hasDamageRed = true;
              }
            }
          }
          // Only count as systemic damage if full cascade in growth
          if (systemicModules.has(modName) && hasPressureRed && hasDamageRed) {
            hasDamage = true;
          }
          v2Diagnostics[modName] = { status: 'implemented', sources: validSources.length };
        } else {
          v2Diagnostics[modName] = { status: 'not_implemented' };
        }
      }
      
      const moduleCoverage = implementedCount / 4; // 0 to 1
      const evidenceCoverage = totalStageCount > 0 ? Math.round(totalEvidenceCov / totalStageCount) : 0;
      
      // Fiscal burden: tracked from longEnd (separate from private-economy damage)
      const longEndDiag = legDiag.longEnd;
      let fiscalBurden = 'unknown';
      if (longEndDiag && longEndDiag.stages) {
        const dmgStage = longEndDiag.stages.find(s => /fiscal burden/i.test(s.name) || /damage/i.test(s.name));
        if (dmgStage) {
          fiscalBurden = dmgStage.status === 'red' ? 'confirmed' : dmgStage.status === 'yellow' ? 'elevated' : 'not_confirmed';
        }
      }
      
      // Critical coverage: key indicators that are still missing
      const criticalMissing = [];
      const criticalIndicators = [
        { id: 'treasury_net_issuance', label: 'Treasury Net Issuance' },
        { id: 'repo_fails', label: 'Repo Fails / SRF Usage' },
        { id: 'market_breadth', label: 'Market Breadth' },
      ];
      // Check if any critical indicator is missing from allDataList or has null value
      for (const ci of criticalIndicators) {
        const found = allDataList.find(d => d.id === ci.id);
        if (!found || found.current == null) criticalMissing.push(ci.label);
      }
      const criticalCoverage = criticalMissing.length === 0 ? 'complete' : 'partial';
      
      // Overall risk: based on private-economy damage, not fiscal burden or valuation
      const pressureLabel = maxPressureSev >= 3 ? 'high' : maxPressureSev >= 2 ? 'elevated' : 'low';
      const damageLabel = maxDamageSev >= 3 ? 'confirmed' : maxDamageSev >= 2 ? 'moderate' : 'not_confirmed';
      const overallRisk = hasDamage ? 'high' : (maxDamageSev >= 3 ? 'elevated' : (maxPressureSev >= 3 ? 'elevated' : (maxPressureSev >= 2 ? 'moderate' : 'low')));
      
      // Use legacy contradictions if available
      const hasContradiction = false; // conclusions removed
      
      const actionContextOutput = actionContextEngine.generateActionContext({
         maxRiskSeverity: maxPressureSev,
         hasDamage,
         hasContradiction,
         diagnosticCoverage: moduleCoverage
      });

      resPayload.v2 = {
        classified: v2Classified,
        diagnostics: v2Diagnostics,
        moduleCoverage: Math.round(moduleCoverage * 100),
        evidenceCoverage,
        criticalCoverage,
        criticalMissing,
        risk: {
          overall: overallRisk,
          pressure: pressureLabel,
          damage: damageLabel,
          fiscalBurden,
          systemic: hasDamage ? 'confirmed' : 'not_confirmed'
        },
        summary: {},
        rulebookVersion: "2.0.0"
      };
      
      resPayload.actionContext = actionContextOutput;
    } catch (e) {
      console.error("V2 Engine Error:", e);
    }
  }

  return resPayload;
}

function loadInflationForecast() {
  const fPath = path.join(DATA_DIR, 'inflation_forecast.json');
  try {
    if (!fs.existsSync(fPath)) return null;
    const raw = JSON.parse(fs.readFileSync(fPath));
    // Return only prediction + metrics (not full backtest array)
    return {
      updated: raw.updated,
      target: raw.target,
      horizon_months: raw.horizon_months,
      method: raw.method,
      n_predictions: raw.n_predictions,
      metrics: raw.metrics,
      prediction: raw.prediction,
    };
  } catch(e) { return null; }
}

function loadFactorModel() {
  const fmPath = path.join(DATA_DIR, 'factor_model.json');
  try {
    if (!fs.existsSync(fmPath)) return null;
    const raw = JSON.parse(fs.readFileSync(fmPath));
    // Return only the latest values + agreement, not full history (too large for API)
    const summary = {
      updated: raw.updated,
      model: raw.model,
      note: raw.note,
      factors: {},
      agreement: raw.agreement,
    };
    for (const [name, factor] of Object.entries(raw.factors || {})) {
      const f = factor.filtered || [];
      const s = factor.smoothed || [];
      const dates = factor.dates || [];
      const trendStates = factor.trend_states || [];
      // Last 24 months for sparkline
      const n = Math.min(24, f.length);
      summary.factors[name] = {
        method: factor.method,
        n_series: factor.n_series,
        series_used: factor.series_used,
        latest: f.length > 0 ? f[f.length - 1] : null,
        latest_smoothed: s.length > 0 ? s[s.length - 1] : null,
        trendState: trendStates.length > 0 ? trendStates[trendStates.length - 1] : null,
        variance_explained: factor.variance_explained || null,
        loadings: factor.loadings || {},
        loading_stability: factor.loading_stability || {},
        warmup_months: factor.warmup_months || null,
        // Sparkline data (last 24 months)
        sparkline: f.slice(-n).map((v, i) => ({ date: dates[dates.length - n + i], value: v })),
      };
    }
    return summary;
  } catch(e) {
    return null;
  }
}

// ============================================================
// INDEX LEVERAGE & V4/V4.1 STRATEGY TRAFFIC LIGHT
// Primary Switch: FOMC SEP Regime + QQQ 21D Realized Volatility Management
// Secondary Reference: 7 Audited Market / Valuation / Credit / Recession Thermometers
// ============================================================
function buildLeverageTrafficLight(capeDailyVals, peDailyVals) {
  try {
    // 1. FOMC SEP Regime Switch + 2Y/CorePCE Real-Time Proxy
    let sepRevs = [];
    try {
      const revRaw = JSON.parse(fs.readFileSync(path.join(VALUATION_DIR, 'sep_revisions.json'), 'utf8'));
      sepRevs = (revRaw && Array.isArray(revRaw.values)) ? revRaw.values : [];
    } catch (e) {}

    const sepHist = store.valuation['SEP_HISTORY'] || [];
    const sepPceHist = store.valuation['SEP_CORE_PCE_HISTORY'] || [];
    const lastSepRate = sepHist.length > 0 ? sepHist[sepHist.length - 1] : null;
    const lastSepPce = sepPceHist.length > 0 ? sepPceHist[sepPceHist.length - 1] : null;

    // Exact frozen stateful FOMC SEP regime machine (matches frozen_v1_tqqq_strategy.py & audit_v41_threetier_plateau.py):
    //   Mar/Jun (mo < 9): compare current-year target; Sep/Dec (mo >= 9): compare next-year target
    //   EXIT (ON->OFF): c_rate > p_rate && c_pce > p_pce && c_pce > 2.0
    //   ENTER (OFF->ON): c_rate <= p_rate
    const rateByDt = Object.fromEntries(sepHist.map(([d, c]) => [d, c]));
    const pceByDt  = Object.fromEntries(sepPceHist.map(([d, c]) => [d, c]));
    const getYrVal = (curve, yrStr) => {
      if (!Array.isArray(curve)) return null;
      const hit = curve.find(x => String(x.year) === String(yrStr));
      return hit && hit.rate != null ? Number(hit.rate) : null;
    };
    const commonSepDts = Object.keys(rateByDt).filter(d => pceByDt[d] && d >= '2015-12-01').sort();
    let sepOn = true;
    let prevSepDt = null;
    for (const dt of commonSepDts) {
      if (prevSepDt) {
        const mo = Number(dt.slice(5, 7));
        const yr = Number(dt.slice(0, 4));
        const tgt = String(mo < 9 ? yr : yr + 1);
        const cRate = getYrVal(rateByDt[dt], tgt);
        const pRate = getYrVal(rateByDt[prevSepDt], tgt);
        const cPce  = getYrVal(pceByDt[dt], tgt);
        const pPce  = getYrVal(pceByDt[prevSepDt], tgt);
        if (cRate != null && pRate != null) {
          if (sepOn) {
            if (cPce != null && pPce != null && cRate > pRate && cPce > pPce && cPce > 2.0) sepOn = false;
          } else {
            if (cRate <= pRate) sepOn = true;
          }
        }
      }
      prevSepDt = dt;
    }
    const lastRev = sepRevs.length > 0 ? sepRevs[sepRevs.length - 1] : { date: '2026-09-16', target_year: 2026, rate_rev: 0.3, pce_rev: 0.1, pce_next_rev: 0.0 };
    const sepOff = !sepOn;

    // 2Y Treasury + Core PCE Real-Time Market Proxy (88% agreement with SEP since 2015, 30Y validated)
    const dgs2Series = store.fred['DGS2'] || [];
    const dgs2Now = dgs2Series.length > 0 ? dgs2Series[dgs2Series.length - 1][1] : null;
    const dgs2Date = dgs2Series.length > 0 ? dgs2Series[dgs2Series.length - 1][0] : null;
    let dgs23mAgo = null;
    if (dgs2Date) {
      const cut3m = new Date(dgs2Date + 'T00:00:00Z');
      cut3m.setUTCDate(cut3m.getUTCDate() - 91);
      const cutStr = cut3m.toISOString().slice(0, 10);
      for (let i = dgs2Series.length - 1; i >= 0; i--) {
        if (dgs2Series[i][0] <= cutStr) { dgs23mAgo = dgs2Series[i][1]; break; }
      }
    }
    const dgs2Chg3mPp = (dgs2Now != null && dgs23mAgo != null) ? +(dgs2Now - dgs23mAgo).toFixed(2) : null;
    const dgs2Chg3mBp = dgs2Chg3mPp != null ? Math.round(dgs2Chg3mPp * 100) : null;

    const pceSeries = store.fred['PCEPILFE'] || [];
    const pceYoYSeries = [];
    for (let i = 12; i < pceSeries.length; i++) {
      const prev = pceSeries[i - 12][1];
      if (prev && prev > 0) pceYoYSeries.push([pceSeries[i][0], +((pceSeries[i][1] / prev - 1) * 100).toFixed(2)]);
    }
    const pceYoYNow = pceYoYSeries.length > 0 ? pceYoYSeries[pceYoYSeries.length - 1][1] : null;
    const pceYoYDate = pceYoYSeries.length > 0 ? pceYoYSeries[pceYoYSeries.length - 1][0] : null;
    const pceYoY3mAgo = pceYoYSeries.length > 3 ? pceYoYSeries[pceYoYSeries.length - 4][1] : null;
    const pceYoYChg3mPp = (pceYoYNow != null && pceYoY3mAgo != null) ? +(pceYoYNow - pceYoY3mAgo).toFixed(2) : null;
    const proxyRateUp = dgs2Chg3mPp != null && dgs2Chg3mPp > 0.25;
    const proxyInflHot = pceYoYNow != null && pceYoY3mAgo != null && pceYoYNow > 2.0 && pceYoYNow > pceYoY3mAgo;

    // 2. QQQ 21-Day Realized Volatility & Volatility-Managed Target Weight
    const qqqSeries = (store.yahoo['QQQ'] && store.yahoo['QQQ'].length > 300) ? store.yahoo['QQQ'] : (store.yahoo['^IXIC'] || []);
    const rets = [];
    for (let i = 1; i < qqqSeries.length; i++) {
      const p0 = qqqSeries[i - 1][1], p1 = qqqSeries[i][1];
      if (p0 > 0 && Number.isFinite(p1)) rets.push([qqqSeries[i][0], p1 / p0 - 1]);
    }
    const var21List = [];
    for (let i = 20; i < rets.length; i++) {
      let sum = 0;
      for (let k = i - 20; k <= i; k++) sum += rets[k][1];
      const mean = sum / 21;
      let ssq = 0;
      for (let k = i - 20; k <= i; k++) ssq += (rets[k][1] - mean) ** 2;
      const v = ssq / 20; // sample variance ddof=1
      var21List.push([rets[i][0], v]);
    }

    const medianOf = arr => {
      if (!arr.length) return null;
      const s = [...arr].sort((a, b) => a - b);
      const mid = s.length >> 1;
      return s.length % 2 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
    };

    const allVars = var21List.map(x => x[1]);
    const liveEntry = var21List.length > 0 ? var21List[var21List.length - 1] : null;
    const medianVarLive = medianOf(allVars);

    // Find last month-end entry
    const latestDateStr = liveEntry ? liveEntry[0] : '2026-11-13';
    const curYm = latestDateStr.slice(0, 7);
    let meIdx = var21List.length - 1;
    while (meIdx >= 0 && var21List[meIdx][0].slice(0, 7) === curYm) meIdx--;
    if (meIdx < 0) meIdx = var21List.length - 1;
    const meEntry = var21List[meIdx] || liveEntry;
    const medianVarMe = medianOf(var21List.slice(0, meIdx + 1).map(x => x[1])) || medianVarLive;

    const qqqVol21Live = liveEntry ? +(Math.sqrt(liveEntry[1] * 252) * 100).toFixed(2) : null;
    const qqqVol21Me = meEntry ? +(Math.sqrt(meEntry[1] * 252) * 100).toFixed(2) : null;
    const medianVol21 = medianVarLive ? +(Math.sqrt(medianVarLive * 252) * 100).toFixed(2) : null;

    const vmWeightMe = (meEntry && medianVarMe && meEntry[1] > 0) ? +Math.min(1.0, medianVarMe / meEntry[1]).toFixed(4) : 1.0;
    const vmWeightLive = (liveEntry && medianVarLive && liveEntry[1] > 0) ? +Math.min(1.0, medianVarLive / liveEntry[1]).toFixed(4) : 1.0;

    const targetTqqqWeight = sepOn ? +(vmWeightMe * 100).toFixed(1) : 0.0;
    const targetTqqqCash = +(100 - targetTqqqWeight).toFixed(1);
    const targetTqqqWeightLive = sepOn ? +(vmWeightLive * 100).toFixed(1) : 0.0;

    // 3. 4 Core Strategy Live Allocations
    const strategies = [
      {
        id: 'tqqq_sep_vm',
        name: 'TQQQ + SEP + 波动率管理 (3x 纳指核心)',
        regimeBadge: sepOn ? '🟢 SEP=ON 顺风期 · 波动率控仓' : '🔴 SEP=OFF 紧缩防守期 · 100%短债避险',
        status: sepOn ? (vmWeightMe >= 0.8 ? 'green' : 'yellow') : 'red',
        allocationText: sepOn
          ? `${targetTqqqWeight}% TQQQ + ${targetTqqqCash}% SGOV`
          : '0% TQQQ + 100% SGOV (短债现金)',
        subNote: sepOn
          ? `按月末(${meEntry?.[0]}) 21日波动率 ${qqqVol21Me}% 计算目标仓位 ${targetTqqqWeight}%；若按今日(${liveEntry?.[0]})实时波动率 ${qqqVol21Live}% 则为 ${(vmWeightLive*100).toFixed(1)}% TQQQ`
          : `当前因 FOMC SEP 处于通胀上修/加息紧缩态 (SEP=OFF)，强制 100% SGOV 避险。若 SEP=ON，月末波动率(${qqqVol21Me}%)对应 ${(vmWeightMe*100).toFixed(1)}% TQQQ，今日实时波动率(${qqqVol21Live}%)对应 ${(vmWeightLive*100).toFixed(1)}% TQQQ`,
        metrics: '2010–2026实盘: CAGR 37.2% · Sharpe 1.02 · 日频MaxDD -45.2% | 2001–2026(合成): CAGR 17.5% · MaxDD -36.9% | 1985–2026: CAGR 16.4% · MaxDD -61.1% (1989–90)'
      },
      {
        id: 'qld_sep_vm',
        name: 'QLD + SEP + 波动率管理 (2x 纳指稳健版)',
        regimeBadge: sepOn ? '🟢 SEP=ON 顺风期 · 波动率控仓' : '🔴 SEP=OFF 紧缩防守期 · 100%短债避险',
        status: sepOn ? (vmWeightMe >= 0.8 ? 'green' : 'yellow') : 'red',
        allocationText: sepOn
          ? `${targetTqqqWeight}% QLD + ${targetTqqqCash}% SGOV`
          : '0% QLD + 100% SGOV (短债现金)',
        subNote: '不想承受 3x 波动的稳健替代方案：同样遵循 SEP=OFF 全退守 SGOV、SEP=ON 按波动率反比定仓',
        metrics: '2010–2026实盘: CAGR 28.1% · Sharpe 1.095 · 日频MaxDD -31.8% | 1985–2026(40年合成): CAGR 13.7% · 40年MaxDD -42.5%'
      },
      {
        id: 'v4_top2',
        name: 'V4 极简对称双核 (Symmetric Sharpe Top-2, Hold≤5)',
        regimeBadge: sepOn ? '🟢 SEP=ON 纳指双核 (100% QQQ Top-2)' : '🟡 SEP=OFF 非科技最强板块半仓防守 (BestSec = Energy)',
        status: sepOn ? 'green' : 'yellow',
        allocationText: sepOn
          ? '50% QQQ #1 + 50% QQQ #2 (12-1 Sharpe)'
          : '50% SGOV + 25% VLO + 25% MPC',
        subNote: '2026-11 实盘持仓：第1名非科技板块为能源 (Energy)，板块内 12-1 Sharpe 前2名为 VLO (25%) + MPC (25%)，搭配 50% SGOV',
        metrics: '2009–2026(214M 无杠杆): CAGR 59.65% · Sharpe 1.426 · 月频MaxDD -27.99% (日频 -37.32%) · 逐笔胜率 70.2% (逆风期 75.0%)'
      },
      {
        id: 'v4_1_ensemble',
        name: 'V4.1 稳健集成版 (12-Sleeve Pre-Registered Ensemble)',
        regimeBadge: sepOn ? '🟢 SEP=ON 纳指分散集成' : '🟡 SEP=OFF 能源板块5股分散防守 + 50% SGOV',
        status: sepOn ? 'green' : 'yellow',
        allocationText: sepOn
          ? '100% 纳指100 12子策略集成组合'
          : '50% SGOV + 20.8% VLO + 14.6% MPC + 10.4% APA + 2.8% TRGP + 1.4% PSX',
        subNote: '12个子策略等权平均 (Top-n∈{2,3} × Hold≤k∈{3..8})，彻底消除单参数过拟合，平均持股 4.1 只',
        metrics: '2009–2026(214M 无杠杆): CAGR 54.1% · Sharpe 1.438 · 月频MaxDD -27.5% · 滚动前推(Walk-Forward) CAGR 50.2%'
      }
    ];

    // 4. 7 Background Reference Thermometers
    const thermometers = [];

    // ① BofA FMS Cash Level
    {
      const fms = store.valuation['BOFA_FMS_CASH'] || [];
      const cur = fms.length ? fms[fms.length - 1][1] : null;
      const dt = fms.length ? fms[fms.length - 1][0] : null;
      const isLow = cur != null && cur <= 4.0;
      const isHigh = cur != null && cur >= 5.0;
      thermometers.push({
        id: 'fms_cash',
        num: '①',
        title: '基金现金水位 (BofA FMS Cash)',
        chartKey: 'val:BOFA_FMS_CASH',
        unit: '%',
        currentStr: cur != null ? `${cur.toFixed(2)}%` : '—',
        date: dt,
        thresholdStr: '警戒 ≤ 4.0% (阶段顶) · 抄底 ≥ 5.0% (恐慌底)',
        status: isLow ? 'red' : 'green',
        badgeText: isLow ? '🔴 机构现金极低 (≤4.0% 阶段顶警告)' : (isHigh ? '🟢 恐慌高现金 (底部区)' : '🟢 现金水位常态'),
        forwardStat: '触发 ≤4.0% 后纳指下1月均值 +0.34%（未触发 +1.15%）',
        plainDesc: '衡量全球基金经理手中的现金比例。跌破 4.0% 说明机构几乎打光子弹、市场处于亢奋状态，抗冲击缓冲垫变薄；但牛市里低现金可持续数月，仅作主观警惕参考，不自动砍仓。'
      });
    }

    // ② FINRA Margin Debt YoY
    {
      const fin = store.valuation['FINRA_MARGIN_YOY'] || [];
      const cur = fin.length ? fin[fin.length - 1][1] : null;
      const dt = fin.length ? fin[fin.length - 1][0] : null;
      const w36 = fin.slice(-36).map(x => x[1]);
      const mean36 = w36.length ? w36.reduce((a, b) => a + b, 0) / w36.length : 0;
      const std36 = w36.length ? Math.sqrt(w36.reduce((a, b) => a + (b - mean36) ** 2, 0) / w36.length) || 1 : 1;
      const thr1sd = mean36 + std36;
      const z = cur != null ? (cur - mean36) / std36 : null;
      const max12 = fin.length >= 12 ? Math.max(...fin.slice(-12).map(x => x[1])) : null;
      const isRollover = max12 != null && max12 > 45.0 && cur != null && cur <= max12 - 10.0;
      const isHot = cur != null && (cur > thr1sd || cur > 40.0);
      thermometers.push({
        id: 'finra_margin',
        num: '②',
        title: '市场融资杠杆 (FINRA Margin YoY)',
        chartKey: 'val:FINRA_MARGIN_YOY',
        unit: '%',
        currentStr: cur != null ? `${cur >= 0 ? '+' : ''}${cur.toFixed(1)}%` : '—',
        date: dt,
        thresholdStr: `3Y均值+1σ: +${thr1sd.toFixed(1)}% (当前 Z=${z != null ? (z>=0?'+':'')+z.toFixed(2)+'σ' : '—'})`,
        status: isRollover ? 'red' : (isHot ? 'yellow' : 'green'),
        badgeText: isRollover ? '🔴 狂热见顶回落 (去杠杆踩踏)' : (isHot ? '🟡 融资增速偏热 (>均值+1σ)' : '🟢 融资扩张温和'),
        forwardStat: '触发 >3Y均值+1σ 后纳指下1月均值 +0.33%（未触发 +1.18%）',
        plainDesc: '反映美股融资盘扩张速度。当同比突破 +45% 后从高点回落超过 10 个百分点（如 2000 年与 2021 年末）时才确认去杠杆踩踏；温和扩张期顺势持有。'
      });
    }

    // ③ CFTC Futures Positioning (NQ Leveraged + ES Asset Manager)
    {
      const nq = store.valuation['CFTC_NQ_LEV_NET'] || [];
      const es = store.valuation['CFTC_ES_AM_NET'] || [];
      const calcZ = (arr) => {
        if (!arr.length) return { cur: null, dt: null, z: null, thr: null };
        const cur = arr[arr.length - 1][1];
        const dt = arr[arr.length - 1][0];
        const w = arr.slice(-156).map(x => x[1]);
        const m = w.reduce((a, b) => a + b, 0) / w.length;
        const s = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / w.length) || 1;
        return { cur, dt, z: (cur - m) / s, thr: m + s };
      };
      const nqStat = calcZ(nq);
      const esStat = calcZ(es);
      const isCrowded = (nqStat.z != null && nqStat.z > 1.0) || (esStat.z != null && esStat.z > 1.0);
      thermometers.push({
        id: 'cftc_pos',
        num: '③',
        title: '期货持仓拥挤度 (CFTC NQ / ES)',
        chartKey: 'val:CFTC_NQ_LEV_NET',
        unit: '%',
        currentStr: `NQ ${nqStat.cur != null ? (nqStat.cur>=0?'+':'')+nqStat.cur.toFixed(1)+'%' : '—'} · ES ${esStat.cur != null ? (esStat.cur>=0?'+':'')+esStat.cur.toFixed(1)+'%' : '—'}`,
        date: nqStat.dt || esStat.dt,
        thresholdStr: `3Y Z-Score: NQ ${nqStat.z != null ? (nqStat.z>=0?'+':'')+nqStat.z.toFixed(2)+'σ' : '—'} / ES ${esStat.z != null ? (esStat.z>=0?'+':'')+esStat.z.toFixed(2)+'σ' : '—'} (警戒 >+1.0σ)`,
        status: isCrowded ? 'yellow' : 'green',
        badgeText: isCrowded ? '🟡 期货多头偏拥挤 (>+1.0σ)' : '🟢 期货持仓中性健康',
        forwardStat: '触发 >3Y均值+1σ 后纳指下1月均值 +0.76%（未触发 +1.07%）',
        plainDesc: '跟踪对冲基金在纳指期货 (NQ) 与资管机构在标普期货 (ES) 的净多头占比。Z > +1.2σ 代表衍生品多头拥挤，易引发短期洗盘；Z ≤ -1.2σ 则是极度恐慌砍仓底。'
      });
    }

    // ④ Valuation (Shiller CAPE & S&P 500 PE)
    {
      const capeSeries = capeDailyVals || store.valuation['SHILLER_CAPE'] || [];
      const peSeries = peDailyVals || store.valuation['SP500_PE'] || [];
      const curCape = capeSeries.length ? capeSeries[capeSeries.length - 1][1] : null;
      const dtCape = capeSeries.length ? capeSeries[capeSeries.length - 1][0] : null;
      const curPe = peSeries.length ? peSeries[peSeries.length - 1][1] : null;
      // 10Y monthly mean/std from raw monthly CAPE
      const capeMonthly = store.valuation['SHILLER_CAPE'] || [];
      const w120 = capeMonthly.slice(-120).map(x => x[1]);
      const mean10y = w120.length ? w120.reduce((a, b) => a + b, 0) / w120.length : 30;
      const std10y = w120.length ? Math.sqrt(w120.reduce((a, b) => a + (b - mean10y) ** 2, 0) / w120.length) || 1 : 4;
      const thrCape = mean10y + std10y;
      const zCape = curCape != null ? (curCape - mean10y) / std10y : null;
      const isExpensive = curCape != null && curCape > thrCape;
      thermometers.push({
        id: 'valuation_cape',
        num: '④',
        title: '估值水位 (Shiller CAPE & PE)',
        chartKey: 'val:SHILLER_CAPE',
        unit: 'x',
        currentStr: `CAPE ${curCape != null ? curCape.toFixed(1)+'x' : '—'} · PE ${curPe != null ? curPe.toFixed(1)+'x' : '—'}`,
        date: dtCape,
        thresholdStr: `10Y均值+1σ: ${thrCape.toFixed(1)}x (当前 Z=${zCape != null ? (zCape>=0?'+':'')+zCape.toFixed(2)+'σ' : '—'})`,
        status: isExpensive ? 'yellow' : 'green',
        badgeText: isExpensive ? '🟡 估值处于历史高位 (>10Y均值+1σ)' : '🟢 估值处于合理区间',
        forwardStat: '触发 >10Y均值+1σ 后纳指下1月仍平均上涨 +1.37%（不可用于短期择时）',
        plainDesc: '高估值决定的是未来 5–10 年长期复合回报中枢，以及一旦遇到紧缩/衰退时的潜在回撤深度（如 2000 与 2022），但对未来 1–3 个月涨跌完全没有择时能力，切忌因恐高而在顺风期清仓。'
      });
    }

    // ⑤ Household & Private Debt Service Ratio (FRED TDSP & BIS DSR)
    {
      const tdsp = store.fred['TDSP'] || [];
      const curTdsp = tdsp.length ? tdsp[tdsp.length - 1][1] : null;
      const dtTdsp = tdsp.length ? tdsp[tdsp.length - 1][0] : null;
      const prevTdsp = tdsp.length >= 5 ? tdsp[tdsp.length - 5][1] : null;
      const tdspYoY = (curTdsp != null && prevTdsp != null) ? +(curTdsp - prevTdsp).toFixed(2) : null;

      let bisCur = null, bisDt = null, bisYoY = null;
      try {
        const bisRaw = JSON.parse(fs.readFileSync(path.join(VALUATION_DIR, 'BIS_DSR_US.json'), 'utf8'));
        const pnf = bisRaw?.data?.Private_Nonfinancial || [];
        if (pnf.length > 0) {
          bisCur = pnf[pnf.length - 1][1];
          bisDt = pnf[pnf.length - 1][0];
          if (pnf.length >= 5) bisYoY = +(bisCur - pnf[pnf.length - 5][1]).toFixed(2);
        }
      } catch (e) {}

      const isStress = (tdspYoY != null && tdspYoY > 0.50) || (bisYoY != null && bisYoY > 0.50);
      thermometers.push({
        id: 'dsr_ratio',
        num: '⑤',
        title: '私人部门偿债率 (Household & BIS DSR)',
        chartKey: 'TDSP',
        unit: '%',
        currentStr: `家庭 ${curTdsp != null ? curTdsp.toFixed(2)+'%' : '—'} (${tdspYoY != null ? (tdspYoY>=0?'+':'')+tdspYoY.toFixed(2)+'pp' : '—'}) · 私人 ${bisCur != null ? bisCur.toFixed(1)+'%' : '—'}`,
        date: dtTdsp || bisDt,
        thresholdStr: '危机阈值: 同比跳升 > +0.50pp (2007年私人峰值 18.5%)',
        status: isStress ? 'red' : 'green',
        badgeText: isStress ? '🔴 偿债负担快速恶化 (>+0.50pp/yr)' : '🟢 家庭与企业资产负债表健康',
        forwardStat: '2007年次贷危机前私人DSR升至18.5% (+1.1pp/yr)；当前仅11.1%/13.8%且同比持平',
        plainDesc: '衡量家庭与非金融企业每年还本付息占收入比重。由于美国家庭在2020–2021锁定了30年期低息固定房贷，本轮高利率并未引发2007式私人债务违约潮。'
      });
    }

    // ⑥ Credit Spread Widening (BAA - 10Y Treasury 12M Widening)
    {
      const baa = store.fred['DBAA'] || [];
      const d10 = store.fred['DGS10'] || [];
      const map10 = new Map(d10.map(x => [x[0], x[1]]));
      const spSeries = [];
      for (const [d, v] of baa) {
        const v10 = map10.get(d);
        if (v != null && v10 != null) spSeries.push([d, +(v - v10).toFixed(3)]);
      }
      const curSp = spSeries.length ? spSeries[spSeries.length - 1][1] : null;
      const dtSp = spSeries.length ? spSeries[spSeries.length - 1][0] : null;
      const w252 = spSeries.slice(-252).map(x => x[1]);
      const min12m = w252.length ? Math.min(...w252) : null;
      const widenPp = (curSp != null && min12m != null) ? +(curSp - min12m).toFixed(2) : null;
      const widenBp = widenPp != null ? Math.round(widenPp * 100) : null;
      const isBreak = widenBp != null && widenBp > 50;
      const isWarn = widenBp != null && widenBp > 35;
      thermometers.push({
        id: 'credit_spread',
        num: '⑥',
        title: '信用利差破损信号 (BAA - 10Y Spread)',
        chartKey: 'spread:DBAA:DGS10',
        unit: '%',
        currentStr: curSp != null ? `${curSp.toFixed(2)}% (较12M低点 ${widenBp >= 0 ? '+' : ''}${widenBp}bp)` : '—',
        date: dtSp,
        thresholdStr: `破损警戒: 较12个月低点(${min12m != null ? min12m.toFixed(2)+'%' : '—'})走阔 > +50bp`,
        status: isBreak ? 'red' : (isWarn ? 'yellow' : 'green'),
        badgeText: isBreak ? '🔴 信用利差走阔破损 (>+50bp)' : (isWarn ? '🟡 信用利差温和走阔' : '🟢 企业信用利差稳定'),
        forwardStat: '2007–2009金融危机期间捕获率达94%；触发后纳指下1月均值 +0.62%（含V型反弹期）',
        plainDesc: '衡量实体企业借贷违约风险。当 BAA 企业债与 10Y 国债利差较过去 12 个月最低点走阔超过 50bp 时，代表信贷市场开始定价违约与流动性收紧。'
      });
    }

    // ⑦ Yield Curve (10Y-3M) & Real-Time Sahm Rule
    {
      const curve = store.fred['T10Y3M'] || [];
      const sahm = store.fred['SAHMREALTIME'] || [];
      const curCurvePp = curve.length ? curve[curve.length - 1][1] : null;
      const curCurveBp = curCurvePp != null ? Math.round(curCurvePp * 100) : null;
      const dtCurve = curve.length ? curve[curve.length - 1][0] : null;
      const curSahm = sahm.length ? sahm[sahm.length - 1][1] : null;
      const dtSahm = sahm.length ? sahm[sahm.length - 1][0] : null;
      const isSahmRec = curSahm != null && curSahm >= 0.50;
      const isInverted = curCurveBp != null && curCurveBp < 0;
      thermometers.push({
        id: 'curve_sahm',
        num: '⑦',
        title: '收益率曲线与萨姆衰退规则 (10Y-3M & Sahm)',
        chartKey: 'SAHMREALTIME',
        unit: '%',
        currentStr: `10Y-3M ${curCurveBp != null ? (curCurveBp>=0?'+':'')+curCurveBp+'bp' : '—'} · Sahm ${curSahm != null ? curSahm.toFixed(2)+'pp' : '—'}`,
        date: dtSahm || dtCurve,
        thresholdStr: '衰退硬阈值: Sahm ≥ 0.50pp · 曲线倒挂: 10Y-3M < 0bp',
        status: isSahmRec ? 'red' : (isInverted ? 'yellow' : 'green'),
        badgeText: isSahmRec ? '🔴 萨姆规则确认就业衰退 (≥0.50pp)' : (isInverted ? '🟡 收益率曲线倒挂 (<0bp)' : '🟢 曲线正斜率 · 就业无衰退'),
        forwardStat: 'Sahm ≥ 0.50 是7项中唯一触发后纳指下1月均值为负 (-0.92%) 的硬衰退指标',
        plainDesc: '萨姆规则（失业率3个月均值较过去12个月低点上升 ≥0.50pp）是确认实体经济进入衰退的硬指标；而 10Y-3M 曲线倒挂是早期先行警报（领先期可达 12–24 个月）。'
      });
    }

    const warningCount = thermometers.filter(t => t.status === 'red' || t.status === 'yellow').length;
    const redCount = thermometers.filter(t => t.status === 'red').length;

    return {
      asOf: latestDateStr,
      sep: {
        sepOn,
        statusLabel: sepOn ? '🟢 SEP = ON (顺风扩张期)' : '🔴 SEP = OFF (紧缩防守期)',
        lastMeetingDate: lastRev.date,
        targetYear: lastRev.target_year,
        rateRevPp: lastRev.rate_rev,
        pceRevPp: lastRev.pce_rev,
        pceNextRevPp: lastRev.pce_next_rev,
        latestDotPlot: lastSepRate ? { date: lastSepRate[0], points: lastSepRate[1] } : null,
        latestPcePlot: lastSepPce ? { date: lastSepPce[0], points: lastSepPce[1] } : null,
        proxy: {
          dgs2Now,
          dgs2Date,
          dgs2Chg3mPp,
          dgs2Chg3mBp,
          pceYoYNow,
          pceYoYDate,
          pceYoYChg3mPp,
          proxyRateUp,
          proxyInflHot,
          agreementNote: '2Y美债3M变化(>+25bp) + Core PCE(>2%且上升) 在2015–2026与真实SEP月度吻合率达 88% (2022年12/12全中)'
        }
      },
      vol: {
        qqqVol21Live,
        qqqVol21LiveDate: liveEntry ? liveEntry[0] : null,
        qqqVol21Me,
        qqqVol21MeDate: meEntry ? meEntry[0] : null,
        medianVol21,
        vmWeightMe: +(vmWeightMe * 100).toFixed(1),
        vmWeightLive: +(vmWeightLive * 100).toFixed(1),
        targetTqqqWeight,
        targetTqqqCash,
        targetTqqqWeightLive,
        formulaNote: 'w_vol = min(100%, 历史中位方差 / 当前21日方差) — 波动翻倍则仓位减为1/4，完美抵消3x杠杆高波损耗'
      },
      strategies,
      thermometers,
      thermometerSummary: {
        total: thermometers.length,
        warningCount,
        redCount,
        auditConclusion: '实证结论 (dashboard_best_leverage_strategy_search.py + 审计 AUDIT_20261115.md)：① 把高估值/低现金/融资热做成投票砍仓，2010–2026 年化从 37.2% 降到 22.1%，不可用。② “泡沫/衰退破位护栏 + 恐慌抄底”(S6b) 回测好看，但规则是看过 2000/2008/2010 结果后逐步修补出来的，2010–2026 不是真正样本外；其 2010–2026 超额几乎全部来自 2020年3–4月两个月 (统计 P≈0.10，不显著)。因此自动仓位仍只用【SEP + 波动率管理】；①–⑦ 及“FINRA见顶回落 + 跌破10月线”“FMS≥5.3%恐慌”仅作人工参考。'
      }
    };
  } catch (e) {
    console.error('buildLeverageTrafficLight error:', e);
    return null;
  }
}



// ============================================================
// CYCLE ANALYSIS — Logic Layer v2
// KEY RULES:
//   Module state  = current level of each indicator
//   Arrow state   = directional change + time lag (NOT level matching)
//   Each arrow has a fixed timeframe — do not mix timeframes
//   ①→② 1D-1M  ②→③ 1Q-6M  ③→④ 1Q-1Y  ④→① 1M-1Q
// ============================================================
function generateCycleAnalysis(macroState, macroTransmission, rates) {
  const gV = (arr, lbl) => (arr||[]).find(r => r.label === lbl)?.current ?? null;
  const gC = (arr, lbl, p='1m') => (arr||[]).find(r => r.label === lbl)?.changes?.[p] ?? null;
  const fmt2 = v => v != null ? v.toFixed(2) : '—';
  const fmt1 = v => v != null ? v.toFixed(1) : '—';
  const fmtBP = v => v != null ? (v > 0 ? `+${Math.round(v)}bp` : `${Math.round(v)}bp`) : '—';
  const fmtK  = v => v != null ? (v > 0 ? `+${Math.round(v)}k` : `${Math.round(v)}k`) : '—';

  // ── raw values ──────────────────────────────────────────
  const dff          = gV(rates, 'Fed Fund Rate');
  const dffChg1M     = gC(rates, 'Fed Fund Rate', '1m');    // bp
  const dffChg6M     = gC(rates, 'Fed Fund Rate', '6m');
  const futuresRate  = gV(rates, 'Fed Fund Futures (12M Path)');
  const corePce      = gV(macroState, 'Core PCE 通胀 (YoY)');
  const corePceChg1M = gC(macroState, 'Core PCE 通胀 (YoY)', '1m');
  const corePceChg6M = gC(macroState, 'Core PCE 通胀 (YoY)', '6m');
  const corePceChg1Y = gC(macroState, 'Core PCE 通胀 (YoY)', '1y');
  // R* estimate ≈ 0.5% real neutral; approximate real policy rate
  const realPolRate  = (dff != null && corePce != null) ? +(dff - corePce).toFixed(2) : null;
  const futuresCuts  = futuresRate; // it's already 12M diff in bp

  const nfci         = gV(macroTransmission, 'Chicago Fed NFCI');
  const nfciChg1M    = gC(macroTransmission, 'Chicago Fed NFCI', '1m');
  const nfciChg3M    = gC(macroTransmission, 'Chicago Fed NFCI', '3m');
  const tips10y      = gV(rates, 'TIP Yield (10Y TIPS)');
  const tipsChg1M    = gC(rates, 'TIP Yield (10Y TIPS)', '1m');
  const tipsChg3M    = gC(rates, 'TIP Yield (10Y TIPS)', '3m');
  const hyig         = gV(rates, '(垃圾-优质) 利差 HY-IG');
  const hyigChg1M    = gC(rates, '(垃圾-优质) 利差 HY-IG', '1m');
  const hyigChg3M    = gC(rates, '(垃圾-优质) 利差 HY-IG', '3m');
  const ciLoans      = gV(macroTransmission, 'C&I Loans (YoY)');
  const ciLoansChg3M = gC(macroTransmission, 'C&I Loans (YoY)', '3m');
  const consLoans    = gV(macroTransmission, 'Consumer Loans (YoY)');
  const ccDeliq      = gV(macroTransmission, 'CC Delinquency Rate');
  const mgtDeliq     = gV(macroTransmission, 'Mortgage Delinquency Rate');

  const gdpnow       = gV(macroState, 'Atlanta Fed GDPNow \u4e9a\u7279\u5170\u5927\u8054\u50a8');
  const permits      = gV(macroState, 'Building Permits 营建许可 (SAAR)');
  const permitsChg1Y = gC(macroState, 'Building Permits 营建许可 (SAAR)', '1y');
  const permitYoY    = (permits != null && permitsChg1Y != null && (permits - permitsChg1Y) > 0)
    ? +((permitsChg1Y / (permits - permitsChg1Y)) * 100).toFixed(1)
    : null;
  const ip           = gV(macroState, 'Industrial Production (YoY)');
  const ipChg3M      = gC(macroState, 'Industrial Production (YoY)', '3m');
  const rPce         = gV(macroState, 'Real PCE (MoM)');
  const rPceChg3M    = gC(macroState, 'Real PCE (MoM)', '3m');
  const retailMoM    = gV(macroState, 'Retail Sales Control (MoM)');
  const capex        = gV(macroState, 'Core Capex Orders (YoY, NSA)');
  const capexChg3M   = gC(macroState, 'Core Capex Orders (YoY, NSA)', '3m');
  const nfp          = gV(macroState, 'Nonfarm Payrolls (MoM \u0394)');
  const nfpChg3M     = gC(macroState, 'Nonfarm Payrolls (MoM \u0394)', '3m');
  const unrate       = gV(macroState, 'Unemployment 失业率');
  const unrateChg1M  = gC(macroState, 'Unemployment 失业率', '1m');
  const unrateChg6M  = gC(macroState, 'Unemployment 失业率', '6m');
  const claims       = gV(macroState, 'Initial Claims');
  const tempHelp     = gV(macroState, 'Temp Help Employment (YoY)');
  const wages        = gV(macroState, 'Avg Hourly Wage (YoY)');
  const wagesChg6M   = gC(macroState, 'Avg Hourly Wage (YoY)', '6m');
  const ulc          = gV(macroTransmission, 'Unit Labor Cost (YoY)');
  const prod         = gV(macroTransmission, 'Productivity (YoY)');
  const ppi          = gV(macroTransmission, 'PPI Final Demand (YoY)');
  const cpiGoods     = gV(macroTransmission, 'CPI Core Goods (YoY)');
  const cpiHsng      = gV(macroTransmission, 'CPI Housing (YoY)');
  const govExp       = gV(macroTransmission, 'Federal Expenditures (YoY)');
  const fiscDefGDP   = gV(macroTransmission, 'Fiscal Deficit % GDP');
  const trsyIssue    = gV(macroTransmission, 'Treasury Net Issuance');
  const termPrem     = gV(rates, '10Y ACM Term Premium (Model Est.)');

  const ARROW_LABELS = {
    flowing:'传导顺畅', partially_offset:'部分抵消',
    lagging:'传导滞后', diverging:'出现背离',
    insufficient:'证据不足', dual_constraint:'双目标约束'
  };
  const ARROW_COLORS = {
    flowing:'#22aa55', partially_offset:'#ff9500',
    lagging:'#ccaa33', diverging:'#dd3311',
    insufficient:'#888', dual_constraint:'#6699cc'
  };
  function arrow(st, ev, tf, conf, change_if) {
    return { state:st,
      label_zh: ARROW_LABELS[st] || st,
      label_en: st.replace(/_/g,' ').toUpperCase(),
      color: ARROW_COLORS[st] || '#888',
      evidence:ev, timeframe:tf, confidence:conf, change_if };
  }

  // ================================================================
  // MODULE STATES  (current level — not directional)
  // ================================================================

  // MODULE 1: Fed Policy
  // State based on level of DFF relative to neutral estimate (~2.5% nominal / ~0.5% real)
  const fedEv = [];
  if (dff != null)           fedEv.push(`DFF ${fmt2(dff)}%`);
  if (realPolRate != null)   fedEv.push(`事后实际政策利率 ${fmt2(realPolRate)}% (DFF−CorePCE YoY，R*≈0.5%)`);
  if (futuresCuts != null)   fedEv.push(`期货路径12M ${futuresCuts > 0 ? '+' : ''}${futuresCuts}bp`);

  let fedState, fedLZ, fedLE, fedColor;
  // Real policy rate relative to R* (~0.5%): positive gap = restrictive
  const realRateGap = realPolRate != null ? realPolRate - 0.5 : null; // vs R*
  if (dff == null) {
    fedState='unknown'; fedLZ='数据不足'; fedLE='UNKNOWN'; fedColor='#888';
  } else if (realRateGap != null && realRateGap > 1.5) {
    fedState='tight'; fedLZ='紧缩'; fedLE='TIGHT'; fedColor='#dd3311';
  } else if (realRateGap != null && realRateGap > 0.2) {
    fedState='restrictive'; fedLZ='限制性'; fedLE='RESTRICTIVE'; fedColor='#ff7722';
  } else if (realRateGap != null && realRateGap > -0.5) {
    fedState='neutral'; fedLZ='短端约束有限'; fedLE='SHORT-END MILD'; fedColor='#ccaa33';
  } else {
    fedState='easy'; fedLZ='宽松'; fedLE='EASY'; fedColor='#22aa55';
  }
  // Add long-end assessment from TIPS (tips10y already defined above)
  const longEndTight = tips10y != null && tips10y > 2.0;
  const longEndNote = longEndTight ? `，长端实际融资偏紧（10Y TIPS ${fmt2(tips10y)}%）` : '';
  const fedNote = futuresCuts != null && Math.abs(futuresCuts) < 15
    ? '12M隐含平均EFFR与当前DFF接近，净政策变化定价约零，但期间路径须查看各次FOMC会议概率' : null;

  // MODULE 2: Financial Conditions
  // Key: NFCI (综合), TIPS (长端实际利率), HY-IG (信用), C&I (银行贷款)
  // Two sub-channels tracked separately: broad (NFCI/credit) vs rate (TIPS/term premium)
  const finEv = [];
  const broadLoose  = nfci != null && nfci < -0.3;
  const broadTight  = nfci != null && nfci > 0.3;
  const realRateHigh = tips10y != null && tips10y > 2.0;
  const realRateLow  = tips10y != null && tips10y < 1.0;
  const creditLoose = hyig != null && hyig < 250;
  const creditTight = hyig != null && hyig > 400;
  const lendingTight = ciLoans != null && ciLoans < 0;

  if (nfci != null)    finEv.push(`NFCI ${fmt2(nfci)} (综合)`);
  if (tips10y != null) finEv.push(`10Y实际收益率 ${fmt2(tips10y)}% (TIPS)`);
  if (hyig != null)    finEv.push(`HY-IG ${Math.round(hyig)}bp (信用利差)`);
  if (ciLoans != null) finEv.push(`C&I贷款 ${fmt1(ciLoans)}% YoY (银行贷款)`);

  let finState, finLZ, finLE, finColor;
  // Internal divergence: broad loose but real rate channel tight
  if (broadLoose && realRateHigh && creditLoose) {
    // The key mixed case the user identified
    finState='mixed'; finLZ='综合偏宽松·长端利率偏紧'; finLE='MIXED (BROAD LOOSE / RATES TIGHT)'; finColor='#ccaa33';
  } else if (broadLoose && creditLoose && !realRateHigh) {
    finState='loose'; finLZ='综合宽松'; finLE='LOOSE'; finColor='#22aa55';
  } else if (broadTight && creditTight) {
    finState='tight'; finLZ='全面收紧'; finLE='TIGHT'; finColor='#dd4422';
  } else if (realRateHigh && lendingTight) {
    finState='rate_tight'; finLZ='利率渠道收紧·信用利差尚稳'; finLE='RATE CHANNELS TIGHT'; finColor='#ee8833';
  } else if (broadLoose || creditLoose) {
    finState='slightly_loose'; finLZ='偏宽松'; finLE='SLIGHTLY LOOSE'; finColor='#55bb77';
  } else if (broadTight || creditTight) {
    finState='slightly_tight'; finLZ='偏紧'; finLE='SLIGHTLY TIGHT'; finColor='#ee8833';
  } else {
    finState='neutral'; finLZ='中性'; finLE='NEUTRAL'; finColor='#888';
  }

  // MODULE 3: Real Economy — multi-signal assessment of current level
  const econEv = [];
  let econWeak=0, econStrong=0;
  if (gdpnow!=null) { if(gdpnow>2.5)econStrong++;else if(gdpnow<0.5)econWeak++; econEv.push(`GDPNow ${fmt1(gdpnow)}%`); }
  if (permits!=null){ if(permitYoY!=null&&permitYoY>=5)econStrong++;else if(permitYoY!=null&&permitYoY<=-5)econWeak++; econEv.push(`营建许可 ${Math.round(permits).toLocaleString()}k${permitYoY!=null?` (YoY ${permitYoY>=0?'+':''}${fmt1(permitYoY)}%)`:''}`); }
  if (nfp!=null)    { if(nfp>150)econStrong++;else if(nfp<75)econWeak++; econEv.push(`NFP ${fmtK(nfp)} MoM`); }
  if (ip!=null)     { if(ip>2)econStrong++;else if(ip<-0.5)econWeak++; econEv.push(`IP ${fmt1(ip)}% YoY`); }
  if (rPce!=null)   { if(rPce>0.3)econStrong++;else if(rPce<0)econWeak++; econEv.push(`Real PCE ${fmt2(rPce)}% MoM`); }
  if (capex!=null)  { if(capex>5)econStrong++;else if(capex<-2)econWeak++; }
  if (unrateChg6M!=null){ if(unrateChg6M>0.3)econWeak++;else if(unrateChg6M<-0.3)econStrong++; }

  let econState, econLZ, econLE, econColor;
  if      (econWeak>=4) { econState='contracting';econLZ='收缩';econLE='CONTRACTING';econColor='#dd3311'; }
  else if (econWeak>=3) { econState='slowing';econLZ='明显放缓';econLE='SLOWING';econColor='#ee8833'; }
  else if (econWeak>=2&&econStrong<=1) { econState='soft';econLZ='温和·分化';econLE='MODERATE/DIVERGING';econColor='#ff9500'; }
  else if (econStrong>=3) { econState='strong';econLZ='偏强';econLE='STRONG';econColor='#22aa55'; }
  else { econState='moderate';econLZ='温和增长';econLE='MODERATE';econColor='#55bb77'; }

  // MODULE 4: Inflation & Labor — current level vs targets
  const inflEv = [];
  const pceDev = corePce != null ? corePce - 2.0 : null;
  const inflHigh = pceDev != null && pceDev > 0.5;
  const inflVeryHigh = pceDev != null && pceDev > 1.5;
  const unrateRising = unrateChg6M != null && unrateChg6M > 0.3;
  const wagesElevated = wages != null && wages > 3.5;
  if (corePce!=null) inflEv.push(`Core PCE ${fmt2(corePce)}% YoY (目标2%，偏差${corePce>2?'+':''}${fmt2(pceDev)}pp)`);
  if (unrate!=null)  inflEv.push(`失业率 ${fmt2(unrate)}%${unrateChg6M!=null?'（6M '+fmtBP(unrateChg6M*100)+'）':''}`);
  if (wages!=null)   inflEv.push(`工资增长 ${fmt2(wages)}% YoY`);
  if (ulc!=null)     inflEv.push(`ULC ${fmt2(ulc)}% YoY`);

  let inflState, inflLZ, inflLE, inflColor;
  if      (inflVeryHigh&&unrateRising) { inflState='stagflation';inflLZ='滞胀风险';inflLE='STAGFLATION RISK';inflColor='#dd3311'; }
  else if (inflVeryHigh)               { inflState='overheating';inflLZ='过热';inflLE='OVERHEATING';inflColor='#dd3311'; }
  else if (inflHigh&&unrateRising)     { inflState='sticky_cooling';inflLZ='通胀黏性·就业降温';inflLE='STICKY + COOLING LABOR';inflColor='#ff7722'; }
  else if (inflHigh)                   { inflState='sticky';inflLZ='通胀黏性高于目标';inflLE='ABOVE TARGET';inflColor='#ff9500'; }
  else if (pceDev!=null&&pceDev<-0.3) { inflState='deflation_risk';inflLZ='通缩压力';inflLE='DEFLATION RISK';inflColor='#4488ff'; }
  else                                 { inflState='balanced';inflLZ='接近目标';inflLE='NEAR TARGET';inflColor='#22aa55'; }

  // ================================================================
  // ARROW STATES  (directional change + time lag — NOT level matching)
  // ================================================================

  // ①→② (timeframe: 1D–1M)
  // Question: Is Fed's current policy STANCE being transmitted to financial conditions?
  // Not "are both loose" — but: are the channels that SHOULD respond, responding?
  // Key signals: 1M change in TIPS, NFCI, HY-IG vs DFF direction
  let a1;
  {
    const tf = '1D–1M';
    // Channel assessment (level-based, used to identify which channels are offset)
    const longRateTight   = realRateHigh;                          // TIPS > 2% = tightening via rate channel
    const creditChannelLoose = creditLoose;                        // HY-IG < 250bp = credit loose
    const broadChannelLoose  = broadLoose;                         // NFCI < -0.3 = broad loose
    // 1M changes: direction of recent moves
    const tipsRising1M    = tipsChg1M != null && tipsChg1M > 5;   // bp, TIPS rising
    const nfciTightening1M = nfciChg1M != null && nfciChg1M > 0.05;
    const hyigWidening1M  = hyigChg1M != null && hyigChg1M > 10;  // bp, spreads widening

    if (!dff || (!nfci && !tips10y)) {
      a1 = arrow('insufficient', ['缺少DFF或金融条件数据'], tf, 'low', '补充数据后重新计算');
    } else if (longRateTight && creditChannelLoose && broadChannelLoose) {
      // The split: long-rate channel tight, credit/equity channel loose — classic partial offset
      a1 = arrow('partially_offset', [
        `10Y实际收益率偏高（TIPS ${fmt2(tips10y)}%），长期融资成本受限`,
        `但信用利差窄（HY-IG ${hyig!=null?Math.round(hyig):'—'}bp）、NFCI宽松（${fmt2(nfci)}）抵消部分约束`,
        '两个渠道方向相反：利率渠道偏紧，信用与资产价格渠道偏宽松',
        '期限溢价偏高加剧长端压力'
      ], tf, 'high', 'NFCI>0 且 HY-IG>350bp 且 TIPS继续上行，则转为传导顺畅');
    } else if (longRateTight && !creditChannelLoose) {
      a1 = arrow('flowing', [
        '10Y实际收益率偏高，信用渠道也在收紧',
        '多渠道同向传导政策约束'
      ], tf, 'medium', 'NFCI转负或信用利差大幅收窄则转为部分抵消');
    } else if (!longRateTight && broadChannelLoose && creditChannelLoose) {
      a1 = arrow('flowing', [
        '政策偏宽，金融条件各渠道同步宽松',
        '短端、信用、综合方向一致'
      ], tf, 'medium', 'TIPS上行或NFCI转正则需重新评估');
    } else {
      a1 = arrow('lagging', [
        '政策方向已明确，金融条件各渠道响应尚未充分同步'
      ], tf, 'low', '各渠道方向趋于一致后升级');
    }
  }

  // ②→③ (timeframe: 1Q–6M)
  // Question: Are current financial conditions translating into real activity changes?
  // Key: NOT whether conditions are loose/tight NOW, but whether 3M-6M change in conditions
  //      correlates with 3M-6M change in investment, hiring, production
  let a2;
  {
    const tf = '1Q–6M';
    // Investment & production: already weakening (high real rate transmitting with 3-6M lag)
    const investWeak = (capex!=null&&capex<-2) || (ipChg3M!=null&&ipChg3M<-1);
    // Employment: weakening
    const laborWeak  = (nfp!=null&&nfp<75) || (unrateChg6M!=null&&unrateChg6M>0.2);
    // Consumption: still holding
    const consumeOk  = (rPce!=null&&rPce>0) && (retailMoM!=null&&retailMoM>0);
    // Real rate was high for >6 months (tipsChg3M direction tells us trajectory)
    const realRatePersistHigh = realRateHigh && (tipsChg3M!=null ? tipsChg3M > -10 : true);

    if (investWeak && laborWeak && consumeOk) {
      // Classic partial transmission: rate-sensitive sectors hit first, consumer lags
      a2 = arrow('lagging', [
        '投资（Capex偏弱）与就业（NFP仅'+fmtK(nfp)+'）已率先出现放缓迹象',
        '消费端（Real PCE '+fmt2(rPce)+'% MoM）仍有支撑，尚未充分传导',
        '高真实利率（TIPS '+fmt2(tips10y)+'%）通常先压制投资，后影响消费（6-18个月滞后）',
        '传导不完整：生产与就业前端已受压，消费终端仍韧性'
      ], tf, 'high', 'Real PCE转负 或 Claims大幅上升 则升级为传导顺畅');
    } else if (investWeak && laborWeak && !consumeOk) {
      a2 = arrow('flowing', [
        '高真实利率已全面传导：投资、就业与消费同步走弱'
      ], tf, 'high', 'GDP回升2.5%+ 且就业反弹则转为证据不足');
    } else if (!investWeak && !laborWeak && consumeOk) {
      a2 = arrow('lagging', [
        '金融条件（TIPS偏高）尚未充分传导至实体：各项指标仍正常',
        '典型的货币传导滞后窗口（通常需6-18个月）'
      ], tf, 'low', '投资与就业开始减速后重新评估');
    } else if (nfci!=null&&nfci<-0.5&&!investWeak&&!laborWeak) {
      a2 = arrow('flowing', [
        '综合金融条件宽松，经济表现与此一致'
      ], tf, 'medium', '金融条件收紧或经济数据走弱则重新评估');
    } else {
      a2 = arrow('partially_offset', [
        '部分渠道已传导（投资/就业），部分尚未（消费）',
        '财政支出可能在托底需求，延长传导时间'
      ], tf, 'medium', '各分项方向趋于一致后升级');
    }
  }

  // ③→④ (timeframe: 1Q–1Y)
  // Question: Is the real economy slowdown translating into lower inflation?
  // Key: Compare the PACE of economic deceleration vs pace of inflation decline
  // NOT whether current level matches — whether the change direction correlates
  let a3;
  {
    const tf = '1Q–1Y';
    // Economic activity is slowing/soft (level + direction)
    const econSlowing = econState==='slowing'||econState==='soft'||econState==='contracting';
    // Inflation: is it falling fast enough given the slowdown?
    const inflFalling1M = corePceChg1M!=null && corePceChg1M < -0.05;
    const inflFalling6M = corePceChg6M!=null && corePceChg6M < -0.2;
    const inflFallingSlowly = corePceChg6M!=null && corePceChg6M < 0 && corePceChg6M > -0.2;
    // Still above target despite slowdown = sticky / divergence
    const stickyAboveTarget = inflHigh && econSlowing;

    if (econSlowing && inflFalling6M) {
      a3 = arrow('flowing', [
        '经济放缓，通胀同步下降（6M趋势）',
        '需求下降正在压缩价格压力'
      ], tf, 'high', '通胀重新加速或增长明显反弹则转为背离');
    } else if (stickyAboveTarget && !inflFalling6M) {
      // The key current scenario: economy slow but inflation not falling fast
      a3 = arrow('diverging', [
        `招聘与资本开支降温（NFP ${fmtK(nfp)}，Capex YoY偏弱），但总体产出尚未确认放缓（GDPNow ${fmt1(gdpnow)}%）`,
        `Core PCE仍${fmt2(corePce)}%，服务通胀黏性（住房、医疗、保险等）不随短期需求变化快速回落`,
        '工资增长（'+fmt2(wages)+'% YoY）维持通胀下限，能源/关税供给冲击可能额外抬高通胀基准',
        '若招聘和投资降温进一步扩散至消费与总体产出，而Core PCE继续维持高位，滞胀风险将上升'
      ], tf, 'high', 'Core PCE连续3月低于2.5% 或 住房CPI明显回落则降级为传导顺畅');
    } else if (!econSlowing && inflHigh) {
      a3 = arrow('partially_offset', [
        '总量增长强，但就业需求降温；通胀水平高，但传导不完整'
      ], tf, 'medium', '经济明显放缓或通胀实质降温后重新评估');
    } else if (!econSlowing && !inflHigh) {
      a3 = arrow('flowing', [
        '经济温和，通胀接近目标，软着陆状态'
      ], tf, 'medium', '通胀重新上行则转为背离');
    } else if (econSlowing && inflFallingSlowly) {
      a3 = arrow('lagging', [
        '经济放缓，通胀缓慢下行，传导路径正确但速度慢',
        '服务通胀黏性导致传导滞后'
      ], tf, 'medium', 'Core PCE加速下降则转为传导顺畅');
    } else {
      a3 = arrow('insufficient', ['需更多数据判断方向相关性'], tf, 'low', '补充3M以上数据后重新评估');
    }
  }

  // ④→① (timeframe: 1M–1Q)
  // Question: Is Fed policy responding correctly to the inflation + labor outcomes?
  // Key: NOT whether inflation is high and Fed is tight — but whether Fed's ACTION
  //      (or inaction) is consistent with what inflation+labor DATA calls for
  let a4;
  {
    const tf = '1M–1Q';
    const inflAboveTarget = inflHigh;
    const inflVAbove      = inflVeryHigh;
    const laborCooling    = unrateRising || (nfp!=null&&nfp<75);
    const laborStrong     = !unrateRising && (nfp!=null&&nfp>150);
    const fedHolding      = futuresCuts!=null && Math.abs(futuresCuts)<20; // ±20bp = effectively hold
    const fedCutting      = futuresCuts!=null && futuresCuts<-30;
    const fedHiking       = dffChg1M!=null && dffChg1M>0;

    // Dual mandate conflict: inflation high + labor cooling = Fed is constrained in both directions
    if (inflAboveTarget && laborCooling && fedHolding) {
      a4 = arrow('dual_constraint', [
        `通胀${fmt2(corePce)}%（高于目标2%）→ 不支持快速降息`,
        `劳动力降温（NFP ${fmtK(nfp)}，失业率${unrate!=null?fmt2(unrate)+'%':'—'}${unrateRising?'↑':''}）→ 不支持继续加息`,
        '期货路径约0bp：市场预计Fed维持，与双目标约束一致',
        '政策维持是当前数据下合理的反应函数输出'
      ], tf, 'high', '通胀明显重新加速+就业仍强 且 Fed大幅降息，才构成真正背离');
    } else if (inflVAbove && laborStrong && fedCutting) {
      // Real divergence: both mandates scream hold/hike, but Fed cutting
      a4 = arrow('diverging', [
        '通胀严重超标 + 就业强劲，但Fed仍在降息',
        '政策方向与双重目标严重背离'
      ], tf, 'high', 'Fed停止降息或就业开始降温后背离减弱');
    } else if (inflAboveTarget && laborStrong && fedHolding) {
      a4 = arrow('flowing', [
        '通胀高于目标 + 就业强劲 → Fed维持高利率，政策反应一致'
      ], tf, 'high', '通胀下降至目标附近后重新评估');
    } else if (!inflAboveTarget && laborCooling && !fedCutting) {
      a4 = arrow('lagging', [
        '通胀已接近目标 + 劳动力降温，但Fed尚未充分降息（政策滞后）'
      ], tf, 'medium', 'Fed开始降息则转为传导顺畅');
    } else if (inflAboveTarget && laborCooling && fedCutting) {
      a4 = arrow('diverging', [
        '通胀仍高但Fed在降息，且劳动力降温',
        '降息有就业面支撑，但通胀面构成背离'
      ], tf, 'medium', '通胀明显回落后背离消除');
    } else {
      a4 = arrow('flowing', [
        '当前通胀与就业组合支持维持限制性政策立场，但增长—就业分化提高后续调整的不确定性。'
      ], tf, 'medium', '数据明显偏离后重新评估');
    }
  }

  // ================================================================
  // CONTRADICTIONS  (computed from actual data conflicts)
  // ================================================================
  const contradictions = [];
  // Contradiction 1: broad financial conditions loose BUT real rate high
  if (broadLoose && realRateHigh) {
    contradictions.push({ zh:`金融市场综合宽松（NFCI ${fmt2(nfci)}）↔ 10Y实际收益率偏高（TIPS ${fmt2(tips10y)}%）：两个渠道方向相反`, timeframe:'1M' });
  }
  // Contradiction 2: credit market tight/loose vs actual defaults/delinquencies
  if (creditLoose && ccDeliq!=null && ccDeliq>3.0) {
    contradictions.push({ zh:`信用利差窄（HY-IG ${Math.round(hyig)}bp）↔ 信用卡拖欠率偏高（${fmt2(ccDeliq)}%）：市场定价与底层信用质量背离`, timeframe:'1Q' });
  }
  // Contradiction 3: growth vs employment
  if (gdpnow!=null && gdpnow>1.5 && nfp!=null && nfp<75) {
    contradictions.push({ zh:`GDPNow仍正增长（${fmt1(gdpnow)}%）↔ NFP仅${fmtK(nfp)}：增长与就业明显分化，需总工时与GDP分项确认`, timeframe:'1M' });
  }
  // Contradiction 4: economy slowing but inflation not falling
  if ((econState==='soft'||econState==='slowing') && inflHigh) {
    contradictions.push({ zh:`招聘与资本开支降温 ↔ Core PCE仍${fmt2(corePce)}%（高于目标${fmt2(pceDev)}pp）：企业劳动与投资需求转弱，但通胀尚未同步回落`, timeframe:'1Q' });
  }
  // Contradiction 5: real rate rising but credit spreads tight
  if (realRateHigh && creditLoose) {
    contradictions.push({ zh:`10Y实际收益率偏高（TIPS ${fmt2(tips10y)}%）↔ 信用利差窄（HY-IG ${Math.round(hyig)}bp）：利率市场与信用市场风险定价方向相反`, timeframe:'1M' });
  }

  // ================================================================
  // TOP RISKS & WATCH NEXT
  // ================================================================
  const topRisks = [], watchNext = [];

  if (broadLoose&&inflHigh) topRisks.push({ zh:'金融条件宽松 + 通胀黏性 → 降息空间压缩，通胀下行速度受限', en:'Loose fin.conditions + sticky inflation → constrained easing' });
  if ((econState==='soft'||econState==='slowing')&&inflHigh) topRisks.push({ zh:'若招聘与资本开支降温进一步扩散至消费与总体产出，而通胀维持高位 → 滞胀风险上升', en:'If hiring/capex cooling spreads to consumption and output while inflation stays elevated → stagflation risk rises' });
  if (realRateHigh&&(econState==='soft'||econState==='slowing')) topRisks.push({ zh:`10Y实际收益率${fmt2(tips10y)}% + 招聘降温 → 信贷与资产估值滞后压力尚未全面体现`, en:'Elevated 10Y real yield + cooling hiring → lagged credit/valuation pressure' });
  if (termPrem!=null&&termPrem>0.6&&trsyIssue!=null&&trsyIssue>400) topRisks.push({ zh:`国债净发行$${Math.round(trsyIssue)}B + 期限溢价${fmt2(termPrem)}% → 长端利率结构性压力`, en:'Heavy Treasury supply + elevated term premium' });
  else if (termPrem!=null&&termPrem>0.6&&trsyIssue==null) topRisks.push({ zh:`期限溢价${fmt2(termPrem)}% (发行数据待补) → 长端利率结构性压力`, en:'Elevated term premium (issuance pending) → structural rate pressure' });

  if (inflHigh)      watchNext.push({ zh:'Core PCE月度趋势（3M方向）→ 通胀黏性是否开始消退', en:'Core PCE 3-month trend' });
  watchNext.push({ zh:'JOLTS职位空缺 + SLOOS贷款标准 → 就业与信贷冷却速度', en:'JOLTS + SLOOS for labor/credit cooling pace' });
  if (unrateRising)  watchNext.push({ zh:'失业率6M斜率 → 是否触发Sahm Rule（指标=0.5pp）', en:'Unemployment 6M slope → Sahm Rule trigger' });
  watchNext.push({ zh:'Fed会议纪要 & 点阵图 → 政策路径预期是否重新定价', en:'FOMC minutes & dot plot repricing' });
  if (realRateHigh)  watchNext.push({ zh:'TIPS 3M趋势 → 10Y实际收益率压力是否扩大至信用市场', en:'TIPS 3M trend → 10Y real yield pressure spilling to credit' });

  // ================================================================
  // EXTERNAL INPUTS
  // ================================================================
  const fiscal = {
    govExpYoY: govExp, fiscDefGDP, trsyIssue, intExpGDP: gV(macroTransmission, 'Federal Interest Exp / GDP'),
    state: govExp!=null&&govExp>5?'loose':govExp!=null&&govExp>0?'neutral_loose':'unknown',
    label_zh: trsyIssue == null 
      ? '发行数据待补，当前主要由期限溢价与TIPS确认'
      : (govExp!=null&&govExp>5
        ?'财政需求端偏宽松（支出增速偏高、赤字率仍高）；国债融资条件偏紧（净发行高、期限溢价上升）'
        :govExp!=null&&govExp>0?'中性偏松':'数据不足'),
    path_rates: trsyIssue == null ? '发行数据待补，当前主要由期限溢价与TIPS确认长端压力（→②）' : '赤字与国债净发行推升长端利率与期限溢价（→②）',
    path_demand:'政府支出增速直接支撑GDP需求侧，或延缓招聘与投资降温向消费传导（→③）'
  };
  const supplyShocks = {
    ppiYoY: ppi, cpiGoods,
    state: ppi!=null&&ppi>4?'elevated':ppi!=null&&ppi>2?'moderate':'low',
    label_zh: ppi!=null&&ppi>4?'成本压力偏高':ppi!=null&&ppi>2?'温和':'低',
    // Supply shocks have two transmission paths
    path_cost:'企业投入成本上升 → 压缩利润率或转嫁至消费者价格（→③企业端）',
    path_infl:'若转嫁成功 → 直接推高CPI/PCE（→④通胀）'
  };

  return {
    modules: {
      fed:  { state:fedState,  label_zh:fedLZ + longEndNote,  label_en:fedLE,  color:fedColor,  evidence:fedEv,  note:fedNote,  keyMetrics:{dff,realPolRate,futuresCuts,tips10y} },
      fin:  { state:finState,  label_zh:finLZ,  label_en:finLE,  color:finColor,  evidence:finEv,  keyMetrics:{nfci,tips10y,hyig,ciLoans} },
      econ: { state:econState, label_zh:econLZ, label_en:econLE, color:econColor, evidence:econEv, keyMetrics:{gdpnow,nfp,ip,rPce} },
      infl: { state:inflState, label_zh:inflLZ, label_en:inflLE, color:inflColor, evidence:inflEv, keyMetrics:{corePce,unrate,wages,ulc} },
    },
    arrows: { fed_fin:a1, fin_econ:a2, econ_infl:a3, infl_fed:a4 },
    external: { fiscal, supplyShocks },
    topRisks, watchNext, contradictions
  };
}




// ============================================
// HTTP SERVER
// ============================================
function requireLocalAdmin(req, res) {
  const isLocal = req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::ffff:127.0.0.1' || req.socket.remoteAddress === '::1';
  if (!isLocal || req.method !== 'POST') {
    res.writeHead(403);
    res.end(JSON.stringify({ error: 'Access denied: Local POST only' }));
    return false;
  }
  
  const authHeader = req.headers['authorization'];
  if (!authHeader || authHeader !== `Bearer ${process.env.LOCAL_ADMIN_TOKEN}`) {
    res.writeHead(401);
    res.end(JSON.stringify({ error: 'Unauthorized: Invalid token' }));
    return false;
  }
  
  const origin = req.headers['origin'];
  if (origin && !origin.includes('localhost') && !origin.includes('127.0.0.1')) {
    res.writeHead(403);
    res.end(JSON.stringify({ error: 'Access denied: Invalid origin' }));
    return false;
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  res.setHeader('Content-Type', 'application/json');
  const p = req.url.split('?')[0];

  if (p === '/api/chart') {
    // Return full time series for charting — prefer source with more history
    const params = new URL(req.url, 'http://localhost').searchParams;
    const key = params.get('key') || '';
    let data = null;
    if (key === 'sofr_iorb') {
      data = computeSpread('SOFR', 'IORB', 100);
    } else if (key === 'vix_ratio') {
      data = computeVixRatioSeries();
    } else if (key === 'fed_terminal') {
      data = computeFedTerminalSeries();
    } else if (key.startsWith('seceps:')) {
      const parts = key.split(':');
      const basis = parts[1];
      const sector = parts.slice(2).join(':');
      const fn = basis === 'forward' ? 'sector_eps_forward_1995.csv' : 'sector_eps_quarterly.csv';
      const fp = path.join(DATA_DIR, 'sector_eps', fn);
      if (fs.existsSync(fp)) {
        const lines = fs.readFileSync(fp, 'utf8').trim().split(/\r?\n/);
        const head = lines.shift().split(',');
        const ix = Object.fromEntries(head.map((h, i) => [h, i]));
        data = [];
        for (const ln of lines) {
          const c = ln.split(',');
          if (c[ix.index] === 'S&P 500' && c[ix.sector] === sector && c[ix.basis] === basis) {
            data.push([c[ix.period_end], Number(c[ix.eps])]);
          }
        }
      }
    } else if (key.startsWith('spread:')) {
      const [, a, b] = key.split(':');
      data = computeSpread(a, b, key.includes('_pct') ? 100 : 1);
    } else if (key === 'lux:composite') {
      data = computeLuxuryComposite();
    } else if (key === 'lux:kshape') {
      data = computeLuxuryKShape();
    } else if (key.startsWith('wldusd:')) {
      const code = key.slice(7);
      const cfg = findWorldCountryCfg(code);
      data = cfg ? computeWorldUsdEquity(cfg) : null;
    } else if (key.startsWith('wldspread:')) {
      const id = key.slice(10);
      const sp = WORLD_SPREAD_SPECS[id];
      data = sp ? computeWorldSpreadBp(sp.a, sp.b) : null;
    } else if (key.startsWith('wldbp:')) {
      const fid = key.slice(6);
      const raw = store.fred[fid] || null;
      data = raw ? raw.map(([d, v]) => [d, +(v * 100).toFixed(1)]) : null;
    } else if (key.startsWith('wldyoy:')) {
      const fid = key.slice(7);
      data = computeFredYoYSeries(fid);
    } else {
      const y = store.yahoo[key];
      const f = store.fred[key];
      const v = key.startsWith('val:') ? store.valuation[key.slice(4)] : null;
      if (v) {
        data = v;
      } else if (y && f) {
        data = y.length >= f.length ? y : f;
      } else {
        data = y || f || null;
      }
    }

    // Apply economy transforms so chart matches table values
    const econRow = ECONOMY_ROWS.find(r => r.series === key);
    if (data && econRow?.transform) {
      if (econRow.transform === 'yoy') {
        const dateMap = new Map(data.map(v => [v[0], v[1]]));
        const yoyVals = [];
        for (const [date, val] of data) {
          const yr = parseInt(date.slice(0,4)) - 1;
          const prevDate = `${yr}${date.slice(4)}`;
          let prevVal = dateMap.get(prevDate);
          if (prevVal == null) {
            for (let d = 1; d <= 20; d++) {
              const t = new Date(prevDate + 'T00:00:00Z');
              t.setUTCDate(t.getUTCDate() + d);
              const s = t.toISOString().slice(0,10);
              if (dateMap.has(s)) { prevVal = dateMap.get(s); break; }
              t.setUTCDate(t.getUTCDate() - 2*d);
              const s2 = t.toISOString().slice(0,10);
              if (dateMap.has(s2)) { prevVal = dateMap.get(s2); break; }
            }
          }
          if (prevVal && prevVal !== 0) yoyVals.push([date, +((val / prevVal - 1) * 100).toFixed(4)]);
        }
        data = yoyVals;
      } else if (econRow.transform === 'B→T') {
        data = data.map(([d, v]) => [d, +(v / 1000).toFixed(4)]);
      } else if (econRow.transform === 'M→T') {
        data = data.map(([d, v]) => [d, +(v / 1_000_000).toFixed(4)]);
      }
    }

    if (data) {
      res.end(JSON.stringify({ key, points: data.length, data }));
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'Not found', key }));
    }
  } else if (p === '/api/backtrack') {
    // =============================================
    // BACKTRACK: Find most similar historical macro environments
    // =============================================
    try {
      // All available indicators for comparison
      const ALL_COMPARE_KEYS = [
        // Rates
        { key: 'DFF',        label: 'Fed Fund Rate',      src: 'fred',      group: 'Rates' },
        { key: 'SOFR',       label: 'SOFR',               src: 'fred',      group: 'Rates' },
        { key: 'IORB',       label: 'IORB',               src: 'fred',      group: 'Rates' },
        { key: 'DGS3MO',     label: '3M Treasury',        src: 'fred',      group: 'Rates' },
        { key: 'DGS1',       label: '1Y Treasury',        src: 'fred',      group: 'Rates' },
        { key: 'DGS2',       label: '2Y Treasury',        src: 'fred',      group: 'Rates' },
        { key: 'DGS3',       label: '3Y Treasury',        src: 'fred',      group: 'Rates' },
        { key: 'DGS5',       label: '5Y Treasury',        src: 'fred',      group: 'Rates' },
        { key: 'DGS7',       label: '7Y Treasury',        src: 'fred',      group: 'Rates' },
        { key: 'DGS10',      label: '10Y Treasury',       src: 'fred',      group: 'Rates' },
        { key: 'DGS20',      label: '20Y Treasury',       src: 'fred',      group: 'Rates' },
        { key: 'DGS30',      label: '30Y Treasury',       src: 'fred',      group: 'Rates' },
        { key: 'T10Y3M',     label: 'Yield Curve 10Y-3M', src: 'fred',      group: 'Rates' },
        { key: 'DFII10',     label: 'TIPS 10Y Real',      src: 'fred',      group: 'Rates' },
        { key: 'BAMLH0A0HYM2',label:'HY OAS Spread',     src: 'fred',      group: 'Credit' },
        { key: 'BAMLC0A0CM', label: 'IG OAS Spread',      src: 'fred',      group: 'Credit' },
        // Commodities
        { key: 'DCOILWTICO', label: 'WTI Oil',            src: 'fred',      group: 'Commodities' },
        { key: 'DHHNGSP',    label: 'Natural Gas',        src: 'fred',      group: 'Commodities' },
        { key: 'GC=F',       label: 'Gold',               src: 'yahoo',     group: 'Commodities' },
        { key: 'HG=F',       label: 'Copper',             src: 'yahoo',     group: 'Commodities' },
        { key: 'ZW=F',       label: 'Wheat',              src: 'yahoo',     group: 'Commodities' },
        { key: 'ZS=F',       label: 'Soybean',            src: 'yahoo',     group: 'Commodities' },
        { key: 'BDRY',       label: 'Baltic Dry Index',   src: 'yahoo',     group: 'Commodities' },
        // Indices
        { key: 'NASDAQCOM',  label: 'NASDAQ Composite',   src: 'fred',      group: 'Indices' },
        { key: '^GSPC',      label: 'S&P 500',            src: 'yahoo',     group: 'Indices' },
        { key: '^DJI',       label: 'Dow Jones',          src: 'yahoo',     group: 'Indices' },
        { key: '^RUT',       label: 'Russell 2000',       src: 'yahoo',     group: 'Indices' },
        // Sectors
        { key: 'XLK',        label: 'XLK Tech',           src: 'yahoo',     group: 'Sectors' },
        { key: 'SOXX',       label: 'SOXX Semis',         src: 'yahoo',     group: 'Sectors' },
        { key: 'IGV',        label: 'IGV Software',       src: 'yahoo',     group: 'Sectors' },
        { key: 'MAGS',       label: 'MAGS Mag 7',         src: 'yahoo',     group: 'Sectors' },
        { key: 'XLV',        label: 'XLV Healthcare',     src: 'yahoo',     group: 'Sectors' },
        { key: 'IBB',        label: 'IBB Biotech',        src: 'yahoo',     group: 'Sectors' },
        { key: 'XLY',        label: 'XLY Consumer Disc',  src: 'yahoo',     group: 'Sectors' },
        { key: 'XRT',        label: 'XRT Retail',         src: 'yahoo',     group: 'Sectors' },
        { key: 'XLP',        label: 'XLP Consumer Staple',src: 'yahoo',     group: 'Sectors' },
        { key: 'XLE',        label: 'XLE Energy',         src: 'yahoo',     group: 'Sectors' },
        { key: 'ICLN',       label: 'ICLN Clean Energy',  src: 'yahoo',     group: 'Sectors' },
        { key: 'XLB',        label: 'XLB Materials',      src: 'yahoo',     group: 'Sectors' },
        { key: 'GDX',        label: 'GDX Gold Miners',    src: 'yahoo',     group: 'Sectors' },
        { key: 'XLRE',       label: 'XLRE REITs',         src: 'yahoo',     group: 'Sectors' },
        { key: 'XLF',        label: 'XLF Financials',     src: 'yahoo',     group: 'Sectors' },
        { key: 'KRE',        label: 'KRE Regional Banks', src: 'yahoo',     group: 'Sectors' },
        { key: 'KBE',        label: 'KBE Banks',          src: 'yahoo',     group: 'Sectors' },
        // Valuation
        { key: 'SP500_PE',   label: 'S&P 500 PE',         src: 'valuation', group: 'Valuation' },
        { key: 'SHILLER_CAPE',label:'Shiller CAPE',        src: 'valuation', group: 'Valuation' },
        { key: 'SP500_EPS',  label: 'S&P 500 EPS',        src: 'valuation', group: 'Valuation' },
        { key: 'SP500_EARN_YIELD',label:'Earnings Yield',  src: 'valuation', group: 'Valuation' },
        { key: 'SP500_DIV_YIELD',label:'Dividend Yield',   src: 'valuation', group: 'Valuation' },
        // Economy
        { key: 'PCEPILFE',      label: 'Core PCE Inflation', src: 'fred', group: 'Economy' },
        { key: 'UNRATE',        label: 'Unemployment',       src: 'fred', group: 'Economy' },
        { key: 'PCE',           label: 'Consumption PCE',    src: 'fred', group: 'Economy' },
        { key: 'CES0500000003', label: 'Avg Hourly Wage',    src: 'fred', group: 'Economy' },
        { key: 'WM2NS',         label: 'M2 Money Supply',    src: 'fred', group: 'Economy' },
        { key: 'GFDEBTN',       label: 'Gov Debt',           src: 'fred', group: 'Economy' },
        { key: 'WALCL',         label: 'Fed Balance Sheet',  src: 'fred', group: 'Economy' },
        { key: 'UMCSENT',       label: 'Consumer Sentiment', src: 'fred', group: 'Economy' },
        { key: 'MMMFFAQ027S',  label: 'Money Market Funds', src: 'fred', group: 'Economy' },
      ];

      // Filter by selected keys (if provided)
      const params = new URL(req.url, 'http://localhost').searchParams;
      const selectedKeys = params.get('keys') ? params.get('keys').split(',') : null;
      const COMPARE_KEYS = selectedKeys
        ? ALL_COMPARE_KEYS.filter(c => selectedKeys.includes(c.key))
        : ALL_COMPARE_KEYS;

      // Target for forward returns (default: S&P 500)
      const AVAILABLE_TARGETS = [
        { key: '^GSPC',  label: 'S&P 500' },
        { key: '^DJI',   label: 'Dow Jones' },
        { key: '^IXIC',  label: 'NASDAQ Composite' },
        { key: '^RUT',   label: 'Russell 2000' },
        { key: 'XLK',    label: 'XLK Tech' },
        { key: 'SOXX',   label: 'SOXX Semis' },
        { key: 'IGV',    label: 'IGV Software' },
        { key: 'XLV',    label: 'XLV Healthcare' },
        { key: 'IBB',    label: 'IBB Biotech' },
        { key: 'XLY',    label: 'XLY Consumer Disc' },
        { key: 'XLP',    label: 'XLP Consumer Staple' },
        { key: 'XLE',    label: 'XLE Energy' },
        { key: 'XLB',    label: 'XLB Materials' },
        { key: 'GDX',    label: 'GDX Gold Miners' },
        { key: 'XLRE',   label: 'XLRE REITs' },
        { key: 'XLF',    label: 'XLF Financials' },
        { key: 'KRE',    label: 'KRE Regional Banks' },
        { key: 'KBE',    label: 'KBE Banks' },
      ];
      const targetKey = params.get('target') || '^GSPC';
      const targetInfo = AVAILABLE_TARGETS.find(t => t.key === targetKey) || { key: targetKey, label: targetKey };

      // Trend period (configurable: 3m/6m/1y)
      const trendParam = params.get('trend') || '3m';
      const TREND_DAYS_MAP = { '3m': 63, '6m': 126, '1y': 252 };
      const TREND_DAYS = TREND_DAYS_MAP[trendParam] || 63;
      const trendLabel = trendParam.toUpperCase();

      // Binary insert into sorted array, return insertion index
      function binInsert(arr, val) {
        let lo = 0, hi = arr.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < val) lo = mid + 1; else hi = mid; }
        arr.splice(lo, 0, val);
        return lo;
      }

      const indicatorMaps = [];
      for (const c of COMPARE_KEYS) {
        const vals = store[c.src]?.[c.key];
        if (!vals || vals.length < 20) continue;
        const map = new Map(vals.map(v => [v[0], v[1]]));

        // Pre-compute POINT-IN-TIME percentile for each date
        // Each date's value is ranked only against data available up to that date
        const pitPctMap = new Map();  // date -> point-in-time percentile
        const runningSorted = [];
        for (let i = 0; i < vals.length; i++) {
          const pos = binInsert(runningSorted, vals[i][1]);
          pitPctMap.set(vals[i][0], (pos / runningSorted.length) * 100);
        }

        // Full sorted for "today" (latest date = no look-ahead)
        const sorted = vals.map(v => v[1]).sort((a, b) => a - b);

        // Compute momentum + point-in-time momentum percentile
        const momMap = new Map();
        const pitMomPctMap = new Map();
        const runningMomSorted = [];
        for (let i = TREND_DAYS; i < vals.length; i++) {
          const cur = vals[i][1];
          const prev = vals[i - TREND_DAYS][1];
          if (prev !== 0) {
            const roc = (cur - prev) / Math.abs(prev) * 100;
            momMap.set(vals[i][0], roc);
            const pos = binInsert(runningMomSorted, roc);
            pitMomPctMap.set(vals[i][0], (pos / runningMomSorted.length) * 100);
          }
        }
        const momSorted = [...runningMomSorted]; // full sorted for today

        indicatorMaps.push({ ...c, map, sorted, count: sorted.length, momMap, momSorted, pitPctMap, pitMomPctMap });
      }

      if (indicatorMaps.length < 3) {
        res.end(JSON.stringify({ error: 'Not enough indicator data' }));
        return;
      }

      // Target data for forward returns
      const tgtData = store.yahoo[targetKey] || store.fred[targetKey] || [];
      const tgtMap = new Map(tgtData.map(v => [v[0], v[1]]));
      const tgtDates = tgtData.map(v => v[0]);

      // Helper: find percentile of value in sorted array
      function pctRank(sorted, val) {
        if (!sorted || sorted.length === 0) return 50;
        let lo = 0, hi = sorted.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (sorted[mid] < val) lo = mid + 1; else hi = mid;
        }
        return lo / sorted.length * 100;
      }

      // Helper: find closest date on or before target in sorted dates array
      function findClosestDate(dates, target) {
        let lo = 0, hi = dates.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (dates[mid] <= target) lo = mid + 1; else hi = mid - 1;
        }
        return hi >= 0 ? dates[hi] : null;
      }

      // Weights: level vs trend
      const W_LEVEL = 0.6;
      const W_TREND = 0.4;

      // Compute today's percentile vectors (level + momentum)
      const todayPercentiles = [];
      const todayMomentum = [];
      for (const ind of indicatorMaps) {
        const vals = store[ind.src][ind.key];
        const latestVal = vals[vals.length - 1][1];
        const latestDate = vals[vals.length - 1][0];
        todayPercentiles.push(pctRank(ind.sorted, latestVal));
        // Get today's momentum percentile
        const momVal = ind.momMap.get(latestDate);
        todayMomentum.push(momVal != null ? pctRank(ind.momSorted, momVal) : null);
      }

      // Collect all unique dates from the indicator with the most data
      const allDatesSet = new Set();
      for (const ind of indicatorMaps) {
        for (const [d] of ind.map) allDatesSet.add(d);
      }
      const allDates = [...allDatesSet].sort();

      // Sample every 5 trading days, skip last 30 days (too recent)
      const cutoff = new Date();
      cutoff.setDate(cutoff.getDate() - 30);
      const cutoffStr = cutoff.toISOString().split('T')[0];
      const candidates = [];
      for (let i = 0; i < allDates.length; i += 5) {
        if (allDates[i] > cutoffStr) break;
        candidates.push(allDates[i]);
      }

      // Score each candidate date
      const results = [];
      const MIN_INDICATORS = 4;

      for (const date of candidates) {
        const datePcts = [];
        const dateMom = [];
        const matchedIndicators = [];
        let validCount = 0;

        for (let j = 0; j < indicatorMaps.length; j++) {
          const ind = indicatorMaps[j];
          const val = ind.map.get(date);
          if (val != null) {
            // Use POINT-IN-TIME percentile (no look-ahead bias)
            const lvl = ind.pitPctMap.get(date);
            if (lvl == null) { datePcts.push(null); dateMom.push(null); continue; }
            const mom = ind.pitMomPctMap.get(date);
            datePcts.push(lvl);
            dateMom.push(mom != null ? mom : null);
            matchedIndicators.push({
              label: ind.label,
              pct: Math.round(lvl),
              trend: mom != null ? Math.round(mom) : null,
            });
            validCount++;
          } else {
            datePcts.push(null);
            dateMom.push(null);
          }
        }

        if (validCount < MIN_INDICATORS) continue;

        // Combined Euclidean distance: level + momentum
        let sumSq = 0;
        let matched = 0;
        for (let j = 0; j < todayPercentiles.length; j++) {
          if (datePcts[j] != null) {
            const levelDiff = todayPercentiles[j] - datePcts[j];
            sumSq += W_LEVEL * levelDiff * levelDiff;

            // Add trend distance if both sides have momentum data
            if (todayMomentum[j] != null && dateMom[j] != null) {
              const trendDiff = todayMomentum[j] - dateMom[j];
              sumSq += W_TREND * trendDiff * trendDiff;
            }
            matched++;
          }
        }
        // Require at least 50% of selected indicators to match
        const coverageRatio = matched / indicatorMaps.length;
        if (coverageRatio < 0.5) continue;

        // Normalize: sqrt(avgSquaredDiff) with linear coverage penalty
        // 6/12 → 2.0x,  9/12 → 1.33x,  12/12 → 1.0x
        const distance = Math.sqrt(sumSq / matched) * (indicatorMaps.length / matched);

        // Forward returns from target
        const tgtValNow = tgtMap.get(date);
        if (!tgtValNow) continue;

        const fwd = {};
        for (const [period, days] of [['1m', 22], ['3m', 63], ['1y', 252]]) {
          const targetDate = new Date(date + 'T00:00:00Z');
          targetDate.setUTCDate(targetDate.getUTCDate() + days);
          const targetStr = targetDate.toISOString().split('T')[0];
          const closeDate = findClosestDate(tgtDates, targetStr);
          if (closeDate) {
            const futVal = tgtMap.get(closeDate);
            if (futVal) fwd[period] = +((futVal - tgtValNow) / tgtValNow * 100).toFixed(2);
          }
        }

        results.push({
          date,
          distance: +distance.toFixed(2),
          matchedCount: validCount,
          totalIndicators: indicatorMaps.length,
          indicators: matchedIndicators,
          fwdReturn: fwd,
        });
      }

      // Sort by distance, dedup by month (keep earliest per month), take top 10
      results.sort((a, b) => a.distance - b.distance);
      const seenMonths = new Set();
      const deduped = [];
      for (const r of results) {
        const ym = r.date.slice(0, 7); // "YYYY-MM"
        if (!seenMonths.has(ym)) {
          seenMonths.add(ym);
          deduped.push(r);
        }
        if (deduped.length >= 10) break;
      }
      const top = deduped;

      // Compute average forward returns
      const avgReturn = { '1m': 0, '3m': 0, '1y': 0 };
      const avgCount = { '1m': 0, '3m': 0, '1y': 0 };
      for (const r of top) {
        for (const p of ['1m', '3m', '1y']) {
          if (r.fwdReturn[p] != null) {
            avgReturn[p] += r.fwdReturn[p];
            avgCount[p]++;
          }
        }
      }
      for (const p of ['1m', '3m', '1y']) {
        avgReturn[p] = avgCount[p] > 0 ? +(avgReturn[p] / avgCount[p]).toFixed(2) : null;
      }

      // Current percentiles for display
      const currentIndicators = indicatorMaps.map((ind, i) => ({
        label: ind.label,
        pct: Math.round(todayPercentiles[i]),
        trend: todayMomentum[i] != null ? Math.round(todayMomentum[i]) : null,
      }));

      res.end(JSON.stringify({
        availableFactors: ALL_COMPARE_KEYS.map(c => ({
          key: c.key, label: c.label, group: c.group,
          hasData: !!(store[c.src]?.[c.key]?.length >= 20),
          points: store[c.src]?.[c.key]?.length || 0,
        })),
        availableTargets: AVAILABLE_TARGETS.map(t => ({
          ...t, hasData: !!(store.yahoo[t.key]?.length > 100 || store.fred[t.key]?.length > 100),
        })),
        target: targetInfo,
        selectedKeys: COMPARE_KEYS.map(c => c.key),
        today: currentIndicators,
        matches: top,
        avgReturn,
        candidatesScanned: candidates.length,
        indicatorsUsed: indicatorMaps.length,
        trendPeriod: trendParam,
      }));
    } catch (e) {
      console.error('Backtrack error:', e);
      res.writeHead(500);
      res.end(JSON.stringify({ error: e.message }));
    }
  } else if (p === '/health') {
    res.end(JSON.stringify({ status:'ok', fred: Object.keys(store.fred).length, yahoo: Object.keys(store.yahoo).length }));
  } else if (p === '/api/status') {
    res.end(JSON.stringify(dlStatus));
  } else if (p === '/api/flows' || p === '/api/flows/v3') {
    try {
      const { runProductionFlows } = require('./lib/flow_wrappers');
      const flows = runProductionFlows(store);
      
      const isValid = validateFlowSnapshotV3 ? validateFlowSnapshotV3(flows) : false;
      if (!isValid) {
        console.error('Flow engine generated invalid snapshot schema:', validateFlowSnapshotV3 ? validateFlowSnapshotV3.errors : 'V3 schema missing');
        res.writeHead(500);
        res.end(JSON.stringify({ status: 'error', error: 'Internal API Schema Violation (V3)' }));
        return;
      }
      
      res.end(JSON.stringify(flows));
    } catch (e) {
      console.error('Flow engine error:', e);
      res.end(JSON.stringify({ status: 'error', error: e.message }));
    }
  } else if (p === '/api/flows/v2') {
    // V2 is frozen, returns 410 Gone or mock
    res.writeHead(410);
    res.end(JSON.stringify({ error: 'V2 engine is frozen and no longer supported.' }));
  } else if (p === '/api/schema/flow_v1' || p === '/api/schema/flow_v2') {
    res.end(flowApiSchemaStr);
  } else if (p === '/api/schema/flow_v3') {
    res.end(flowApiSchemaV3Str);
  } else if (p === '/api/data') {
    res.end(JSON.stringify(buildDashboard()));
  } else if (p === '/api/data-health') {
    res.end(JSON.stringify(dataWatchdog.getReport()));
  } else if (p === '/api/data-health/repair') {
    const isLocal = req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::ffff:127.0.0.1' || req.socket.remoteAddress === '::1';
    if (!isLocal) {
      res.writeHead(403);
      res.end(JSON.stringify({ error: 'Access denied: Local only' }));
      return;
    }
    const qId = new URL(req.url, 'http://localhost').searchParams.get('id');
    let body = '';
    req.on('data', d => body += d);
    req.on('end', async () => {
      try {
        let targetId = qId || 'all';
        if (body) {
          const parsed = JSON.parse(body);
          if (parsed && parsed.id) targetId = parsed.id;
        }
        const report = await dataWatchdog.repairComponent(targetId);
        res.end(JSON.stringify(report));
      } catch (e) {
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
  } else if (p === '/api/refresh') {
    const isLocal = req.socket.remoteAddress === '127.0.0.1' || req.socket.remoteAddress === '::ffff:127.0.0.1' || req.socket.remoteAddress === '::1';
    if (!isLocal) {
      res.writeHead(403);
      res.end(JSON.stringify({ error: 'Access denied: Local only' }));
      return;
    }
    if (dlStatus.state === 'downloading' || dlStatus.state === 'updating' || isUpdating) {
      res.end(JSON.stringify({ status: 'busy', message: dlStatus.msg || 'Updating...' }));
    } else {
      const forceYahoo = new URL(req.url, 'http://localhost').searchParams.get('force') === '1';
      res.end(JSON.stringify({ status: 'started' }));
      if (forceYahoo) {
        (async () => {
          lastYahooOk = 0;
          await smartUpdate(true);
          if (lastYahooOk > 0) updateState.lastYahooSession = lastCompletedSession();
          updateState.lastFredDate = etNow().date;
          try { fs.writeFileSync(UPDATE_STATE_FILE, JSON.stringify(updateState)); } catch (e) {}
        })().catch(e => console.error('Update error:', e));
      } else {
        dailyTick().catch(e => console.error('Update error:', e));
      }
    }
  } else if (p === '/api/redownload') {
    if (!requireLocalAdmin(req, res)) return;
    if (dlStatus.state === 'downloading') {
      res.end(JSON.stringify({ status:'busy' }));
    } else {
      res.end(JSON.stringify({ status:'started' }));
      store.fred = {}; store.yahoo = {};
      downloadAll().catch(e => console.error('Download error:', e));
    }
  } else if (p === '/api/update-bdi') {
    if (!requireLocalAdmin(req, res)) return;
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      try {
        const newVals = JSON.parse(body); // [[date, value], ...]
        if (!Array.isArray(newVals) || newVals.length === 0) throw new Error('Empty data');
        const existing = store.valuation['BDI'] || [];
        const merged = new Map(existing.map(v => [v[0], v[1]]));
        for (const [d, v] of newVals) merged.set(d, v);
        const filtered = [...merged.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .filter(([d]) => d >= VALUATION_CUTOFF);
        store.valuation['BDI'] = filtered;
        fs.writeFileSync(path.join(VALUATION_DIR, 'BDI.json'), JSON.stringify({
          id: 'BDI', source: 'investing.com',
          updated: new Date().toISOString(), values: filtered
        }));
        const last = filtered[filtered.length - 1];
        res.end(JSON.stringify({ ok: true, points: filtered.length, last }));
      } catch(e) { res.writeHead(400); res.end(JSON.stringify({ error: e.message })); }
    });
   } else if (p === '/api/releases') {
    // ── Economic Release Dates (cached daily) ──
    if (!store._releases || Date.now() - (store._releasesTs || 0) > 86400000) {
      const RELEASE_CONFIG = [
        { id: 10,  label: 'CPI',  tier: 'S', color: '#dc3545', url: 'https://www.bls.gov/cpi/' },
        { id: 50,  label: 'NFP',  tier: 'S', color: '#dc3545', url: 'https://www.bls.gov/news.release/empsit.nr0.htm' },
        { id: 54,  label: 'PCE',  tier: 'A', color: '#f59e0b', url: 'https://www.bea.gov/data/personal-consumption-expenditures-price-index' },
        { id: 53,  label: 'GDP',  tier: 'A', color: '#f59e0b', url: 'https://www.bea.gov/data/gdp/gross-domestic-product' },
        { id: 46,  label: 'PPI',  tier: 'B', color: '#3b82f6', url: 'https://www.bls.gov/ppi/' },
      ];
      // FOMC decision dates — split strictly into SEP-release meetings (Mar/Jun/Sep/Dec) vs non-SEP meetings (Jan/Apr-May/Jul/Oct-Nov)
      // Verified against official federalreserve.gov FOMC calendars (2021-2026) + data/fomc_sep/ PDFs
      const FOMC_SEP_DATES = [
        '2021-03-17','2021-06-16','2021-09-22','2021-12-15',
        '2022-03-16','2022-06-15','2022-09-21','2022-12-14',
        '2023-03-22','2023-06-14','2023-09-20','2023-12-13',
        '2024-03-20','2024-06-12','2024-09-18','2024-12-18',
        '2025-03-19','2025-06-18','2025-09-17','2025-12-10',
        '2026-03-18','2026-06-17','2026-09-16','2026-12-09',
      ];
      const FOMC_NO_SEP_DATES = [
        '2021-01-27','2021-04-28','2021-07-28','2021-11-03',
        '2022-01-26','2022-05-04','2022-07-27','2022-11-02',
        '2023-02-01','2023-05-03','2023-07-26','2023-11-01',
        '2024-01-31','2024-05-01','2024-07-31','2024-11-07',
        '2025-01-29','2025-05-07','2025-07-30','2025-10-29',
        '2026-01-28','2026-04-29','2026-07-29','2026-10-28',
      ];
      // Also include any historical/future SEP dates parsed in SEP_HISTORY
      const sepDateSet = new Set(FOMC_SEP_DATES);
      for (const [dt] of (store.valuation['SEP_HISTORY'] || [])) {
        if (dt && dt >= '2012-01-01') sepDateSet.add(dt);
      }
      const sepRevByDate = {};
      try {
        const revRaw = JSON.parse(fs.readFileSync(path.join(VALUATION_DIR, 'sep_revisions.json'), 'utf8'));
        for (const r of (revRaw?.values || [])) { if (r.date) sepRevByDate[r.date] = r; }
      } catch (_) {}

      const apiKey = process.env.FRED_API_KEY;
      const allDates = [];
      for (const rel of RELEASE_CONFIG) {
        try {
          const url = `https://api.stlouisfed.org/fred/release/dates?release_id=${rel.id}&api_key=${apiKey}&file_type=json&sort_order=desc&limit=60`;
          const resp = await new Promise((resolve, reject) => {
            https.get(url, r => {
              let body = '';
              r.on('data', c => body += c);
              r.on('end', () => resolve(body));
              r.on('error', reject);
            }).on('error', reject);
          });
          const parsed = JSON.parse(resp);
          if (parsed.release_dates) {
            for (const rd of parsed.release_dates) {
              allDates.push({ date: rd.date, label: rel.label, tier: rel.tier, color: rel.color, url: rel.url });
            }
          }
        } catch(e) { console.log(`  ⚠️ Release ${rel.label} fetch failed: ${e.message}`); }
        await sleep(200);
      }
      // Add FOMC + SEP (purple) and FOMC Rate-Only (red) as separate distinct markers
      for (const fd of Array.from(sepDateSet).sort()) {
        allDates.push({ date: fd, label: 'FOMC + SEP', tier: 'S', color: '#9333ea', url: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm' });
      }
      for (const fd of FOMC_NO_SEP_DATES) {
        if (sepDateSet.has(fd)) continue;
        allDates.push({ date: fd, label: 'FOMC (No SEP)', tier: 'S', color: '#dc3545', url: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm' });
      }

      // Look up actual released values from FRED store
      const RELEASE_SERIES = {
        'CPI':           { series: 'MEDCPIM159SFRBCLE', transform: null, suffix: '% (Median YoY)' },
        'NFP':           { series: 'PAYEMS', transform: 'mom_abs', suffix: 'k jobs' },
        'PCE':           { series: 'PCEPILFE', transform: 'yoy', suffix: '% YoY' },
        'GDP':           { series: 'GDPNOW', transform: null, suffix: '%' },
        'PPI':           { series: 'PPIFIS', transform: 'yoy', suffix: '% YoY' },
        'FOMC + SEP':    { series: 'DFF', transform: 'fomc_eff', suffix: '%' },
        'FOMC (No SEP)': { series: 'DFF', transform: 'fomc_eff', suffix: '%' },
      };
      const todayIso = etNow().date;
      for (const item of allDates) {
        if (item.date > todayIso) continue; // never attach realized figures to future scheduled dates
        const cfg = RELEASE_SERIES[item.label];
        if (!cfg) continue;
        const vals = store.fred[cfg.series];
        if (!vals || vals.length < 2) continue;
        // For FOMC decisions (2pm ET Wed), rate changes take effect on Thursday (> item.date)
        let val = null;
        if (cfg.transform === 'fomc_eff') {
          const maxNext = new Date(item.date + 'T00:00:00Z');
          maxNext.setUTCDate(maxNext.getUTCDate() + 5);
          const maxNextStr = maxNext.toISOString().slice(0, 10);
          for (let i = 0; i < vals.length; i++) {
            if (vals[i][0] > item.date && vals[i][0] <= maxNextStr) { val = vals[i][1]; break; }
          }
          if (val == null) {
            for (let i = vals.length - 1; i >= 0; i--) {
              if (vals[i][0] <= item.date) { val = vals[i][1]; break; }
            }
          }
        } else {
          for (let i = vals.length - 1; i >= 0; i--) {
            if (vals[i][0] <= item.date) { val = vals[i][1]; break; }
          }
        }
        if (val == null) continue;
        if (cfg.transform === 'yoy') {
          // Find value ~12 months earlier
          const cutDate = new Date(item.date);
          cutDate.setFullYear(cutDate.getFullYear() - 1);
          const cutStr = cutDate.toISOString().slice(0, 10);
          let prev = null;
          for (let i = vals.length - 1; i >= 0; i--) {
            if (vals[i][0] <= cutStr) { prev = vals[i][1]; break; }
          }
          if (prev && prev !== 0) {
            item.figure = +((val - prev) / prev * 100).toFixed(2);
            item.figureStr = item.figure.toFixed(1) + cfg.suffix;
          }
        } else if (cfg.transform === 'mom_abs') {
          // Month-over-month absolute change
          const cutDate = new Date(item.date);
          cutDate.setMonth(cutDate.getMonth() - 1);
          const cutStr = cutDate.toISOString().slice(0, 10);
          let prev = null;
          for (let i = vals.length - 1; i >= 0; i--) {
            if (vals[i][0] <= cutStr) { prev = vals[i][1]; break; }
          }
          if (prev != null) {
            item.figure = val - prev;
            item.figureStr = (item.figure >= 0 ? '+' : '') + item.figure.toFixed(0) + cfg.suffix;
          }
        } else if (cfg.transform === 'fomc_eff') {
          item.figure = val;
          let s = `EFFR ${val.toFixed(2)}%`;
          if (item.label === 'FOMC + SEP' && sepRevByDate[item.date]) {
            const rv = sepRevByDate[item.date];
            const fmtRev = x => x == null ? '—' : `${x >= 0 ? '+' : ''}${Number(x).toFixed(1)}pp`;
            s += ` · SEP Core PCE ${fmtRev(rv.pce_rev)} / Dot ${fmtRev(rv.rate_rev)}`;
          }
          item.figureStr = s;
        } else {
          item.figure = val;
          item.figureStr = val.toFixed(2) + cfg.suffix;
        }
      }
      store._releases = allDates;
      store._releasesTs = Date.now();
    }
    res.end(JSON.stringify({ releases: store._releases || [] }));
  } else if (p === '/api/world') {
    // ── World Overview & Global Production Chain API (18 Economies × Stocks / USD Stocks / 10Y+2Y Bonds / FX + Credit + Carry + Real Economy) ──
    const chartKeyOf = (spec) => {
      if (!spec) return '';
      if (spec.chartKey) return spec.chartKey;
      if (spec.yahoo) return spec.yahoo;
      if (spec.fred) return spec.fred;
      if (spec.val) return 'val:' + spec.val;
      return '';
    };
    const buildPackFromVals = (vals, label, chartKey, mode, extra = {}) => {
      // mode: 'eq' (% chg), 'bond' (% yield -> bp chg = abs*100), 'bp' (already in bp -> abs chg = bp),
      //       'abs' (pt -> abs chg + pct), 'fx_direct' (% chg = local strength),
      //       'fx_indirect' (USD/XXX -> local strength = (prev/cur - 1)*100), 'fx_peg' (fixed peg)
      if (!vals || vals.length < 2) {
        return { label, pair: extra.pair || null, chartKey, value: null, date: null, z4y: null, changes: {}, mode, ...extra };
      }
      const isAbs = (mode === 'bond' || mode === 'bp' || mode === 'abs');
      const m = calcMetrics(vals, isAbs);
      const cur = m?.current ?? vals[vals.length - 1][1];
      const dt = vals[vals.length - 1][0];
      const changes = {};
      if (m && m.changes) {
        for (const [tf, v] of Object.entries(m.changes)) {
          if (v == null) { changes[tf] = null; continue; }
          if (mode === 'bond') {
            changes[tf] = +(v * 100).toFixed(1); // % yield diff -> bp
          } else if (mode === 'bp') {
            changes[tf] = +v.toFixed(1);         // already bp
          } else if (mode === 'abs') {
            changes[tf] = +v.toFixed(2);         // absolute point diff
          } else if (mode === 'fx_indirect') {
            const denom = 1 + v / 100;
            changes[tf] = denom > 0 ? +((1 / denom - 1) * 100).toFixed(2) : null;
          } else {
            changes[tf] = +v.toFixed(2);
          }
        }
      }
      const dec = mode === 'bond' ? 3 : (mode === 'bp' ? 1 : (mode.startsWith('fx') ? 4 : (Math.abs(cur) < 1 ? 5 : 2)));
      return {
        label,
        pair: extra.pair || null,
        chartKey,
        value: cur != null ? +Number(cur).toFixed(dec) : null,
        date: dt,
        z4y: m?.zscore ?? null,
        zAll: m?.zscoreAll ?? null,
        changes,
        mode,
        ...extra,
      };
    };
    const buildMetricPack = (spec, mode, extra = {}) =>
      buildPackFromVals(getWorldSeries(spec), spec.label, chartKeyOf(spec), mode, { pair: spec.pair || null, ...extra });

    const us10yVals = store.fred['DGS10'];
    const us10yCur = us10yVals && us10yVals.length ? us10yVals[us10yVals.length - 1][1] : null;
    const us2yVals = store.fred['DGS2'];
    const us2yCur = us2yVals && us2yVals.length ? us2yVals[us2yVals.length - 1][1] : null;

    const buildMacroPoint = (spec, dec = 1) => {
      if (!spec) return null;
      const vals = getWorldSeries(spec);
      const ck = chartKeyOf(spec);
      if (!vals || !vals.length) {
        return { value: null, prevValue: null, delta: null, date: null, sub: spec.sub || '', freq: spec.freq || '月频', chartKey: ck, points: 0 };
      }
      const last = vals[vals.length - 1];
      const lastTs = Date.parse(last[0] + 'T00:00:00Z');
      let prev = vals.length >= 2 ? vals[vals.length - 2] : null;
      // Skip same-month flash/final duplicate (< 15 days gap) when finding prior month's print
      for (let i = vals.length - 2; i >= 0; i--) {
        const gap = (lastTs - Date.parse(vals[i][0] + 'T00:00:00Z')) / 86400000;
        if (gap >= 15) { prev = vals[i]; break; }
      }
      const val = +Number(last[1]).toFixed(dec);
      const prevVal = prev != null ? +Number(prev[1]).toFixed(dec) : null;
      const delta = prevVal != null ? +(val - prevVal).toFixed(dec) : null;
      return {
        value: val,
        prevValue: prevVal,
        delta,
        date: last[0],
        prevDate: prev ? prev[0] : null,
        sub: spec.sub || '',
        freq: spec.freq || '月频',
        chartKey: ck,
        points: vals.length,
        firstDate: vals[0][0],
      };
    };

    // 1. 4-Stage × 18-Country Matrix (with exact daily USD-denominated equity + 2Y bond + 10Y-2Y curve + PMI/CPI/Unemployment)
    const stages = WORLD_STAGE_CONFIGS.map(st => {
      const countries = st.countries.map(c => {
        const equity = buildMetricPack(c.eq, 'eq');
        const usdVals = computeWorldUsdEquity(c);
        const usdChartKey = c.code === 'US' ? chartKeyOf(c.eq) : ('wldusd:' + c.code);
        const equityUsd = buildPackFromVals(usdVals, `${c.eq.label} (USD)`, usdChartKey, 'eq');

        const bond = buildMetricPack(c.bond, 'bond');
        if (bond.value != null && us10yCur != null && c.code !== 'US') {
          bond.spreadVsUsBp = +((bond.value - us10yCur) * 100).toFixed(0);
        }
        let bond2y = null;
        let curve10_2Bp = null;
        let curveChartKey = null;
        if (c.bond2y) {
          bond2y = buildMetricPack(c.bond2y, 'bond');
          if (bond.value != null && bond2y.value != null) {
            curve10_2Bp = +((bond.value - bond2y.value) * 100).toFixed(0);
          }
          const cid = c.code.toLowerCase() + '_10_2';
          if (WORLD_SPREAD_SPECS[cid]) curveChartKey = 'wldspread:' + cid;
        }

        const fx = buildMetricPack(c.fx, c.fx.mode);
        const macro = {
          pmi:   buildMacroPoint(c.macro?.pmi, 1),
          cpi:   buildMacroPoint(c.macro?.cpi, 2),
          unemp: buildMacroPoint(c.macro?.unemp, 2),
        };
        return {
          code: c.code, emoji: c.emoji, name: c.name, role: c.role, link: c.link || null,
          equity, equityUsd, bond, bond2y, curve10_2Bp, curveChartKey, fx, macro,
        };
      });
      return { id: st.id, title: st.title, shortTitle: st.shortTitle, subtitle: st.subtitle, countries };
    });

    // 2. Credit Spreads & Bond Volatility Monitor (MOVE vs VIX + US HY / EM OAS / CDX / AI 5Y CDS + Full 12-Company Breakdown)
    const usHyBpVals = (store.fred['BAMLH0A0HYM2'] || []).map(([d, v]) => [d, +(v * 100).toFixed(1)]);
    let hyWiden2m = null, hyPeak2m = null;
    if (usHyBpVals.length >= 2) {
      const curHy = usHyBpVals[usHyBpVals.length - 1][1];
      const cut2m = new Date(usHyBpVals[usHyBpVals.length - 1][0] + 'T00:00:00Z');
      cut2m.setUTCDate(cut2m.getUTCDate() - 60);
      const cutStr = cut2m.toISOString().slice(0, 10);
      let base2m = null;
      const win2m = [];
      for (let i = usHyBpVals.length - 1; i >= 0; i--) {
        if (usHyBpVals[i][0] >= cutStr) win2m.push(usHyBpVals[i][1]);
        if (usHyBpVals[i][0] <= cutStr) { base2m = usHyBpVals[i][1]; break; }
      }
      if (base2m != null) hyWiden2m = +(curHy - base2m).toFixed(1);
      if (win2m.length) hyPeak2m = Math.round(Math.max(...win2m));
    }

    // Build transparent AI 5Y CDS breakdown (exact 7 Core IG constituents of AIC_CDS_AI_AVG + 5 extended high-beta refs)
    const AI_CDS_META = [
      { key:'ORACLE',    name:'Oracle 甲骨文',    ticker:'ORCL', rating:'BBB',  core:true  },
      { key:'BROADCOM',  name:'Broadcom 博通',    ticker:'AVGO', rating:'BBB+', core:true  },
      { key:'NVIDIA',    name:'NVIDIA 英伟达',    ticker:'NVDA', rating:'AA-',  core:true  },
      { key:'META',      name:'Meta Platforms',   ticker:'META', rating:'AA-',  core:true  },
      { key:'AMAZON',    name:'Amazon 亚马逊',    ticker:'AMZN', rating:'AA',   core:true  },
      { key:'ALPHABET',  name:'Alphabet 谷歌',    ticker:'GOOGL',rating:'AA+',  core:true  },
      { key:'MICROSOFT', name:'Microsoft 微软',   ticker:'MSFT', rating:'AAA',  core:true  },
      { key:'COREWEAVE', name:'CoreWeave (AI云)', ticker:'CRWV', rating:'B+',   core:false },
      { key:'SOFTBANK',  name:'SoftBank 软银',    ticker:'SFTBY',rating:'BB+',  core:false },
      { key:'AMD',       name:'AMD 超威半导体',   ticker:'AMD',  rating:'A',    core:false },
      { key:'INTEL',     name:'Intel 英特尔',     ticker:'INTC', rating:'BBB',  core:false },
      { key:'DELL',      name:'Dell 戴尔',        ticker:'DELL', rating:'BBB',  core:false },
    ];
    const buildCdsComp = (m) => {
      const arr = store.valuation['AIC_CDS_' + m.key] || [];
      const pk = buildPackFromVals(arr, `${m.name} 5Y CDS`, 'val:AIC_CDS_' + m.key, 'bp');
      return {
        key: m.key, name: m.name, ticker: m.ticker, rating: m.rating, core: m.core,
        value: pk.value, chg1m: pk.changes?.['1m'] ?? null, chg1w: pk.changes?.['1w'] ?? null,
        date: pk.date, chartKey: pk.chartKey,
      };
    };
    const core7 = AI_CDS_META.filter(m => m.core).map(buildCdsComp).sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
    const extended5 = AI_CDS_META.filter(m => !m.core).map(buildCdsComp).sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
    const coreVals = core7.map(x => x.value).filter(v => v != null).sort((a, b) => a - b);
    const coreMean = coreVals.length ? +(coreVals.reduce((a, b) => a + b, 0) / coreVals.length).toFixed(1) : null;
    const coreMedian = coreVals.length
      ? (coreVals.length % 2 ? coreVals[coreVals.length >> 1] : +((coreVals[(coreVals.length >> 1) - 1] + coreVals[coreVals.length >> 1]) / 2).toFixed(1))
      : null;

    // 2b. Dollar Money-Market Plumbing (SOFR - IORB + Fed SRF Daily Usage), Fed Pricing & VIX/VIX3M Structure
    const sofrIorbVals = computeSpread('SOFR', 'IORB', 100) || [];
    const srfVals      = store.fred['RPONTTLD'] || [];
    const vixRatioVals = computeVixRatioSeries();
    const fedTermVals  = computeFedTerminalSeries();
    const fedPricing   = computeFedPricing();

    const srfRecent5   = srfVals.slice(-5);
    const srfPeak5Pt   = srfRecent5.length ? srfRecent5.reduce((mx, p) => (p[1] > mx[1] ? p : mx), srfRecent5[0]) : null;
    const srfPeak5     = srfPeak5Pt ? +Number(srfPeak5Pt[1]).toFixed(1) : null;
    const srfPeak5Date = srfPeak5Pt ? srfPeak5Pt[0] : null;

    const vrRecent5    = vixRatioVals.slice(-5);
    const vrPeak5Pt    = vrRecent5.length ? vrRecent5.reduce((mx, p) => (p[1] > mx[1] ? p : mx), vrRecent5[0]) : null;
    const vrPeak5      = vrPeak5Pt ? +Number(vrPeak5Pt[1]).toFixed(2) : null;
    const vrPeak5Date  = vrPeak5Pt ? vrPeak5Pt[0] : null;

    const vixArrLast   = (store.yahoo['^VIX'] || []).slice(-1)[0];
    const vix3mArrLast = (store.yahoo['^VIX3M'] || []).slice(-1)[0];

    const vixRatioPack = buildPackFromVals(vixRatioVals, 'VIX / VIX3M 恐慌结构', 'vix_ratio', 'abs', {
      unit: 'x', warn: 0.95, danger: 1.00,
      peak5d: vrPeak5, peak5dDate: vrPeak5Date,
      vixLatest: vixArrLast ? +Number(vixArrLast[1]).toFixed(1) : null,
      vix3mLatest: vix3mArrLast ? +Number(vix3mArrLast[1]).toFixed(1) : null,
      sub: `1M÷3M 波动期限比（>1.0 倒挂=抢买保护${vixArrLast && vix3mArrLast ? ` · ${vixArrLast[1].toFixed(1)}/${vix3mArrLast[1].toFixed(1)}` : ''}${vrPeak5 != null ? ` · 5日峰 ${vrPeak5.toFixed(2)}` : ''}）`,
    });
    const sofrIorbPack = buildPackFromVals(sofrIorbVals, 'SOFR − IORB 美元水管', 'sofr_iorb', 'bp', {
      unit: 'bp', warn: 5.01, danger: 15,
      sub: '银行间隔夜拆借−准备金利率（平时≤0 · >+5bp 现金吃紧亮黄灯）',
    });
    const srfPack = buildPackFromVals(srfVals, '美联储 SRF 日用量', 'RPONTTLD', 'abs', {
      unit: '$B', warn: 20, danger: 50,
      peak5d: srfPeak5, peak5dDate: srfPeak5Date,
      trendWarn: srfPeak5 != null && srfPeak5 >= 20,
      sub: `Standing Repo 流动性窗口（≥$20B 黄灯${srfPeak5 != null ? ` · 近5日峰 $${srfPeak5.toFixed(1)}B (${srfPeak5Date?.slice(5) || ''})` : ''}）`,
    });
    const fedTermPack = buildPackFromVals(fedTermVals, 'Fed 隐含终端利率', 'fed_terminal', 'bond', {
      unit: '%', isFedPricing: true, fedPricing,
      sub: fedPricing
        ? `${fedPricing.nextMeetingLabel} FOMC: ${fedPricing.outcomes.map(o => `${o.label} ${o.prob}%`).join(' / ')} · 终端 ${fedPricing.terminalMonth?.slice(2) || ''}`
        : 'CME 联邦基金期货隐含终端利率',
    });

    const siVal = sofrIorbPack.value, srfVal = srfPack.value, vrVal = vixRatioPack.value;
    const plumbingLevel = (siVal != null && siVal >= 15) || (srfVal != null && srfVal >= 50)
      ? 'danger'
      : ((siVal != null && siVal > 5) || (srfVal != null && srfVal >= 20) || (srfPeak5 != null && srfPeak5 >= 20) ? 'warn' : 'calm');
    const plumbing = {
      level: plumbingLevel,
      sofrIorb: sofrIorbPack,
      srf: srfPack,
      srfPeak5d: srfPeak5,
      srfPeak5dDate: srfPeak5Date,
    };
    const volStructure = {
      level: vrVal != null && vrVal >= 1.0 ? 'danger' : (vrVal != null && vrVal >= 0.95 ? 'warn' : 'calm'),
      inverted: vrVal != null && vrVal >= 1.0,
      ratio: vixRatioPack,
      vixLatest: vixRatioPack.vixLatest,
      vix3mLatest: vixRatioPack.vix3mLatest,
      peak5d: vrPeak5,
      peak5dDate: vrPeak5Date,
    };

    const movePack  = buildPackFromVals(store.valuation['WLD_MOVE'],       'MOVE 美债波动率',   'val:WLD_MOVE',        'abs', { unit:'pt', sub:'ICE BofA 美债隐含波动（≥100警戒 / ≥120危机）', warn:100, danger:120 });
    const vixPack   = buildPackFromVals(store.yahoo['^VIX'],               'VIX 美股恐慌指数',  '^VIX',                'abs', { unit:'pt', sub:'标普500 30日波动（对照MOVE辨别股市回调vs危机）', warn:22,  danger:30  });
    const usHyPack  = buildPackFromVals(usHyBpVals,                        'US HY OAS 垃圾债利差','wldbp:BAMLH0A0HYM2', 'bp',  {
      unit:'bp', warn:350, danger:500, widen2m: hyWiden2m, peak2m: hyPeak2m,
      trendWarn: hyWiden2m != null && hyWiden2m >= 50,
      sub: `美高收益债 OAS（≥350bp或2M+50bp黄灯${hyWiden2m != null ? ` · 2M ${hyWiden2m >= 0 ? '+' : ''}${Math.round(hyWiden2m)}bp` : ''}${hyPeak2m != null ? ` · 2M高 ${hyPeak2m}bp` : ''}）`,
    });
    const emOasPack = buildPackFromVals(store.valuation['WLD_EM_OAS'],     'EM OAS 新兴市场利差', 'val:WLD_EM_OAS',     'bp',  { unit:'bp', sub:'ICE BofA 新兴市场企业+主权债 OAS（FRED 3Y日频）', warn:260, danger:350 });
    const emHyPack  = buildPackFromVals(store.valuation['WLD_EM_HY_OAS'],  'EM HY OAS 新兴高息债','val:WLD_EM_HY_OAS',  'bp',  { unit:'bp', sub:'新兴市场高收益债利差（危机传染金丝雀）', warn:550, danger:700 });
    const cdxIgPack = buildPackFromVals(store.valuation['AIC_CDS_CDX_IG'], 'CDX IG 5Y 投资级CDS','val:AIC_CDS_CDX_IG', 'bp',  { unit:'bp', sub:'北美投资级大企业5Y违约保险（DTCC日频）', warn:70,  danger:95  });
    const cdxHyPack = buildPackFromVals(store.valuation['AIC_CDS_CDX_HY'], 'CDX HY 5Y 高收益CDS','val:AIC_CDS_CDX_HY', 'bp',  { unit:'bp', sub:'北美高收益5Y违约保险（DTCC日频）', warn:400, danger:500 });
    const aiCdsPack = buildPackFromVals(store.valuation['AIC_CDS_AI_AVG'], 'AI 巨头 5Y CDS 均值','val:AIC_CDS_AI_AVG', 'bp',  {
      unit:'bp', warn:90, danger:130, isAiCds: true, coreMedian,
      sub: `7大IG核心等权均值（中位 ${coreMedian != null ? Math.round(coreMedian) + 'bp' : '—'} · 点击看12家成分明细）`,
    });

    const mv = movePack.value, vx = vixPack.value, hy = usHyPack.value, em = emOasPack.value, aiC = aiCdsPack.value;
    const hyPathTxt = `${hy != null ? Math.round(hy) : '—'}bp${hyWiden2m != null ? ` (2M ${hyWiden2m >= 0 ? '+' : ''}${Math.round(hyWiden2m)}bp${hyPeak2m && hyPeak2m > (hy || 0) ? `, 曾触${hyPeak2m}bp` : ''})` : ''}`;
    const aiTxt = aiC != null ? ` · AI 7巨头CDS均值 ${Math.round(aiC)}bp(中位${coreMedian != null ? Math.round(coreMedian) : '—'}bp)` : '';
    const plumbTxt = siVal != null ? ` · SOFR−IORB ${siVal >= 0 ? '+' : ''}${Math.round(siVal)}bp${srfPeak5 != null && srfPeak5 >= 20 ? ` / SRF 5日峰 $${srfPeak5.toFixed(1)}B` : ''}` : '';
    let stressVerdict = {
      level: 'calm',
      badge: '🟢 信用与债市平稳 · 无系统性危机信号',
      detail: `MOVE ${mv != null ? mv.toFixed(1) : '—'} · VIX ${vx != null ? vx.toFixed(1) : '—'} (${vrVal != null ? vrVal.toFixed(2) + 'x' : '—'}) · US HY ${hyPathTxt}${plumbTxt} — 债市流动性与企业信用均处常态区间。`,
    };
    if ((mv != null && mv >= 120 && vx != null && vx >= 25) || (hy != null && hy >= 500) || (em != null && em >= 350) || (plumbingLevel === 'danger' && vrVal != null && vrVal >= 1.0)) {
      stressVerdict = {
        level: 'crisis',
        badge: '🔴 系统性流动性 / 信用危机警报',
        detail: `MOVE(${mv?.toFixed(1) ?? '—'}) 与信用/流动性利差(US HY ${hyPathTxt} / EM ${em != null ? Math.round(em) : '—'}bp${plumbTxt})同步飙升，超出普通股市回调范畴，警惕流动性踩踏！`,
      };
    } else if ((mv != null && mv >= 100) || (hy != null && hy >= 350) || (hyWiden2m != null && hyWiden2m >= 50) || (em != null && em >= 260) || plumbingLevel !== 'calm' || (vrVal != null && vrVal >= 1.0) || (vx != null && vx >= 25 && mv != null && mv >= 90)) {
      stressVerdict = {
        level: 'warn',
        badge: plumbingLevel !== 'calm' ? '🟡 信用或美元水管边际转黄 · 紧盯流动性' : '🟡 信用利差边际转黄 · 局部承压警戒',
        detail: `US HY OAS 达 ${hyPathTxt}，MOVE ${mv?.toFixed(1) ?? '—'} · VIX/VIX3M ${vrVal != null ? vrVal.toFixed(2) : '—'}${plumbTxt}${aiTxt} — 尚未演变为系统性流动性危机，但局部压力已由绿转黄。`,
      };
    } else if (vx != null && vx >= 22 && (mv == null || mv < 100) && (hy == null || hy < 350) && (hyWiden2m == null || hyWiden2m < 50)) {
      stressVerdict = {
        level: 'equity_only',
        badge: '🔵 仅股市去杠杆 / 估值回调 · 债市信用尚稳',
        detail: `VIX(${vx.toFixed(1)})偏高，但 MOVE(${mv?.toFixed(1) ?? '—'})、US HY(${hyPathTxt})与美元水管仍平稳，属于股市内部波动而非广义信用危机。`,
      };
    }
    const creditStress = {
      verdict: stressVerdict,
      items: [sofrIorbPack, srfPack, fedTermPack, vixRatioPack, movePack, vixPack, usHyPack, emOasPack, emHyPack, cdxIgPack, cdxHyPack, aiCdsPack],
      aiCdsBreakdown: {
        method: '等权均值 (Equal-Weight Mean · 7 家核心投资级 AI 巨头，DTCC 日频 5Y CDS)',
        coreMean,
        coreMedian,
        core7,
        extended5,
      },
    };

    // 3. Short-End 2Y Carry Spreads & 10Y-2Y Sovereign Curves
    const carry2y = [];
    const curves10_2 = [];
    for (const [id, sp] of Object.entries(WORLD_SPREAD_SPECS)) {
      const vals = computeWorldSpreadBp(sp.a, sp.b);
      const aArr = getWorldSeries(sp.a), bArr = getWorldSeries(sp.b);
      const aCur = aArr && aArr.length ? +aArr[aArr.length - 1][1].toFixed(2) : null;
      const bCur = bArr && bArr.length ? +bArr[bArr.length - 1][1].toFixed(2) : null;
      const pack = buildPackFromVals(vals, sp.label, 'wldspread:' + id, 'bp', {
        id, emoji: sp.emoji, sub: sp.sub, aCur, bCur, unit: 'bp',
      });
      if (sp.group === 'carry2y') {
        carry2y.push(pack);
      } else {
        const v = pack.value;
        pack.curveState = v == null ? '—' : (v < 0 ? '🔴 倒挂 (紧缩/衰退信号)' : (v < 25 ? '🟡 偏平 (高息压制)' : (v > 100 ? '🟠 陡峭 (宽货币/通胀溢价)' : '🟢 正常正斜率')));
        curves10_2.push(pack);
      }
    }
    const carryAndCurves = { us2y: us2yCur, us10y: us10yCur, carry2y, curves10_2 };

    // 4. Physical Supply-Chain Hard-Data Validation (4 aligned stages)
    const buildRealMetric = (spec) => {
      const vals = getWorldSeries(spec);
      const chartKey = chartKeyOf(spec);
      if (!vals || !vals.length) {
        return { ...spec, chartKey, value: null, prevValue: null, delta: null, date: null, prevDate: null, points: 0, firstDate: null };
      }
      const last = vals[vals.length - 1];
      const prev = vals.length >= 2 ? vals[vals.length - 2] : null;
      const delta = prev != null ? +(last[1] - prev[1]).toFixed(2) : null;
      const pctDelta = (prev != null && prev[1] > 0) ? +((last[1] / prev[1] - 1) * 100).toFixed(1) : null;
      return {
        label: spec.label,
        sub: spec.sub,
        unit: spec.unit,
        freq: spec.freq,
        isPmi: !!spec.isPmi,
        isPctDelta: !!spec.isPctDelta,
        chartKey,
        value: +Number(last[1]).toFixed(spec.unit === 'pt' || spec.unit === '$/FEU' ? 0 : 1),
        prevValue: prev ? +Number(prev[1]).toFixed(spec.unit === 'pt' || spec.unit === '$/FEU' ? 0 : 1) : null,
        delta,
        pctDelta,
        date: last[0],
        prevDate: prev ? prev[0] : null,
        points: vals.length,
        firstDate: vals[0][0],
      };
    };

    const realEconomy = [
      {
        id: 'upstream', badge: '① 资源与干散货海运', cls: 'stage-1',
        items: [
          buildRealMetric({ val:'BDI', label:'BDI 波罗的海干散货', sub:'铁矿/煤炭/粮食大宗资源运价', unit:'pt', freq:'日频', isPctDelta:true }),
        ],
      },
      {
        id: 'chips', badge: '② 芯片与设备订单', cls: 'stage-2',
        items: [
          buildRealMetric({ val:'WLD_REAL_KR_EXP',  label:'韩国出口同比 YoY',   sub:'MOTIE官方 · 半导体/AI出口金丝雀', unit:'%', freq:'月频' }),
          buildRealMetric({ val:'WLD_REAL_TW_ORD',  label:'台湾外销订单 YoY',   sub:'MOEA官方 · AI芯片代工与科技订单', unit:'%', freq:'月频' }),
          buildRealMetric({ val:'WLD_REAL_JP_MACH', label:'日本核心机械订单 YoY', sub:'内阁府 · 高端设备资本开支周期',  unit:'%', freq:'月频' }),
        ],
      },
      {
        id: 'factory', badge: '③ 亚洲制造与集装箱', cls: 'stage-3',
        items: [
          buildRealMetric({ val:'WLD_REAL_WCI',     label:'Drewry WCI 集装箱运价', sub:'全球 40 尺货柜现货运价', unit:'$/FEU', freq:'周频', isPctDelta:true }),
          buildRealMetric({ val:'WLD_REAL_CN_EXP',  label:'中国出口同比 YoY',     sub:'海关总署(美元口径) · 实际出货',  unit:'%', freq:'月频' }),
          buildRealMetric({ val:'WLD_REAL_CN_PMI',  label:'中国官方制造业 PMI',   sub:'统计局 · 50 以上为景气扩张',    unit:'PMI', freq:'月频', isPmi:true }),
          buildRealMetric({ val:'WLD_REAL_KR_PMI',  label:'韩国制造业 PMI',       sub:'标普全球 · 东亚出口制造景气度',   unit:'PMI', freq:'月频', isPmi:true }),
        ],
      },
      {
        id: 'demand', badge: '④ 欧美终端制造与订单', cls: 'stage-4',
        items: [
          buildRealMetric({ val:'WLD_REAL_US_PMI',  label:'美国 ISM 制造业 PMI',  sub:'美国制造业景气总锚',   unit:'PMI', freq:'月频', isPmi:true }),
          buildRealMetric({ val:'WLD_REAL_US_NO',   label:'美国 ISM 新订单',      sub:'领先库存与进口需求',   unit:'PMI', freq:'月频', isPmi:true }),
          buildRealMetric({ val:'WLD_REAL_EU_PMI',  label:'欧元区制造业 PMI',     sub:'欧洲终端制造景气度',   unit:'PMI', freq:'月频', isPmi:true }),
        ],
      },
    ];

    // 5. Global commodity & liquidity macro bar
    const pulseConfig = [
      { label: 'S&P 500',    key: 'sp500',  yahoo: '^GSPC',    unit: 'pt',  mode: 'eq' },
      { label: 'DXY 美元',    key: 'dxy',    yahoo: 'DX-Y.NYB', unit: 'pt',  mode: 'eq' },
      { label: '美债 10Y',    key: 'us10y',  fred:  'DGS10',    unit: '%',   mode: 'bond' },
      { label: '美债 2Y',     key: 'us2y',   fred:  'DGS2',     unit: '%',   mode: 'bond' },
      { label: 'Copper 铜',  key: 'copper', yahoo: 'HG=F',     unit: '$',   mode: 'eq' },
      { label: 'Oil WTI 原油', key: 'oil',   yahoo: 'CL=F',     unit: '$',   mode: 'eq' },
      { label: 'Gold 黄金',   key: 'gold',   yahoo: 'GC=F',     unit: '$',   mode: 'eq' },
      { label: 'BDI 干散货',  key: 'bdi',    val:   'BDI',      unit: 'pt',  mode: 'eq' },
    ];
    const pulse = pulseConfig.map(pc => ({
      ...buildMetricPack(pc, pc.mode),
      key: pc.key,
      unit: pc.unit,
    }));

    // Hotspots: auto-detected from live curated RSS news (last 7 days) + optional manual override in HOTSPOTS
    const hotspotData = store.valuation['HOTSPOTS'] || {};
    const liveArticles = (loadNewsFromDisk().articles || []).filter(a => {
      const ts = new Date(a.date || a.seendate || 0).getTime();
      return Number.isFinite(ts) && (Date.now() - ts) <= 7 * 86400000;
    });
    const HOTSPOT_DEFS = [
      {
        id:'hormuz',
        name:'Hormuz 霍尔木兹',
        directRe:/hormuz|persian gulf|gulf of oman/i,
        re:/\birgc\b|\biran(?:ian)?\b(?!-backed).{0,60}(?:strait|tankers?|mines?|navy|blockade|seized?|missiles?|airstrikes?|strikes?|drones?|attacks?|nuclear)|(?:strait|tankers?|mines?|navy|blockade|seized?|missiles?|airstrikes?|strikes?|drones?|attacks?)\b.{0,60}\biran(?:ian)?\b/i,
        exclude:/\bhouthi|\byemen\b|\briyadh\b|\bred sea\b|\bhezbollah\b|\blebanon\b|\bgaza\b/i,
      },
      {
        id:'ukraine',
        name:'俄乌战局',
        re:/\bukrain(?:e|ian)\b|\brussia(?:n)?\b|\bkremlin\b|\bkyiv\b|\bputin\b|\bzelensky\b|black sea/i,
      },
      {
        id:'taiwan',
        name:'台湾海峡',
        re:/taiwan strait|cross-strait|pla navy|south china sea|\btaiwan\b.*(?:china|military|drill|missile|navy|war|blockade|invasion|defense)/i,
      },
      {
        id:'redsea',
        name:'红海 / 胡塞航运',
        re:/red sea|\bhouthi(?:s)?\b|bab el-mandeb|suez canal|\byemen\b/i,
      },
      {
        id:'korea',
        name:'朝鲜半岛',
        re:/north korea|\bpyongyang\b|korean peninsula|\bkim jong\b|\bicbm\b/i,
      },
    ];
    const GEO_CRIT_RE = /(?<!pre-|post-)\bwar\b(?!\s+(?:lows?|highs?|levels?|era|premium))|naval mines?|\bmines?\b|attacks?|missiles?|airstrikes?|\bstrikes?\b|blockade|tankers?|invasion|shelling|\bbombs?\b|drones?|irgc|clash|sunk|seized|escalat(?:es?|ion)|nuclear|artillery/i;
    const GEO_ELEV_RE = /tensions?|sanctions?|drills?|exercise|warns?|threats?|deploy|standoff|disrupt|shipping|ceasefire|military|troops|navy|oil supply|embargo/i;
    const SEV_RANK = { calm: 0, elevated: 1, critical: 2 };

    const hotspots = HOTSPOT_DEFS.map(def => {
      let autoStatus = 'calm';
      let topArticle = null;
      let matchCount = 0;
      for (const a of liveArticles) {
        const title = a.title || '';
        const matched = (def.directRe && def.directRe.test(title))
          || (def.re.test(title) && !(def.exclude && def.exclude.test(title)));
        if (!matched) continue;
        let lv = 'calm';
        if (GEO_CRIT_RE.test(title)) lv = 'critical';
        else if (GEO_ELEV_RE.test(title)) lv = 'elevated';
        if (lv === 'calm') continue;
        matchCount++;
        if (SEV_RANK[lv] > SEV_RANK[autoStatus]) {
          autoStatus = lv;
          topArticle = a;
        } else if (!topArticle && SEV_RANK[lv] >= SEV_RANK[autoStatus]) {
          topArticle = a;
        }
      }
      const manual = hotspotData[def.id] || 'calm';
      const status = SEV_RANK[manual] > SEV_RANK[autoStatus] ? manual : autoStatus;
      return {
        id: def.id,
        name: def.name,
        status,
        autoDetected: autoStatus !== 'calm',
        matchCount,
        headline: topArticle ? {
          title: topArticle.title,
          url: topArticle.url,
          source: topArticle.source || topArticle.domain || '',
          date: topArticle.date || topArticle.seendate || null,
        } : null,
      };
    });

    res.end(JSON.stringify({
      updated: new Date().toISOString(),
      us10y: us10yCur,
      us2y: us2yCur,
      stages,
      creditStress,
      plumbing,
      fedPricing,
      volStructure,
      carryAndCurves,
      realEconomy,
      pulse,
      hotspots,
    }));
  } else if (p === '/api/sector-eps') {
    // S&P 500 sector EPS: Yardeni / LSEG I/B/E/S quarterly operating EPS (2010Q1+) & 12M forward EPS (1995Q1+)
    try {
      const dir = path.join(DATA_DIR, 'sector_eps');
      const bySector = {};
      const loadCsv = (filename) => {
        const fp = path.join(dir, filename);
        if (!fs.existsSync(fp)) return;
        const lines = fs.readFileSync(fp, 'utf8').trim().split(/\r?\n/);
        const head = lines.shift().split(',');
        const ix = Object.fromEntries(head.map((h, i) => [h, i]));
        for (const ln of lines) {
          const c = ln.split(',');
          if (c[ix.index] !== 'S&P 500') continue;
          const s = (bySector[c[ix.sector]] ||= {
            sector: c[ix.sector],
            operating: { actual: [], estimate: [] },
            forward: { actual: [], estimate: [] },
            as_reported: { actual: [], estimate: [] },
          });
          if (s[c[ix.basis]] && s[c[ix.basis]][c[ix.status]]) {
            s[c[ix.basis]][c[ix.status]].push([c[ix.period], Number(c[ix.eps])]);
          }
        }
      };
      loadCsv('sector_eps_quarterly.csv');
      loadCsv('sector_eps_forward_1995.csv');
      const meta = JSON.parse(fs.readFileSync(path.join(dir, 'sector_eps_meta.json'), 'utf8'));
      const order = ['ALL (index)', 'Information Technology', 'Communication Services', 'Consumer Discretionary', 'Consumer Staples',
        'Health Care', 'Financials', 'Industrials', 'Energy', 'Materials', 'Utilities', 'Real Estate'];
      const sectors = order.filter(k => bySector[k]).map(k => bySector[k]);
      res.end(JSON.stringify({ meta, sectors }));
    } catch (e) {
      res.writeHead(500); res.end(JSON.stringify({ error: 'sector-eps data unavailable: ' + e.message }));
    }
  } else if (p === '/api/premarket') {
    res.end(JSON.stringify(premarketStatus()));
  } else if (p === '/api/news') {
    const news = loadNewsFromDisk();
    res.end(JSON.stringify(news));
  } else if (p === '/api/news/refresh') {
    if (!requireLocalAdmin(req, res)) return;
    res.end(JSON.stringify({ status: 'started' }));
    fetchAllNews().catch(e => console.error('[News] Refresh error:', e));
  } else {
    // Serve HTML pages
    const fs = require('fs');
    let htmlFile = 'index.html';  // default: US dashboard
    if (p === '/world' || p === '/world.html') htmlFile = 'world.html';
    if (p === '/flow' || p === '/flow.html') htmlFile = 'flow.html';
    const htmlPath = require('path').join(__dirname, htmlFile);
    try {
      const html = fs.readFileSync(htmlPath);
      res.writeHead(200, { 
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      });
      res.end(html);
    } catch(e) {
      res.writeHead(404);
      res.end(JSON.stringify({ error: htmlFile + ' not found' }));
    }
  }
});

// ============================================
// STARTUP
// ============================================
server.listen(PORT, '127.0.0.1', async () => {
  console.log('');
  console.log('  ╔══════════════════════════════════════════╗');
  console.log('  ║  🔭 宏观观察器 — Data Server              ║');
  console.log('  ╠══════════════════════════════════════════╣');
  console.log(`  ║  🌐 http://localhost:${PORT}               ║`);
  console.log('  ║  GET /api/data      Dashboard data       ║');
  console.log('  ║  GET /api/news      Macro news feed      ║');
  console.log('  ║  GET /api/refresh   Incremental update   ║');
  console.log('  ║  GET /api/status    Download progress    ║');
  console.log('  ║  GET /api/redownload Full re-download    ║');
  console.log('  ╚══════════════════════════════════════════╝');
  console.log('');

  ensureDir(DATA_DIR); ensureDir(FRED_DIR); ensureDir(YAHOO_DIR);
  ensureDir(CSV_DIR); ensureDir(CSV_FRED); ensureDir(CSV_YAHOO);

  const loaded = loadAllFromDisk();
  const fredCount = Object.keys(store.fred).length;
  const yahooCount = Object.keys(store.yahoo).length;
  const yahooNeeded = allYahooSymbols().length;

  if (loaded > 0) {
    console.log(`  📂 Loaded ${loaded} cached files (FRED: ${fredCount}, Yahoo: ${yahooCount})`);
    // Regenerate CSVs from cached data
    let csvCount = 0;
    for (const [id, vals] of Object.entries(store.fred)) { saveCsv('fred', id, vals); csvCount++; }
    for (const [sym, vals] of Object.entries(store.yahoo)) { saveCsv('yahoo', sym, vals); csvCount++; }
    console.log(`  📄 Exported ${csvCount} CSV files to csv/ folder`);
    dlStatus = { state:'ready', progress:loaded, total:loaded, msg:'Loaded from cache' };
  }

  // Download anything that's missing
  const missingFred = FRED_SERIES_IDS.filter(id => !store.fred[id]);
  const missingYahoo = allYahooSymbols().filter(s => !store.yahoo[s]);

  if (missingFred.length > 0 || missingYahoo.length > 0) {
    console.log(`  📥 Missing data: FRED ${missingFred.length}, Yahoo ${missingYahoo.length} — downloading...`);
    await downloadAll(); // downloadAll already skips series that exist in store
  } else if (loaded === 0) {
    console.log('  📥 No cached data found, starting full download...');
    await downloadAll();
  } else {
    console.log('  ✅ All data present, ready!');
  }

  // Daily update, anchored to the US close (not to server start time):
  //   Yahoo batch once per completed NYSE session, at/after 18:15 ET (≈06:15/07:15 Beijing),
  //   so "Current / 1D Δ" always reflect the last finished session and agree with the live column after the close.
  //   FRED once per New York calendar day. Restarts catch up only what is missing (no repeated Yahoo batches).
  console.log(`\n  ⏰ Yahoo: once per completed session (after 18:15 ET) · FRED: once per day\n`);
  setTimeout(() => dailyTick().catch(e => console.error('Update error:', e)), 5000);
  setInterval(() => dailyTick().catch(e => console.error('Update error:', e)), 5 * 60 * 1000);

  // Hourly news refresh (GDELT + Fed RSS)
  const HOUR = 60 * 60 * 1000;
  setInterval(() => {
    fetchAllNews().catch(e => console.error('[News] Hourly refresh error:', e));
  }, HOUR);

  // Per-Component Daily Data Health Watchdog: audits all 14 components every 15 min & self-heals stale/failed updaters
  setTimeout(() => dataWatchdog.tick().catch(e => console.error('[Watchdog] Initial check error:', e)), 25000);
  setInterval(() => dataWatchdog.tick().catch(e => console.error('[Watchdog] Tick error:', e)), 15 * 60 * 1000);

  // Live prices: the scheduler checks every 5 min; liveTick() decides what (if anything) is due.
  setTimeout(() => liveTick().catch(e => console.error('Live error:', e)), 20000);
  setInterval(() => liveTick().catch(e => console.error('Live error:', e)), 5 * 60 * 1000);

  // Initial news + BofA FMS Cash + FINRA/CFTC fetch: 10s after startup (fast, don't block)
  setTimeout(() => {
    fetchAllNews().catch(e => console.error('[News] Initial fetch error:', e));
    updateBofaFmsCash().catch(e => console.error('[BofA FMS] Initial fetch error:', e));
    updateFinraAndCftc().catch(e => console.error('[FINRA/CFTC] Initial fetch error:', e));
  }, 10000);
});
