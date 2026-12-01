/**
 * fetch_news.js — Global Macro & Central Bank News Fetcher (Noise-Filtered)
 *
 * Sources (all free, reliable RSS — no rate-limited GDELT-only collapse):
 *   1. CNBC Economy & Macro RSS     — US/Global macro, inflation, tariffs, rates
 *   2. CNBC World News RSS          — China, Europe, Japan, EM, geopolitics, energy
 *   3. Financial Times Markets RSS  — Global FX, sovereign bonds, credit, central banks
 *   4. ECB Press Releases RSS       — European Central Bank policy & speeches
 *   5. Bank of Japan (BOJ) RSS      — BOJ monetary policy & Yen/JGB releases (admin filtered)
 *   6. Federal Reserve RSS          — Strictly filtered for FOMC/policy/speeches (admin junk dropped!)
 *
 * Output: data/news/macro_news.json
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

const NEWS_DIR = path.join(__dirname, '..', 'data', 'news');
const NEWS_FILE = path.join(NEWS_DIR, 'macro_news.json');

const RSS_FEEDS = [
  { id: 'cnbc_macro', name: 'CNBC Economy', domain: 'cnbc.com', sourceType: 'macro',  country: 'Global',
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258', limit: 18 },
  { id: 'cnbc_world', name: 'CNBC World',   domain: 'cnbc.com', sourceType: 'world',  country: 'Global',
    url: 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100727362', limit: 18 },
  { id: 'ft_markets', name: 'FT Markets',   domain: 'ft.com',   sourceType: 'market', country: 'Global',
    url: 'https://www.ft.com/markets?format=rss', limit: 15 },
  { id: 'ecb',        name: 'ECB',          domain: 'ecb.europa.eu', sourceType: 'cb', country: 'Eurozone',
    url: 'https://www.ecb.europa.eu/rss/press.html', limit: 12 },
  { id: 'boj',        name: 'BOJ',          domain: 'boj.or.jp', sourceType: 'cb', country: 'Japan',
    url: 'https://www.boj.or.jp/en/rss/whatsnew.xml', limit: 12 },
  { id: 'fed',        name: 'Federal Reserve', domain: 'federalreserve.gov', sourceType: 'fed', country: 'United States',
    url: 'https://www.federalreserve.gov/feeds/press_all.xml', limit: 15 },
];

// Filter out low-value administrative/regulatory announcements from Fed, ECB, and BOJ
const ADMIN_JUNK_RE = new RegExp([
  'college fed challenge', 'fed challenge', 'enforcement action', 'prohibition', 'cease and desist',
  'community advisory', 'dollar threshold', 'exemption threshold', 'asset-size threshold',
  'regulation [a-z]\\b', 'truth in lending', 'consumer leasing', 'home mortgage disclosure',
  'hmda', 'cra ', 'community reinvestment', 'approves application', 'merger application',
  'chair and deputy chair', 'reserve bank board', 'appoints ', 'announces appointment',
  'supervisory', 'examination', 'minor technical', 'statistical release calendar',
  'tender offer', 'auction result for', 'banknotes', 'commemorative coin', 'museum',
  'career', 'internship', 'conference registration', 'call for papers', 'working paper',
  'board of directors', 'public comment period', 'paperwork reduction', 'small entity',
].join('|'), 'i');

// Positive market-relevance filter specifically for Central Bank RSS items (Fed/ECB/BOJ)
const CB_POLICY_KEEP_RE = /fomc|interest rate|monetary policy|rate decision|statement on monetary|minutes|beige book|financial stability|powell|lagarde|ueda|inflation|outlook for economic|balance sheet|quantitative|liquidity|yield|exchange rate|gdp|tankan|speech by|press conference|governing council/i;

// Non-macro lifestyle, pundit, crypto-gossip, legal-dispute & operational-glitch filter
const NEWS_JUNK_RE = new RegExp([
  'horoscope', 'celebrity', '\\bnfl\\b', '\\bnba\\b', '\\bmlb\\b', '\\bnhl\\b',
  'movie', 'box office', 'oscar', 'grammy', 'recipe', 'dating', 'lottery', 'powerball', 'mega millions',
  'taylor swift', 'kardashian',
  'air-traffic', 'router failure', 'hemp industry', 'caribbean enclave',
  'blacklist\\b.*(?:dunn|law|firm|attorney)', 'law firm', 'fraudulent.*liquidation',
  'newsletter:', 'highlights two stocks', 'stocks on his list', 'stock picks', 'jim cramer', 'josh brown',
  'names new .* chief', 'compliance chief', 'house intelligence panel',
  'wlfi token', 'world liberty', 'crypto pool', 'trump media group', 'memecoin',
].join('|'), 'i');

// Positive macro / markets / commodities / central-bank / geopolitical relevance gate for general feeds
const MACRO_KEEP_RE = new RegExp([
  '\\bfed\\b', '\\bfomc\\b', '\\becb\\b', '\\bboj\\b', '\\bpboc\\b', '\\bboe\\b', '\\brbi\\b',
  'central bank', 'rate cut', 'rate hike', 'interest rates?', 'monetary policy', 'powell', 'lagarde', 'ueda',
  'inflation', '\\bcpi\\b', '\\bpce\\b', '\\bpmi\\b', '\\bgdp\\b', 'payrolls?', 'unemployment', 'recession',
  'economy', 'economic', 'fiscal', 'budget', 'tariffs?', 'trade war', 'export controls?', 'restricts? exports?',
  'outbound investment', 'sanctions?', '\\bimf\\b', 'world bank', '\\boecd\\b',
  's&p 500', 'nasdaq', 'dow jones', 'stock futures', '\\bstocks\\b', 'equit(?:y|ies)', 'market history', 'market support',
  '\\bbonds?\\b', '\\byields?\\b', 'treasur(?:y|ies)', 'sovereign', '\\bdollar\\b', '\\byen\\b', '\\beuro\\b',
  '\\byuan\\b', 'renminbi', 'currenc(?:y|ies)', '\\bfx\\b', '\\bcredit\\b', '\\bcds\\b', 'default', '\\bspreads?\\b',
  'global finance', 'financial stability', 'liquidity', 'valuation', 'fundraising',
  '\\boil\\b', '\\bopec\\b', 'brent', '\\bwti\\b', '\\blng\\b', 'natural gas', 'gas boom', 'energy infrastructure',
  '\\bcopper\\b', '\\blithium\\b', '\\bgold\\b', 'miners?', 'mining', 'commodit(?:y|ies)', 'shipping', 'freight',
  'semiconductors?', 'supply chain', 'ai boom', 'ai trade',
  'hormuz', 'houthi', 'yemen', 'red sea', '\\biran\\b', 'saudi', 'ukraine', 'russia', 'taiwan',
  'beijing', 'middle east', 'missiles?', '\\bwar\\b', 'ceasefire', 'blockade', 'tankers?',
].join('|'), 'i');

function httpGet(url, timeoutMs = 15000, depth = 0) {
  return new Promise((resolve, reject) => {
    if (depth > 4) return reject(new Error('too many redirects'));
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'application/rss+xml, application/xml, text/xml, */*',
      },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const nextUrl = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).toString();
        return httpGet(nextUrl, timeoutMs, depth + 1).then(resolve).catch(reject);
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function decodeXmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(xml, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
  const m = xml.match(re);
  return m ? decodeXmlEntities(m[1]) : null;
}

function extractAllItems(xml) {
  const items = [];
  const re = /<(?:item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/(?:item|entry)>/gi;
  let m;
  while ((m = re.exec(xml)) !== null) items.push(m[1]);
  return items;
}

function parseRssDate(raw) {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function classifyArticle(title, sourceType) {
  const t = (title || '').toLowerCase();
  if (sourceType === 'cb' || sourceType === 'fed' || /\bfed\b|\bfomc\b|\becb\b|\bboj\b|\bpboc\b|central bank|rate cut|rate hike|powell|lagarde|ueda|monetary policy/.test(t)) {
    return '🏛️ 央行政策';
  }
  if (/\boil\b|\bopec\b|\bgold\b|\bcopper\b|tariff|\bwar\b|missile|sanction|\bchina\b|\btaiwan\b|\biran\b|\brussia\b|\bukraine\b|\bisrael\b|middle east|shipping|hormuz|red sea|tanker/.test(t)) {
    return '🛢️ 地缘/大宗';
  }
  if (/\bbonds?\b|\byields?\b|treasury|\bdollar\b|\byen\b|\beuro\b|\byuan\b|\bcredit\b|\bcds\b|default|\bspreads?\b|currency|\bfx\b|\bdebt\b/.test(t)) {
    return '🏦 债汇/信用';
  }
  return '🌍 全球宏观';
}

async function fetchFeed(feed) {
  try {
    const { status, body } = await httpGet(feed.url, 15000);
    if (status !== 200 || !body) {
      console.log(`[News] ${feed.name} HTTP ${status}`);
      return [];
    }
    const rawItems = extractAllItems(body);
    const out = [];
    for (const raw of rawItems) {
      const title = extractTag(raw, 'title') || '';
      let url = extractTag(raw, 'link') || '';
      if (!url) {
        const hrefM = raw.match(/<link[^>]+href="([^"]+)"/i);
        if (hrefM) url = hrefM[1];
      }
      const pubRaw = extractTag(raw, 'pubDate') || extractTag(raw, 'dc:date') || extractTag(raw, 'updated') || extractTag(raw, 'published') || '';
      const isoDate = parseRssDate(pubRaw);
      const desc = extractTag(raw, 'description') || '';
      if (!title || !url || !isoDate) continue;

      // Filter administrative junk & non-macro noise
      if (ADMIN_JUNK_RE.test(title)) continue;
      if (NEWS_JUNK_RE.test(title)) continue;
      if ((feed.sourceType === 'cb' || feed.sourceType === 'fed') && !CB_POLICY_KEEP_RE.test(title + ' ' + desc)) continue;
      if (feed.sourceType !== 'cb' && feed.sourceType !== 'fed' && !MACRO_KEEP_RE.test(title)) continue;

      out.push({
        title,
        url,
        source: feed.name,
        domain: feed.domain,
        sourceType: feed.sourceType,
        category: classifyArticle(title, feed.sourceType),
        date: isoDate,
        seendate: isoDate,
        country: feed.country,
        description: desc.slice(0, 200),
      });
      if (out.length >= feed.limit) break;
    }
    console.log(`[News] ${feed.name}: kept ${out.length}/${rawItems.length} items`);
    return out;
  } catch (err) {
    console.log(`[News] ${feed.name} failed: ${err.message}`);
    return [];
  }
}

async function fetchAllNews() {
  const lists = await Promise.all(RSS_FEEDS.map(fetchFeed));
  const seen = new Set();
  const seenTitle = new Set();
  const merged = [];

  for (const list of lists) {
    for (const a of list) {
      const normTitle = a.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60);
      if (seen.has(a.url) || seenTitle.has(normTitle)) continue;
      seen.add(a.url);
      seenTitle.add(normTitle);
      merged.push(a);
    }
  }
  merged.sort((a, b) => new Date(b.date) - new Date(a.date));

  const countsBySource = {};
  for (const a of merged) countsBySource[a.source] = (countsBySource[a.source] || 0) + 1;

  const result = {
    updated: new Date().toISOString(),
    totalFetched: merged.length,
    countsBySource,
    articles: merged.slice(0, 60),
  };

  if (!fs.existsSync(NEWS_DIR)) fs.mkdirSync(NEWS_DIR, { recursive: true });
  fs.writeFileSync(NEWS_FILE, JSON.stringify(result, null, 2));
  console.log(`[News] Saved ${result.articles.length} curated global macro articles:`, countsBySource);
  return result;
}

function loadNewsFromDisk() {
  try {
    if (fs.existsSync(NEWS_FILE)) {
      return JSON.parse(fs.readFileSync(NEWS_FILE, 'utf8'));
    }
  } catch (err) {
    console.log(`[News] Failed to load cached news: ${err.message}`);
  }
  return { updated: null, totalFetched: 0, countsBySource: {}, articles: [] };
}

module.exports = { fetchAllNews, loadNewsFromDisk };
