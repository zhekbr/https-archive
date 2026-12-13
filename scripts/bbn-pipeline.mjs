// ============================================================
// BBN Automated Breaking News Pipeline (GitHub Actions / Node 22)
// Replaces n8n workflow with zero external dependencies:
// 20 RSS Feeds -> Recency Filter -> Supabase Dedupe ->
// 6-Key Groq Rotation (Analyzer + EN/PT Editorial) -> Jina AI -> Supabase
// ============================================================

import fs from 'fs';
import { toSlug } from '../shared.mjs';
import {
  findBestBackgroundImage,
  createImageRenderer,
  renderPngToReelMp4,
  uploadImageToSupabase,
  deleteImageFromSupabase,
} from './generate-image.mjs';
import {
  getPostPulseAccessToken,
  publishToPostPulse,
} from './postpulse.mjs';

const DRY_RUN = process.argv.includes('--dry-run') || process.env.DRY_RUN === 'true';
const MAX_ANALYZE = parseInt(process.env.BBN_MAX_ANALYZE || '15', 10);
const MAX_PUBLISH = parseInt(process.env.BBN_MAX_PUBLISH || '4', 10);
const MIN_ALERT_SCORE = parseInt(process.env.BBN_MIN_SCORE || '8', 10);
const MAX_AI_SIMILARITY = parseInt(process.env.BBN_MAX_SIMILARITY || '60', 10);
const MAX_LOCAL_SIMILARITY = parseInt(process.env.BBN_MAX_LOCAL_SIMILARITY || '50', 10);
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const LLM_COOLDOWN_MS = parseInt(process.env.LLM_COOLDOWN_MINUTES || '120', 10) * 60 * 1000; // 2 hours

function loadOpenRouterKeys() {
  const keys = [];
  for (const envVal of [process.env.OPENROUTER_API_KEYS, process.env.OPENROUTER_API_KEY]) {
    if (!envVal) continue;
    keys.push(
      ...envVal
        .split(/[\s,;]+/)
        .map((k) => k.trim())
        .filter((k) => /^sk-or-/i.test(k))
    );
  }
  return [...new Set(keys)];
}

const OPENROUTER_KEYS = loadOpenRouterKeys();
let openRouterKeyCursor = 0;

const OPENROUTER_MODELS = (
  process.env.OPENROUTER_MODEL
    ? [
        process.env.OPENROUTER_MODEL.trim(),
        'google/gemma-4-26b-a4b-it:free',
        'google/gemma-4-31b-it:free',
        'openrouter/free',
      ]
    : [
        'google/gemma-4-26b-a4b-it:free',
        'google/gemma-4-31b-it:free',
        'openrouter/free',
      ]
).filter((m, idx, arr) => m && arr.indexOf(m) === idx);

// Ultra-cheap high-quality paid OpenRouter models (fast Gemini 2.5 Flash-Lite first to avoid DeepSeek timeouts)
const OPENROUTER_PAID_MODELS = [
  'google/gemini-2.5-flash-lite', // $0.10/M in, $0.40/M out — blazing fast (~2-4s) & fluent EN/PT
  'openai/gpt-4o-mini',           // $0.15/M in, $0.60/M out — fast & rock-solid fallback
  'deepseek/deepseek-v3.2',       // $0.26/M in, $0.38/M out — backup (slower under peak load)
];
const OPENROUTER_PAID_INTERVAL_MINUTES = parseInt(process.env.OPENROUTER_PAID_INTERVAL_MINUTES || '180', 10); // 3 hours

const BBN_API_URL = (process.env.BBN_API_URL || 'https://bbnews.cc').replace(/\/+$/, '');
const BBN_ADMIN_SECRET = (process.env.BBN_ADMIN_SECRET || '').trim();
const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const JINA_KEYS = [process.env.JINA_API_KEY, process.env.JINA_API_KEY2, ...(process.env.JINA_API_KEYS || '').split(/[\s,;]+/)]
  .map((k) => String(k || '').trim())
  .filter(Boolean)
  .filter((k, idx, arr) => arr.indexOf(k) === idx);
let jinaKeyCursor = 0;
const PEXELS_API_KEY = process.env.PEXELS_API_KEY || '';
const POSTPULSE_CLIENT_ID = (process.env.POSTPULSE_CLIENT_ID || '').trim();
const POSTPULSE_CLIENT_SECRET = (process.env.POSTPULSE_CLIENT_SECRET || '').trim();
const POSTPULSE_REFRESH_TOKEN = (process.env.POSTPULSE_REFRESH_TOKEN || '').trim();

// Parse multiple Groq keys from GROQ_API_KEYS (comma/newline/space separated) or GROQ_API_KEY_1..N
// Keeps only tokens starting with "gsk_" so stray labels/notes are ignored.
function loadGroqKeys() {
  const keys = [];
  if (process.env.GROQ_API_KEYS) {
    keys.push(
      ...process.env.GROQ_API_KEYS.split(/[\s,;]+/)
        .map((k) => k.trim())
        .filter((k) => /^gsk_/i.test(k))
    );
  }
  for (let i = 1; i <= 20; i++) {
    const k = process.env[`GROQ_API_KEY_${i}`];
    if (k && /^gsk_/i.test(k.trim())) keys.push(k.trim());
  }
  if (process.env.GROQ_API_KEY && /^gsk_/i.test(process.env.GROQ_API_KEY.trim())) {
    keys.push(process.env.GROQ_API_KEY.trim());
  }
  return [...new Set(keys)];
}

const GROQ_KEYS = loadGroqKeys();
let groqKeyCursor = 0;
const exhaustedGroqKeysByModel = new Map();
function getExhaustedSet(model) {
  if (!exhaustedGroqKeysByModel.has(model)) exhaustedGroqKeysByModel.set(model, new Set());
  return exhaustedGroqKeysByModel.get(model);
}
const invalidGroqKeys = new Set();

// Persistent 2-hour cooldown map across GitHub Actions runs (stored in Supabase `system_tokens`)
let llmCooldowns = {};
let llmCooldownsDirty = false;

function isModelInCooldown(id) {
  const until = Number(llmCooldowns[id] || 0);
  return until > Date.now();
}

function putModelInCooldown(id, reason, durationMs = LLM_COOLDOWN_MS) {
  const until = Date.now() + durationMs;
  llmCooldowns[id] = until;
  llmCooldownsDirty = true;
  const mins = Math.round(durationMs / 60000);
  console.warn(`⏸️ [Cooldown] ${id} paused for ${mins}m (${reason})`);
}

async function loadLlmCooldowns() {
  try {
    let raw = '';
    if (BBN_ADMIN_SECRET) {
      const res = await fetch(`${BBN_API_URL}/api/admin/tokens/llm_cooldowns`, {
        signal: AbortSignal.timeout(10000),
        headers: { 'Authorization': `Bearer ${BBN_ADMIN_SECRET}` },
      });
      if (!res.ok) return;
      const row = await res.json();
      raw = row?.access_token || '';
    } else if (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/system_tokens?service=eq.llm_cooldowns&select=access_token`, {
        signal: AbortSignal.timeout(10000),
        headers: {
          'apikey': SUPABASE_SERVICE_ROLE_KEY,
          'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        },
      });
      if (!res.ok) return;
      const rows = await res.json();
      raw = rows?.[0]?.access_token || '';
    }
    if (!raw) return;
    const parsed = JSON.parse(raw);
    const now = Date.now();
    llmCooldowns = {};
    for (const [k, until] of Object.entries(parsed || {})) {
      if (Number(until) > now) llmCooldowns[k] = Number(until);
    }
    const active = Object.keys(llmCooldowns);
    if (active.length > 0) {
      console.log(`⏱️ [Cooldown] Skipping ${active.length} rate-limited model(s) (2h window): ${active.join(', ')}`);
    }
  } catch {
    // ignore load error
  }
}

async function saveLlmCooldowns() {
  if (!llmCooldownsDirty) return;
  try {
    const now = Date.now();
    const pruned = {};
    for (const [k, until] of Object.entries(llmCooldowns)) {
      if (Number(until) > now) pruned[k] = Number(until);
    }
    if (BBN_ADMIN_SECRET) {
      await fetch(`${BBN_API_URL}/api/admin/tokens/llm_cooldowns`, {
        method: 'PUT',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Authorization': `Bearer ${BBN_ADMIN_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ access_token: JSON.stringify(pruned) }),
      });
      llmCooldownsDirty = false;
      return;
    }
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
    await fetch(`${SUPABASE_URL}/rest/v1/system_tokens?on_conflict=service`, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: {
        'apikey': SUPABASE_SERVICE_ROLE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify({
        service: 'llm_cooldowns',
        access_token: JSON.stringify(pruned),
        updated_at: new Date().toISOString(),
      }),
    });
    llmCooldownsDirty = false;
  } catch (err) {
    console.warn(`[Cooldown] Could not save llm_cooldowns: ${err.message}`);
  }
}

// ── 41 Feeds (33 News RSS + 8 Primary AI/Tech Research & White Paper Sources) ───
const RSS_FEEDS = [
  { name: 'CNBC', url: 'https://www.cnbc.com/id/100727362/device/rss/rss.html' },
  { name: 'SCMP', url: 'https://www.scmp.com/rss/91/feed' },
  { name: 'Foreign Policy', url: 'https://foreignpolicy.com/feed/' },
  { name: 'Defense News', url: 'https://www.defensenews.com/arc/outboundfeeds/rss/' },
  { name: 'OilPrice', url: 'https://oilprice.com/rss/main' },
  { name: 'Middle East Eye', url: 'https://www.middleeasteye.net/rss' },
  { name: 'Kitco', url: 'https://www.kitco.com/news/category/gold/feed/' },
  { name: 'MarketWatch', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories' },
  { name: 'Investing.com', url: 'https://www.investing.com/rss/news.rss' },
  { name: 'Financial Times', url: 'https://www.ft.com/global-economy?format=rss' },
  { name: 'ZeroHedge', url: 'https://feeds.feedburner.com/zerohedge/feed' },
  { name: 'The Diplomat', url: 'https://thediplomat.com/feed/' },
  { name: 'CNN World', url: 'http://rss.cnn.com/rss/edition_world.rss' },
  { name: 'Decrypt', url: 'https://decrypt.co/feed' },
  { name: 'The Guardian', url: 'https://www.theguardian.com/world/rss' },
  { name: 'Reuters', url: 'https://news.google.com/rss/search?q=when:24h+allinurl:reuters.com&hl=en' },
  { name: 'AP News', url: 'https://news.google.com/rss/search?q=when:24h+allinurl:apnews.com&hl=en' },
  { name: 'Al Jazeera', url: 'https://www.aljazeera.com/xml/rss/all.xml' },
  { name: 'BBC World', url: 'http://feeds.bbci.co.uk/news/world/rss.xml' },
  { name: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { name: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
  { name: 'The Block', url: 'https://www.theblock.co/rss.xml' },
  { name: 'Bitcoin Magazine', url: 'https://bitcoinmagazine.com/feed' },
  { name: 'DL News', url: 'https://www.dlnews.com/arc/outboundfeeds/rss/' },
  { name: 'Blockworks', url: 'https://blockworks.co/feed' },
  { name: 'InfoMoney', url: 'https://www.infomoney.com.br/feed/' },
  { name: 'Portal do Bitcoin', url: 'https://portaldobitcoin.uol.com.br/feed/' },
  { name: 'Radar Brasil (Lula 4 / Trabuco / Tarifas / IA)', url: 'https://news.google.com/rss/search?q=when:24h+(Trabuco+OR+"Lula"+OR+Selic+OR+Copom+OR+tarifas+EUA+Brasil+OR+"PL+2338"+OR+ANPD+OR+"Mercado+Bitcoin")&hl=pt-BR&gl=BR&ceid=BR:pt-419' },
  { name: 'Radar Geopolitics & Tariffs', url: 'https://news.google.com/rss/search?q=when:24h+("US+tariffs"+OR+"Treasury"+OR+"Federal+Reserve"+OR+"Iran+Israel"+OR+"Red+Sea"+OR+"Houthi"+OR+"Taiwan+Strait"+OR+"Black+Sea")&hl=en-US&gl=US&ceid=US:en' },
  { name: 'Radar Crypto & Regulation', url: 'https://news.google.com/rss/search?q=when:24h+("Bitcoin+ETF"+OR+"stablecoin"+OR+"GENIUS+Act"+OR+"CFTC+crypto"+OR+"Strategic+Bitcoin+Reserve"+OR+"OCC+stablecoin")&hl=en-US&gl=US&ceid=US:en' },
  { name: 'Radar AI Regulation & Capex', url: 'https://news.google.com/rss/search?q=when:24h+("AI+regulation"+OR+"regula%C3%A7%C3%A3o+de+IA"+OR+"PL+2.338"+OR+"AI+infrastructure"+OR+"Nvidia+tariffs")&hl=en-US&gl=US&ceid=US:en' },
  { name: 'Radar Corrupção & PF Brasil', url: 'https://news.google.com/rss/search?q=when:24h+(corrup%C3%A7%C3%A3o+OR+"Pol%C3%ADcia+Federal"+OR+"lavagem+de+dinheiro"+OR+fraude+OR+TCU+OR+PGR+OR+emendas+OR+desvio)&hl=pt-BR&gl=BR&ceid=BR:pt-419' },
  { name: 'Radar Global Corruption & Financial Crime', url: 'https://news.google.com/rss/search?q=when:24h+(corruption+OR+bribery+OR+"money+laundering"+OR+embezzlement+OR+"DOJ+fraud"+OR+"crypto+fraud")&hl=en-US&gl=US&ceid=US:en' },
  // ── 8 Primary AI / Tech Research & White Paper Sources (BBN Research 80/20) ──
  { name: 'HuggingFace Daily Papers', url: 'https://huggingface.co/api/daily_papers?limit=20', format: 'hf_papers', isPrimaryResearch: true },
  { name: 'OpenAI Research', url: 'https://openai.com/news/rss.xml', isPrimaryResearch: true },
  { name: 'Google DeepMind', url: 'https://deepmind.google/blog/rss.xml', isPrimaryResearch: true },
  { name: 'Anthropic Research', url: 'https://news.google.com/rss/search?q=site:anthropic.com/research+OR+site:anthropic.com/news+when:7d&hl=en-US&gl=US&ceid=US:en', isPrimaryResearch: true },
  { name: 'NVIDIA Newsroom', url: 'https://nvidianews.nvidia.com/releases.xml', isPrimaryResearch: true },
  { name: 'Microsoft Research', url: 'https://www.microsoft.com/en-us/research/feed/', isPrimaryResearch: true },
  { name: 'Google Research', url: 'https://research.google/blog/rss/', isPrimaryResearch: true },
  { name: 'arXiv Hardware & Systems (cs.AR)', url: 'https://rss.arxiv.org/rss/cs.AR', isPrimaryResearch: true },
];

const PRIMARY_RESEARCH_KEYWORDS = [
  'inference', 'quantization', 'chip', 'chips', 'cpu', 'gpu', 'tpu', 'npu', 'accelerator', 'semiconductor', 'silicon',
  'data center', 'datacenter', 'memory', 'bandwidth', 'latency', 'throughput', 'energy', 'power', 'cooling',
  'transformer', 'llm', 'reasoning', 'agent', 'agents', 'quantum', 'cryptograph', 'post-quantum', 'cybersecurity',
  'open-source', 'open source', 'cost', 'efficiency', 'training', 'scaling', 'architecture', 'compiler', 'kernel',
  'nvidia', 'intel', 'amd', 'tsmc', 'arm', 'qualcomm', 'broadcom', 'apple', 'google', 'deepmind', 'openai',
  'anthropic', 'meta', 'microsoft', 'amazon', 'aws', 'oracle', 'deepseek', 'alibaba', 'qwen',
];

const TIER1_DOMAINS = [
  'reuters.com', 'bbc.co.uk', 'bbc.com',
  'apnews.com', 'aljazeera.com', 'theguardian.com',
  'ft.com', 'zerohedge.com', 'al-monitor.com', 'cnbc.com',
  'marketwatch.com', 'theblock.co', 'dlnews.com', 'blockworks.co',
  'infomoney.com.br', 'cnnbrasil.com.br', 'oglobo.globo.com', 'estadao.com.br',
];

const PRIMARY_KEYWORDS = [
  // Geopolitics & Trade Wars (Late 2026)
  'world', 'geopolitics', 'global', 'conflict', 'war', 'guerra', 'conflito', 'mundo',
  'tariff', 'tariffs', 'tarifa', 'tarifas', 'trade war', 'guerra comercial', 'reciprocidade',
  'iran', 'irã', 'israel', 'ukraine', 'ucrânia', 'russia', 'putin', 'trump',
  'red sea', 'mar vermelho', 'houthi', 'houthis', 'hormuz', 'black sea', 'mar negro',
  'taiwan', 'sudan', 'sudão', 'sahel', 'nato', 'otan', 'china', 'india', 'índia', 'us', 'eua',
  // Brazil (Lula 4 & Trabuco)
  'brasil', 'brazil', 'brasília', 'lula', 'trabuco', 'fazenda', 'stf', 'banco central', 'copom', 'ibovespa', 'planalto',
  // Global Finance & Treasury
  'treasury', 'tesouro americano', 'bessent', 'federal reserve', 'fed', 'oil', 'petróleo', 'brent',
  // Crypto & Stablecoins
  'bitcoin', 'btc', 'crypto', 'cripto', 'criptomoeda', 'criptomoedas', 'blockchain', 'stablecoin', 'stablecoins',
  // AI Regulation & Infrastructure
  'artificial intelligence', 'inteligência artificial', 'pl 2338', 'pl 2.338', 'anpd', 'openai', 'nvidia',
  // Corruption & Financial Crime (Brazil & Global)
  'corrupção', 'corruption', 'lavagem de dinheiro', 'money laundering', 'fraude', 'fraud',
  'polícia federal', 'tcu', 'cgu', 'pgr', 'propina', 'bribery', 'embezzlement', 'doj',
];

const SECONDARY_KEYWORDS = [
  'military', 'strike', 'missile', 'patriot', 'drone', 'drones', 'treaty', 'sanction', 'sanções', 'election', 'ataque', 'sanção',
  'eleição', 'etf', 'outflow', 'inflow', 'liquidation', 'halving', 'regulation', 'regulação', 'mining',
  'sec', 'cftc', 'occ', 'genius act', 'strategic bitcoin reserve', 'reserva estratégica', 'binance', 'mercado bitcoin',
  'hack', 'cyberattack', 'ataque cibernético', 'usdt', 'usdc', 'glassnode', '21shares', 'sosovalue',
  'selic', 'fiscal', 'superávit', 'câmbio', 'dólar', 'dollar', 'dxy', 'yield', 'bond',
  'inflation', 'inflação', 'pib', 'gdp', 'trade', 'embargo', 'supply chain', 'tensão', 'diplomacia',
  'acordo', 'juros', 'taxa', 'rate hike', 'mercado', 'semiconductor', 'direitos autorais', 'governança de ia', 'mec',
  'desvio', 'emendas', 'suborno', 'indictment', 'indiciamento', 'operação', 'escândalo', 'scandal', 'aml', 'esquema', 'propina', 'licitacao', 'licitação',
];

const VIP_KEYWORDS = [
  'bitcoin', 'btc', 'crypto', 'cripto', 'criptomoeda', 'criptomoedas',
  'stablecoin', 'stablecoins', 'trabuco', 'genius act', 'strategic bitcoin reserve', 'pl 2338', 'pl 2.338',
  'corrupção', 'corruption', 'lavagem de dinheiro', 'money laundering',
];
const HIGH_IMPACT_KEYWORDS = [
  'war', 'guerra', 'ataque', 'strike', 'missile', 'drone', 'sanction', 'sanção',
  'tariff', 'tariffs', 'tarifa', 'tarifas', 'crash', 'collapse', 'colapso', 'hack', 'rate hike', 'outflow',
  'corrupção', 'corruption', 'fraude', 'fraud', 'propina', 'bribery', 'indictment', 'desvio',
];

const DEDUPE_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'after', 'amid',
  'says', 'said', 'will', 'new', 'more', 'than', 'about', 'under', 'between', 'against',
  'news', 'report', 'reports', 'global', 'world', 'market', 'markets', 'crypto', 'raises',
  'para', 'com', 'por', 'que', 'dos', 'das', 'nos', 'nas', 'uma', 'como', 'sobre', 'apos',
  'entre', 'contra', 'novo', 'nova', 'global', 'mundo', 'mercado', 'mercados', 'cripto',
]);

function extractSignificantTokens(text) {
  return new Set(
    String(text || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !DEDUPE_STOP_WORDS.has(w))
  );
}

// Layer 1 local similarity metric (0..100) using weighted token overlap + Jaccard
function calcLocalSimilarity(textA, textB) {
  const setA = extractSignificantTokens(textA);
  const setB = extractSignificantTokens(textB);
  if (setA.size === 0 || setB.size === 0) return 0;

  let shared = 0;
  for (const token of setA) {
    if (setB.has(token)) shared++;
  }
  if (shared < 2) return 0;

  const overlap = shared / Math.min(setA.size, setB.size);
  const jaccard = shared / (setA.size + setB.size - shared);
  return Math.round((overlap * 0.65 + jaccard * 0.35) * 100);
}

function findMostSimilarLocal(candidateTitle, recentHeadlines) {
  let bestScore = 0;
  let bestMatch = '';
  for (const existing of recentHeadlines) {
    const score = calcLocalSimilarity(candidateTitle, existing);
    if (score > bestScore) {
      bestScore = score;
      bestMatch = existing;
    }
  }
  return { score: bestScore, match: bestMatch };
}

// ── Helpers ─────────────────────────────────────────────────
function decodeEntities(str) {
  if (!str) return '';
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripHTML(html) {
  if (!html) return '';
  return decodeEntities(html).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractTag(xml, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = xml.match(re);
  return m ? m[1].trim() : '';
}

function extractAtomLink(xml) {
  const m = xml.match(/<link[^>]+href=["']([^"']+)["'][^>]*>/i);
  return m ? decodeEntities(m[1]).trim() : '';
}

function parseRssOrAtom(xml, feedName) {
  const items = [];
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) || xml.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];

  for (const block of itemMatches) {
    const title = stripHTML(extractTag(block, 'title'));
    const link = decodeEntities(extractTag(block, 'link')) || extractAtomLink(block);
    if (!title || !link || !/^https?:\/\//i.test(link)) continue;

    const rawContent =
      extractTag(block, 'content:encoded') ||
      extractTag(block, 'content') ||
      extractTag(block, 'description') ||
      extractTag(block, 'summary') ||
      '';
    const contentSnippet = stripHTML(rawContent).slice(0, 1800);
    const pubDateRaw =
      extractTag(block, 'pubDate') ||
      extractTag(block, 'published') ||
      extractTag(block, 'updated') ||
      extractTag(block, 'dc:date') ||
      '';
    const parsedDate = pubDateRaw ? new Date(pubDateRaw) : new Date();
    const pubDate = isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
    const source = stripHTML(extractTag(block, 'dc:creator') || extractTag(block, 'author') || feedName) || feedName;

    let domain = '';
    try {
      domain = new URL(link).hostname.replace(/^www\./, '').toLowerCase();
    } catch {
      domain = '';
    }

    items.push({
      title,
      link: link.split('#')[0].trim(),
      cleanLink: link.split('?')[0].split('#')[0].trim(),
      contentSnippet,
      pubDate,
      source,
      domain,
      isTier1: TIER1_DOMAINS.some((d) => domain.endsWith(d)),
    });
  }
  return items;
}

function parseHfDailyPapers(jsonText, feedName) {
  let arr;
  try {
    arr = JSON.parse(jsonText);
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];

  const items = [];
  for (const entry of arr) {
    const p = entry?.paper || entry;
    const paperId = String(p?.id || '').trim();
    const title = String(p?.title || entry?.title || '').replace(/\s+/g, ' ').trim();
    const summary = String(p?.summary || entry?.summary || '').replace(/\s+/g, ' ').trim();
    if (!paperId || !title) continue;

    const authors = Array.isArray(p?.authors)
      ? p.authors.map((a) => a?.name).filter(Boolean).slice(0, 6).join(', ')
      : '';
    const org = String(entry?.organization?.fullname || entry?.organization?.name || p?.organization?.name || '').trim();
    const upvotes = Number(p?.upvotes ?? entry?.upvotes) || 0;
    const rawDate = entry?.submittedOnDailyAt || p?.publishedAt || new Date().toISOString();
    const parsedDate = new Date(rawDate);
    const pubDate = isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
    const link = `https://arxiv.org/abs/${paperId}`;
    const snippetMeta = [
      org ? `Organization/Lab: ${org}` : '',
      authors ? `Authors: ${authors}` : '',
      upvotes > 0 ? `HuggingFace Community Upvotes: ${upvotes}` : '',
      `arXiv ID: ${paperId}`,
      summary,
    ]
      .filter(Boolean)
      .join(' | ');

    items.push({
      title,
      link,
      cleanLink: link,
      contentSnippet: snippetMeta.slice(0, 2200),
      pubDate,
      source: org ? `${feedName} (${org})` : feedName,
      domain: 'arxiv.org',
      isTier1: true,
      isPrimaryResearch: true,
      paperUpvotes: upvotes,
      paperOrg: org,
    });
  }
  return items;
}

async function fetchFeed(feed) {
  try {
    const res = await fetch(feed.url, {
      signal: AbortSignal.timeout(12000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; BBN-NewsBot/2.0; +https://bbnews.cc)' },
    });
    if (!res.ok) {
      console.warn(`[RSS] ${feed.name}: HTTP ${res.status}`);
      return { ok: false, name: feed.name, items: [] };
    }
    const raw = await res.text();
    const items = feed.format === 'hf_papers'
      ? parseHfDailyPapers(raw, feed.name)
      : parseRssOrAtom(raw, feed.name).map((it) => ({
          ...it,
          isPrimaryResearch: Boolean(feed.isPrimaryResearch),
          isTier1: it.isTier1 || Boolean(feed.isPrimaryResearch),
        }));
    return { ok: true, name: feed.name, items };
  } catch (err) {
    console.warn(`[RSS] ${feed.name}: failed (${err.message})`);
    return { ok: false, name: feed.name, items: [] };
  }
}

function calcPreScore(item, searchContext) {
  let score = 0;
  if (item.pubDate) {
    const ageInHours = (Date.now() - new Date(item.pubDate).getTime()) / (1000 * 60 * 60);
    if (ageInHours <= 1) score += 6;
    else if (ageInHours <= 3) score += 4;
    else if (ageInHours <= 6) score += 2;
    else if (ageInHours <= 12) score += 1;
    else if (item.isPrimaryResearch && ageInHours <= 36) score += 2; // arXiv/lab releases arrive in daily batches
  }
  if (HIGH_IMPACT_KEYWORDS.some((kw) => searchContext.includes(kw))) score += 2;
  if (VIP_KEYWORDS.some((kw) => searchContext.includes(kw))) score += 2;
  if (item.isPrimaryResearch) {
    const researchHits = PRIMARY_RESEARCH_KEYWORDS.filter((kw) => searchContext.includes(kw)).length;
    if (researchHits >= 3) score += 3;
    else if (researchHits >= 1) score += 2;
    if ((item.paperUpvotes || 0) >= 25) score += 2;
    if (item.paperOrg) score += 1;
  }
  if (item.isTier1) score += 1;
  return score;
}

function filterAndRank(items) {
  const seenLinks = new Set();
  const candidates = [];

  for (const item of items) {
    if (seenLinks.has(item.cleanLink)) continue;
    seenLinks.add(item.cleanLink);

    const searchContext = `${item.title} ${item.contentSnippet}`.toLowerCase();
    if (item.isPrimaryResearch) {
      // Only let fresh (<= 48h) primary research items that clearly touch chips/AI infra/economics/security/big tech through
      const ageHours = item.pubDate ? (Date.now() - new Date(item.pubDate).getTime()) / (1000 * 60 * 60) : 999;
      if (ageHours > 48) continue;
      const researchHits = PRIMARY_RESEARCH_KEYWORDS.filter((kw) => searchContext.includes(kw)).length;
      if (researchHits < 2) continue;
      const preScore = calcPreScore(item, searchContext);
      if (preScore < 5) continue;
      candidates.push({ ...item, preScore, isVip: false });
      continue;
    }

    const isVip = VIP_KEYWORDS.some((kw) => searchContext.includes(kw));
    const hasPrimary = PRIMARY_KEYWORDS.some((kw) => searchContext.includes(kw));
    const hasSec = SECONDARY_KEYWORDS.some((kw) => searchContext.includes(kw));

    if (!isVip && !(hasPrimary && hasSec)) continue;

    const preScore = calcPreScore(item, searchContext);
    if (preScore < 4) continue;

    candidates.push({ ...item, preScore, isVip });
  }

  return candidates.sort((a, b) => b.preScore - a.preScore);
}

// ── Multi-Key Rotating Groq Client (with 2-hour persistent cooldown) ──
async function callGroqJSON(prompt, systemPrompt = 'You return strictly valid raw JSON objects only.', model = GROQ_MODEL) {
  const cooldownKey = `groq:${model}`;
  if (isModelInCooldown(cooldownKey)) {
    throw new Error(`${cooldownKey} in 2h cooldown`);
  }

  const exhaustedForModel = getExhaustedSet(model);
  const availableIndices = GROQ_KEYS.map((_, i) => i).filter(
    (i) => !invalidGroqKeys.has(i) && !exhaustedForModel.has(i)
  );
  if (availableIndices.length === 0) {
    putModelInCooldown(cooldownKey, 'all Groq keys exhausted');
    throw new Error(`All Groq API keys are exhausted or invalid for ${model}`);
  }

  let lastError = null;
  const maxAttempts = availableIndices.length;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    // Pick next non-exhausted key in round-robin order
    let keyIdx = -1;
    for (let step = 0; step < GROQ_KEYS.length; step++) {
      const candidate = (groqKeyCursor + step) % GROQ_KEYS.length;
      if (!invalidGroqKeys.has(candidate) && !exhaustedForModel.has(candidate)) {
        keyIdx = candidate;
        groqKeyCursor = (candidate + 1) % GROQ_KEYS.length;
        break;
      }
    }
    if (keyIdx === -1) break;

    const apiKey = GROQ_KEYS[keyIdx];
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        signal: AbortSignal.timeout(25000),
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0.3,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: prompt },
          ],
        }),
      });

      if (res.status === 404) {
        const body = await res.text();
        putModelInCooldown(cooldownKey, 'HTTP 404 model_not_found', 24 * 60 * 60 * 1000);
        throw new Error(`Groq HTTP 404: ${body.slice(0, 140)}`);
      }

      if (res.status === 401) {
        const body = await res.text();
        invalidGroqKeys.add(keyIdx);
        console.warn(`[Groq] Key #${keyIdx + 1} invalid (HTTP 401); disabling for rest of run.`);
        lastError = new Error(`Groq HTTP 401: ${body.slice(0, 160)}`);
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const body = await res.text();
        if (/tokens per day|TPD/i.test(body)) {
          exhaustedForModel.add(keyIdx);
          console.warn(`[Groq] Key #${keyIdx + 1} hit daily TPD limit for ${model}; disabling for rest of run.`);
        } else {
          console.warn(`[Groq] Key #${keyIdx + 1} (${model}) returned HTTP ${res.status}; rotating to next key...`);
        }
        lastError = new Error(`Groq HTTP ${res.status}: ${body.slice(0, 200)}`);
        continue;
      }

      if (!res.ok) {
        const body = await res.text();
        throw new Error(`Groq HTTP ${res.status}: ${body.slice(0, 300)}`);
      }

      const data = await res.json();
      const raw = data?.choices?.[0]?.message?.content || '';
      return extractJsonObject(raw);
    } catch (err) {
      lastError = err;
      if (isModelInCooldown(cooldownKey)) break;
      console.warn(`[Groq] Attempt ${attempt + 1} (Key #${keyIdx + 1}, ${model}) error: ${err.message}`);
    }
  }

  // If every valid key hit TPD for this model, put it in 2-hour cooldown across runs
  const remaining = GROQ_KEYS.map((_, i) => i).filter((i) => !invalidGroqKeys.has(i) && !exhaustedForModel.has(i));
  if (remaining.length === 0) {
    putModelInCooldown(cooldownKey, 'all Groq keys hit TPD');
  }

  throw lastError || new Error(`All Groq API keys failed for ${model}`);
}

// ── Multi-Key OpenRouter Free Client ────────────────────────
function extractJsonObject(raw) {
  let cleaned = String(raw || '').trim();
  cleaned = cleaned.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(cleaned);
}

async function callOpenRouterJSON(prompt, systemPrompt, maxTokens = 4096, modelList = OPENROUTER_MODELS, { respectCooldown = true } = {}) {
  if (OPENROUTER_KEYS.length === 0) {
    throw new Error('No OpenRouter API keys configured');
  }

  let lastError = null;
  for (const model of modelList) {
    const cooldownKey = `or:${model}`;
    const isFreeModel = model.endsWith(':free') || model === 'openrouter/free';
    if (respectCooldown && isFreeModel && isModelInCooldown(cooldownKey)) {
      continue;
    }

    for (let kAttempt = 0; kAttempt < OPENROUTER_KEYS.length; kAttempt++) {
      const keyIdx = openRouterKeyCursor % OPENROUTER_KEYS.length;
      openRouterKeyCursor = (openRouterKeyCursor + 1) % OPENROUTER_KEYS.length;
      const apiKey = OPENROUTER_KEYS[keyIdx];

      try {
        const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          signal: AbortSignal.timeout(25000),
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': 'https://bbnews.cc',
            'X-Title': 'BBN - Bitcoin Brasil News',
          },
          body: JSON.stringify({
            model,
            temperature: 0.4,
            max_tokens: maxTokens,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: prompt },
            ],
          }),
        });

        if (res.status === 429 || res.status >= 500) {
          const body = await res.text();
          console.warn(`[OpenRouter] ${model} (Key #${keyIdx + 1}) HTTP ${res.status} (${body.slice(0, 120)}); trying next...`);
          lastError = new Error(`OpenRouter HTTP ${res.status}: ${body.slice(0, 140)}`);
          if (isFreeModel && res.status === 429) {
            putModelInCooldown(cooldownKey, 'HTTP 429 rate-limited');
            break;
          }
          if (/upstream|temporarily rate-limited/i.test(body)) break;
          continue;
        }
        if (!res.ok) {
          const body = await res.text();
          console.warn(`[OpenRouter] ${model} (Key #${keyIdx + 1}) HTTP ${res.status}: ${body.slice(0, 160)}`);
          lastError = new Error(`OpenRouter HTTP ${res.status}`);
          if (isFreeModel && res.status === 404) {
            putModelInCooldown(cooldownKey, 'HTTP 404');
          }
          break;
        }

        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content || '';
        const parsed = extractJsonObject(content);
        console.log(`✍️ [OpenRouter] Response generated with ${model} (Key #${keyIdx + 1})`);
        return { parsed, provider: `OpenRouter (${model})` };
      } catch (err) {
        lastError = err;
        console.warn(`[OpenRouter] ${model} (Key #${keyIdx + 1}) failed: ${err.message}`);
        if (isFreeModel && /timeout|aborted|Unexpected end of JSON/i.test(err.message)) {
          putModelInCooldown(cooldownKey, err.message.slice(0, 50));
        }
        break;
      }
    }
  }

  throw lastError || new Error('All OpenRouter models/keys failed or in cooldown');
}

// Track last paid OpenRouter article timestamp in Cloudflare D1 `system_tokens` (or legacy Supabase)
async function getLastPaidOpenRouterTs() {
  try {
    if (BBN_ADMIN_SECRET) {
      const res = await fetch(`${BBN_API_URL}/api/admin/tokens/openrouter_paid_limit`, {
        signal: AbortSignal.timeout(10000),
        headers: { 'Authorization': `Bearer ${BBN_ADMIN_SECRET}` },
      });
      if (!res.ok) return 0;
      const row = await res.json();
      const ts = Number(row?.access_token || 0);
      return Number.isFinite(ts) ? ts : 0;
    }
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return 0;
    const res = await fetch(`${SUPABASE_URL}/rest/v1/system_tokens?service=eq.openrouter_paid_limit&select=access_token`, {
      signal: AbortSignal.timeout(10000),
      headers: {
        'apikey': SUPABASE_SERVICE_ROLE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    if (!res.ok) return 0;
    const rows = await res.json();
    const ts = Number(rows?.[0]?.access_token || 0);
    return Number.isFinite(ts) ? ts : 0;
  } catch {
    return 0;
  }
}

async function saveLastPaidOpenRouterTs(ts) {
  try {
    if (BBN_ADMIN_SECRET) {
      await fetch(`${BBN_API_URL}/api/admin/tokens/openrouter_paid_limit`, {
        method: 'PUT',
        signal: AbortSignal.timeout(10000),
        headers: {
          'Authorization': `Bearer ${BBN_ADMIN_SECRET}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ access_token: String(ts) }),
      });
      return;
    }
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return;
    await fetch(`${SUPABASE_URL}/rest/v1/system_tokens?on_conflict=service`, {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      headers: {
        'apikey': SUPABASE_SERVICE_ROLE_KEY,
        'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify({
        service: 'openrouter_paid_limit',
        access_token: String(ts),
        updated_at: new Date().toISOString(),
      }),
    });
  } catch (err) {
    console.warn(`[OpenRouter] Could not save paid cooldown timestamp: ${err.message}`);
  }
}

// Writer:
// 1. If 3h paid slot is unlocked -> cheap high-quality paid OpenRouter (deepseek-v3.2 / gemini-2.5-flash-lite / gpt-4o-mini)
// 2. Otherwise -> free models (OpenRouter :free -> Groq), skipping any in 2h cooldown
// 3. Final safety net: if ALL free models are in 2h cooldown/exhausted -> cheap paid OpenRouter so site never stops!
async function callOpenRouterOrGroqJSON(prompt, { allowPaidOpenRouter = false } = {}) {
  const systemPrompt = 'You are a senior financial and geopolitical journalist. Return strictly one valid raw JSON object with no markdown fences or extra text.';

  if (OPENROUTER_KEYS.length > 0 && allowPaidOpenRouter) {
    try {
      return await callOpenRouterJSON(prompt, systemPrompt, 4096, OPENROUTER_PAID_MODELS, { respectCooldown: false });
    } catch (paidErr) {
      console.warn(`↩️ [Writer] Paid OpenRouter failed (${paidErr.message.slice(0, 90)}); trying free models...`);
    }
  }

  if (OPENROUTER_KEYS.length > 0) {
    try {
      return await callOpenRouterJSON(prompt, systemPrompt, 4096, OPENROUTER_MODELS);
    } catch {
      // fall through to Groq
    }
  }

  try {
    const parsed = await callGroqJSON(prompt, systemPrompt, GROQ_MODEL);
    return { parsed, provider: `Groq (${GROQ_MODEL})` };
  } catch (groqErr) {
    // All free providers exhausted -> fall back to ultra-cheap paid OpenRouter immediately
    if (OPENROUTER_KEYS.length > 0) {
      console.warn('↩️ [Writer] All free LLMs in 2h cooldown/exhausted; using cheap paid OpenRouter...');
      return await callOpenRouterJSON(prompt, systemPrompt, 4096, OPENROUTER_PAID_MODELS, { respectCooldown: false });
    }
    throw groqErr;
  }
}

// Analyzer: Groq (skips instantly if in 2h cooldown) -> OpenRouter :free (skips if in 2h cooldown) -> ultra-cheap gemini-2.5-flash-lite
async function callAnalyzerJSON(prompt) {
  const systemPrompt = 'You return strictly one valid raw JSON object only.';
  try {
    return await callGroqJSON(prompt, systemPrompt, GROQ_MODEL);
  } catch (groqErr) {
    if (OPENROUTER_KEYS.length > 0) {
      try {
        const res = await callOpenRouterJSON(prompt, systemPrompt, 2048, OPENROUTER_MODELS);
        return res.parsed;
      } catch {
        const res = await callOpenRouterJSON(
          prompt,
          systemPrompt,
          2048,
          ['google/gemini-2.5-flash-lite', 'openai/gpt-4o-mini'],
          { respectCooldown: false }
        );
        return res.parsed;
      }
    }
    throw groqErr;
  }
}

// ── Jina AI Reader (with safe URL validation + cookie/paywall guard) ──
const COOKIE_PAYWALL_RE =
  /(cookie consent|accept all cookies|manage cookies|privacy preferences|we value your privacy|enable javascript to continue|please verify you are a human|subscribe to continue reading|already a subscriber\? sign in)/i;

async function fetchFullArticleText(url, fallbackSnippet) {
  if (!/^https?:\/\//i.test(url)) return fallbackSnippet;
  try {
    const parsed = new URL(url);
    if (['localhost', '127.0.0.1', '0.0.0.0'].includes(parsed.hostname)) return fallbackSnippet;

    // Direct arXiv HTML full-paper reader (free, clean, captures Abstract + Method + Results + Limitations without PDF OCR or Jina credits!)
    const arxivMatch = url.match(/^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)/i);
    if (arxivMatch) {
      try {
        const htmlUrl = `https://arxiv.org/html/${arxivMatch[1]}`;
        const aRes = await fetch(htmlUrl, {
          signal: AbortSignal.timeout(15000),
          headers: { 'User-Agent': 'BBN-NewsBot/2.0 (+https://bbnews.cc)' },
        });
        if (aRes.ok) {
          const rawHtml = await aRes.text();
          const cleanedPaper = rawHtml
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<math[\s\S]*?<\/math>/gi, ' [formula] ')
            .replace(/<table[\s\S]*?<\/table>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
          if (cleanedPaper.length > 1000) {
            // Keep opening (Abstract/Intro/Method/Results) + tail (Limitations/Conclusion) within 15,000 chars
            const combined = cleanedPaper.length > 15000
              ? `${cleanedPaper.slice(0, 11500)}\n\n[...]\n\n${cleanedPaper.slice(-3500)}`
              : cleanedPaper;
            console.log(`📄 [arXiv HTML] Loaded full paper text (${combined.length} chars) for ${arxivMatch[1]}`);
            return combined;
          }
        }
      } catch (axErr) {
        console.warn(`[arXiv HTML] Fallback to Jina for ${arxivMatch[1]}: ${axErr.message}`);
      }
    }

    if (JINA_KEYS.length === 0) return fallbackSnippet;

    for (let attempt = 0; attempt < JINA_KEYS.length; attempt++) {
      const keyIdx = (jinaKeyCursor + attempt) % JINA_KEYS.length;
      const jinaKey = JINA_KEYS[keyIdx];
      try {
        const res = await fetch(`https://r.jina.ai/${url}`, {
          signal: AbortSignal.timeout(20000),
          headers: {
            'Authorization': `Bearer ${jinaKey}`,
            'Accept': 'application/json',
            'X-Return-Format': 'markdown',
            'X-No-Cache': 'true',
            'X-Remove-Selector': 'header, footer, nav, .comments',
          },
        });
        if (res.status === 401 || res.status === 402 || res.status === 429 || res.status >= 500) {
          console.warn(`[Jina] Key #${keyIdx + 1} HTTP ${res.status}; trying next Jina key...`);
          continue;
        }
        if (!res.ok) return fallbackSnippet;

        jinaKeyCursor = (keyIdx + 1) % JINA_KEYS.length;
        const json = await res.json();
        let text = json?.data?.content || '';
        text = text
          .replace(/\[[A-Za-z0-9\s]+?\$[\d,.]+\s+[\d,.]+?%\]/gi, '')
          .replace(/\[.*?\]\((https?:\/\/[^\s]+)\)/gi, '')
          .replace(/Share this article/gi, '')
          .replace(/Copy link/gi, '')
          .trim();

        // Reject cookie-consent / paywall walls so the LLM never writes an article about cookies!
        if (COOKIE_PAYWALL_RE.test(text.slice(0, 1200)) && text.length < 2500) {
          console.warn(`[Jina] Detected cookie/paywall wall for ${url}; using clean RSS snippet instead.`);
          return fallbackSnippet;
        }

        return text.length > 200 ? text.slice(0, 12000) : fallbackSnippet;
      } catch (err) {
        console.warn(`[Jina] Key #${keyIdx + 1} failed for ${url}: ${err.message}`);
      }
    }
    return fallbackSnippet;
  } catch (err) {
    console.warn(`[Jina] Failed for ${url}: ${err.message}`);
    return fallbackSnippet;
  }
}

// ── Supabase Helpers (Dynamic Schema Detection) ─────────────
async function supabaseRequest(path, options = {}) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...options,
    signal: AbortSignal.timeout(15000),
    headers: {
      'apikey': SUPABASE_SERVICE_ROLE_KEY,
      'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase ${options.method || 'GET'} ${path} -> HTTP ${res.status}: ${text}`);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function toTextField(val, fallback = '') {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') return val.trim() || fallback;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) {
    const items = val.map((v) => toTextField(v, '')).filter(Boolean);
    return items.length > 0 ? items.map((s) => (s.startsWith('-') ? s : `- ${s}`)).join('\n') : fallback;
  }
  if (typeof val === 'object') {
    const parts = Object.entries(val)
      .map(([k, v]) => {
        const s = toTextField(v, '');
        return s ? `${k}: ${s}` : '';
      })
      .filter(Boolean);
    return parts.join('\n') || fallback;
  }
  return fallback;
}

async function bbnAdminRequest(path, options = {}, retries = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(`${BBN_API_URL}${path}`, {
        ...options,
        signal: AbortSignal.timeout(25000),
        headers: {
          'Authorization': `Bearer ${BBN_ADMIN_SECRET}`,
          'Content-Type': 'application/json',
          ...(options.headers || {}),
        },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        const err = new Error(`BBN D1 API ${options.method || 'GET'} ${path} -> HTTP ${res.status}: ${text.slice(0, 260)}`);
        if ([500, 502, 503, 504].includes(res.status) && attempt < retries) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        throw err;
      }
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    } catch (err) {
      lastErr = err;
      const isTransient = /HTTP (500|502|503|504)|timeout|ECONNRESET|fetch failed/i.test(String(err?.message || ''));
      if (isTransient && attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

async function getSupabaseTableColumns(table) {
  if (BBN_ADMIN_SECRET) {
    // Fixed schema in Cloudflare D1 (`d1-schema.sql`)
    return new Set([
      'headline', 'hook', 'summary', 'article_lead', 'data_figures', 'scenario',
      'quote_text', 'insight', 'market_reaction', 'content', 'tag', 'link',
      'USE_LINK', 'img_post', 'slug', 'time',
    ]);
  }
  try {
    const rows = await supabaseRequest(`${table}?order=created_at.desc&limit=1&select=*`);
    const sample = Array.isArray(rows) ? rows[0] : null;
    return new Set(sample ? Object.keys(sample).filter((c) => c !== 'id' && c !== 'created_at') : []);
  } catch (err) {
    console.warn(`[Supabase] Could not detect schema for ${table}: ${err.message}`);
    return new Set();
  }
}

async function getRecentSupabaseRecords(table, limit = 250, select = 'headline,link,created_at') {
  if (BBN_ADMIN_SECRET) {
    try {
      const lang = table === 'artigos' ? 'pt' : 'en';
      const fields = select.includes('summary') ? 'full' : 'dedupe';
      const rows = await bbnAdminRequest(`/api/admin/recent?lang=${lang}&limit=${limit}&fields=${fields}`);
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      console.warn(`[D1] Could not read ${table}: ${err.message}`);
      return [];
    }
  }
  try {
    const rows = await supabaseRequest(`${table}?order=created_at.desc&limit=${limit}&select=${encodeURIComponent(select)}`);
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.warn(`[Supabase] Could not read ${table}: ${err.message}`);
    return [];
  }
}

function buildSchemaMatchedPayload(allowedCols, data) {
  if (!allowedCols || allowedCols.size === 0) return data;
  const payload = {};
  for (const [k, v] of Object.entries(data)) {
    if (allowedCols.has(k) && v !== undefined) {
      payload[k] = v;
    }
  }
  return payload;
}

// ── Prompts ─────────────────────────────────────────────────
function buildAnalyzerPrompt(item, recentHeadlines = []) {
  const urgencyContext =
    item.preScore >= 9
      ? 'EXTREME URGENCY — Black Swan event. This could reshape global markets immediately.'
      : item.preScore === 8
        ? 'HIGH URGENCY — Major market mover. Significant geopolitical or crypto impact expected.'
        : 'RELEVANT — Notable development worth monitoring, but not an immediate market shock.';

  const contentWarning =
    item.contentSnippet.length < 200
      ? `WARNING: The content snippet is very short (${item.contentSnippet.length} chars). Write only what is explicitly stated. If insufficient, set score <= 3.`
      : 'Content is sufficient.';

  const recentList = recentHeadlines.length > 0
    ? recentHeadlines.slice(0, 30).map((h, i) => `${i + 1}. ${h}`).join('\n')
    : '(none)';

  return `You are a Senior Breaking News Editor specializing in Global Geopolitics, Macro Finance, Brazil Economy, AI Regulation, and Bitcoin Markets.

CURRENT LATE-2026 PRIORITY RADAR (treat concrete breaking developments in these areas as high-signal market movers):
- Geopolitics & Trade Wars: U.S. tariff offensive (China, Japan, EU, and Brazil targets like aircraft/sugar + Planalto reciprocity); Russia-Ukraine drone strikes & Black Sea/Mediterranean maritime risks; Israel-Iran escalation & Patriot missile supply pressure; Red Sea/Houthi attacks, Taiwan Strait, Sudan, Sahel, oil/maritime supply chains.
- Brazil (Lula 4): Finance Minister Luiz Carlos Trabuco ("efeito Trabuco"), fiscal anchor / primary surplus / Congress votes, Selic & Copom decisions, BRL/USD exchange rate, internal PT political friction.
- Global Finance: Federal Reserve rate path (December hike expectations), U.S. Treasury Secretary & bond yields, ~11.8-11.9% average U.S. tariff inflation risks, oil-shock monetary tightening (e.g., India RBI rate moves), emerging-market capital outflows.
- Crypto: Bitcoin spot ETF flows, stablecoin supply/exchange liquidity, U.S. Strategic Bitcoin Reserve House bill, CFTC leveraged retail rules, OCC GENIUS Act stablecoin rules (Jan 2027), exchange cyberattacks & Brazil Central Bank crypto rules (e.g., Mercado Bitcoin).
- AI Regulation & Capex: Brazil PL 2.338/2023 (Chamber vote, copyright/voice/image), ANPD coordination, MEC AI guidelines, federal AI governance, global AI capex vs. ROI scrutiny.
- Primary AI / Tech Research & White Papers (BBN Research): High-impact primary papers or lab releases (OpenAI, Google DeepMind, Anthropic, NVIDIA, Microsoft Research, Google Research, HuggingFace Daily Papers, arXiv cs.AR) that meaningfully cut AI inference/training costs, shift CPU/GPU/chip economics, advance quantum/post-quantum cryptography, or disrupt Big Tech cloud/semiconductor value chains. STRICT FILTER FOR PAPERS: score 8+ ONLY for genuine industry/commercial breakthroughs with clear value-chain implications — score <= 5 for narrow academic benchmarks, incremental tweaks, or papers that merely mention a Big Tech company's hardware as a routine test tool (incidental mention is NOT news).
- Corruption & Financial Crime (Brazil & Global): Major anti-corruption operations (Polícia Federal, TCU, CGU, PGR, STF), public-funds embezzlement/budget amendments (emendas), large-scale banking/pension/crypto fraud, money laundering (AML), DOJ/SEC bribery & sanctions-evasion indictments (score 8+ only for major systemic/high-value/high-office cases, not minor local police blotters).

ALREADY PUBLISHED HEADLINES (last 48h — DO NOT duplicate any of these events):
${recentList}

NEW CANDIDATE ARTICLE:
- Title: ${item.title}
- Source: ${item.source} (${item.domain})
- Published: ${item.pubDate}
- Pre-Score: ${item.preScore}/10
- Urgency context: ${urgencyContext}
- Content warning: ${contentWarning}
- Content: ${item.contentSnippet}
- Original URL: ${item.link}

Return ONLY a valid JSON object with these exact keys:
{
  "headline": "High-impact headline in English, max 15 words",
  "hook": "One sharp opening sentence in English, max 25 words",
  "score": 8,
  "similarity_score": 0,
  "similar_to": "",
  "is_duplicate": false,
  "should_alert": true,
  "tags": "#Bitcoin #Geopolitics"
}

DUPLICATE & SIMILARITY GUIDE (0 to 100):
- 80-100: Same exact event/verdict/attack/announcement covered by another outlet or angle (set is_duplicate=true, should_alert=false)
- 60-79: Essentially the same news story with minor extra detail (set is_duplicate=true, should_alert=false)
- 25-59: Same broad theme (e.g. both about Bitcoin or US politics) but clearly a DIFFERENT event (is_duplicate=false)
- 0-24: Completely unrelated to all already published headlines (is_duplicate=false)
- Put the closest existing headline in "similar_to" when similarity_score >= 40, otherwise "".

SCORING GUIDE (be strict, do not inflate):
- 9-10: True Black Swan — active major war escalation, central bank collapse, exchange hack > $1B
- 7-8: Market mover — ETF approval/rejection, Fed rate decision, major sanctions, country-wide crypto regulation
- 5-6: Geopolitically relevant — elections, regional conflicts, regulatory proposals
- 1-4: Domestic politics, opinion pieces, minor updates, or insufficient snippet

RULES:
- score MUST be a whole integer 1-10
- similarity_score MUST be a whole integer 0-100
- should_alert MUST be boolean true ONLY if score >= ${MIN_ALERT_SCORE} AND is_duplicate is false AND similarity_score < ${MAX_AI_SIMILARITY}`;
}

function buildEditorialPrompt(item, fullText, lang) {
  const isPt = lang === 'pt';
  const langName = isPt ? 'PORTUGUESE (PT-BR, natural Brazilian financial journalism)' : 'ENGLISH-US (natural financial wire journalism)';
  const todayIso = new Date().toISOString().split('T')[0];

  const primaryResearchRules = item.isPrimaryResearch
    ? `
PRIMARY RESEARCH / WHITE PAPER EDITORIAL MODE (BBN RESEARCH — MANDATORY):
A. HIGH-CTR FACTUAL HOOK (ZERO FABRICATED QUOTES, ZERO INVESTMENT ADVICE): Write a sharp, magnetic, Bloomberg/WSJ-grade headline and hook that makes tech and market readers want to click ("why this technical breakthrough matters for chip/cloud/AI economics"), while staying 100% faithful to what the paper/announcement actually proves. NEVER invent quotes or exaggerate claims.
B. EVIDENCE-BASED VALUE-CHAIN ANALYSIS (NO HARDCODED COMPANY SHORTCUTS): In "scenario" and "insight", examine who in the technology value chain (chipmakers, cloud hyperscalers, AI labs, hardware suppliers, or incumbents) could gain or face pressure IF the method scales — strictly backed by concrete evidence from the paper (authors, affiliations, hardware/architecture tested, real product overlap). A company merely used as a test benchmark tool is NOT a beneficiary.
C. PROVEN VS. CLAIMED & LIMITATIONS: Explicitly distinguish demonstrated benchmark/experimental results from author projections, state the maturity stage (lab prototype vs. production), and include concrete limitations or adoption hurdles.
D. CONFLICT OF INTEREST DISCLOSURE: If the primary source is published by a commercial company itself (e.g., NVIDIA, OpenAI, Google DeepMind, Anthropic, Microsoft), explicitly disclose that the findings come from the company's own research/announcement and await independent verification.
E. ZERO FINANCIAL ADVICE (HARD RED LINE): NEVER use phrases like "buy", "sell", "strong buy", "price target", "guaranteed return", "will surge", "get in early", "compre", "venda", "vai disparar", or "oportunidade imperdível". End the final paragraph of "insight" with this exact italic disclaimer: ${isPt ? '*(Nota editorial: Conteúdo jornalístico e analítico com fins informativos — não constitui recomendação de investimento.)*' : '*(Editorial note: Informational journalism and market-structure analysis only — not investment advice.)*'}
`
    : '';

  return `You are the Senior Editor-in-Chief of BBN (Bitcoin Brasil News).
Write a comprehensive, in-depth, **100% original analytical news brief** based strictly on the verified facts and numbers in the RAW NEWS DATA below.
TODAY'S DATE: ${todayIso}.

CRITICAL EDITORIAL, FACT-CHECKING & ANTI-PLAGIARISM RULES (VIOLATION = FAILURE):
1. ZERO TRANSLATION / ZERO MIRRORING: NEVER translate or paraphrase the source paragraph-by-paragraph or follow the source's paragraph order. Re-architect the entire story from scratch around BBN's own thesis-first structure: open with the sharpest analytical finding or highest-signal data point (e.g., stablecoin contraction, ETF flow reversal, liquidity mechanics, or market-cap vs. real-outflow distinction), NOT the source's opening sentence.
2. HEADLINE MUST NEVER CONTRADICT THE SOURCE: Your headline MUST accurately reflect the source's actual evidence and caveats. If the source states data does NOT confirm a narrative (e.g., no proof of direct rotation into AI), the headline must reflect that nuance (e.g., "Broad Risk-Off, Not Simple Rotation to AI") — NEVER assert as fact what the source denies.
3. ZERO EXTRAPOLATION / ZERO HALLUCINATION: Do NOT invent facts, statistics, directional policy claims, or quotes. Example: if the source says "interest rate outlook", NEVER rewrite it as "rate cut expectations". Stick strictly to what the source proves.
4. ACCURATE DATES & VERB TENSE: Compare every date in the source against TODAY'S DATE (${todayIso}). If a price, flow, or event happened days ago (e.g., Nov 21), explicitly cite that date and use past tense — NEVER use misleading present-tense verbs like "plummets" for a week-old price.
5. CREDIT PRIMARY DATA SOURCES & CAPTURE ALL HIGH-VALUE METRICS: Explicitly attribute primary data providers named in the source (e.g., Glassnode, SoSoValue, LSEG Lipper, 21Shares, UBS, Reuters, Fed, Treasury) across "data_figures" and prose. Never omit major on-chain, ETF, stablecoin, or leverage metrics from the second half of the source.
6. QUOTES MUST BE NAMED INTERVIEWEES ONLY: In "quote_text", ONLY quote a short direct statement from a **named interviewee, executive, analyst, or official** present in the source, ALWAYS including their **full name and role/organization** (e.g., '"..." — Ricardo Dantas, CEO of Foxbit'). NEVER copy the reporter's own narration as a quote and NEVER leave a quote anonymous. If no named interviewee quote exists, return '${isPt ? 'Não se aplica.' : 'Not applicable.'}'.
7. NO RAW URLs OR "Source:" LINES: Do not include raw URLs or "Source:"/"Fonte:" boilerplate. Use **bold** markdown inside paragraphs (never inside headline) to highlight key numbers, primary data providers, and macro/crypto terms.
8. CLOSE WITH "WHAT TO WATCH" & NEVER FORCE BITCOIN: In "insight", write sharp, original editorial analysis strictly about the ACTUAL topic of the story (helping the reader grasp why it matters, second-order consequences, strategic winners/losers, and real-world risks). ONLY discuss Bitcoin, crypto, or stablecoins when the story is genuinely about crypto, monetary liquidity, sanctions/capital controls, or broad financial risk assets — NEVER write forced robotic bridges like "Although this news does not directly mention Bitcoin..." / "Embora a notícia em si não mencione diretamente o Bitcoin...". Close the final paragraph with concrete **${isPt ? 'O que observar' : 'What to watch'}** catalysts directly relevant to the story.${primaryResearchRules}

LANGUAGE: ALL fields (except "image_headline", "wikimedia_query", "wikimedia_fallback_query", "subject_type", "pexels_query") MUST be written strictly in ${langName}.

Return ONLY a flat JSON object with these exact keys:
{
  "headline": "Accurate, high-impact title matching the source's actual conclusion (no markdown asterisks, never contradicts the body)",
  "image_headline": "STRICTLY 4 to 7 English words, ultra-direct high-contrast cover headline showing the concrete shock/number/consequence (NEVER truncated, NO trailing ellipsis, NO period, NO vague phrasing, NEVER contradicts source). MANDATORY: include the key number, percentage, price, or count from the story whenever one exists! Examples: Token/Market='WLFI CRASHES 50% TO $0.016' or 'BITCOIN NEAR $55K ON ETF OUTFLOWS'; Defense/Geopolitics='6 DRONES HIT US BASE IN IRAN ESCALATION'; Macro='STABLECOINS DROP $14.2B IN RISK-OFF'; Regulation='UK RULES BLOCK RETAIL DEFI ACCESS'",
  "hook": "One sharp, authoritative lead sentence opening with the core analytical finding/thesis",
  "summary": "2 to 3 sentence executive summary capturing the core thesis, key primary metrics, and nuance",
  "article_lead": "2 to 3 original introductory paragraphs opening with the core finding/thesis (NOT mirroring the source's first paragraphs), naming the primary data providers and exact dates (separate paragraphs with \\n\\n; do not repeat the headline)",
  "data_figures": "ONLY substantive quantitative facts explicitly stated in the source: dollar/currency figures, percentages, asset prices, ETF/stablecoin flows, macro/rate metrics, defense/budget/scale counts, and their primary data sources (e.g., Glassnode, SoSoValue, LSEG Lipper, 21Shares). STRICTLY FORBIDDEN: article publication timestamps ('Published: 8:00...'), photo dates ('Photo date:...'), social-post timestamps, or trivial filler dates. If the source contains NO substantive quantitative metrics, return strictly '${isPt ? 'Não se aplica.' : 'Not applicable.'}'.",
  "scenario": "2 to 3 thorough original paragraphs explaining the macro, liquidity, geopolitical, or regulatory context using your own structure and synthesis (separate paragraphs with \\n\\n)",
  "quote_text": "Short direct quote from a NAMED interviewee/analyst/official in the source, ALWAYS formatted with full name + role/org (e.g. '\"...\" — Name, Title at Org'). NEVER use reporter narration or anonymous quotes. Return '${isPt ? 'Não se aplica.' : 'Not applicable.'}' if none.",
  "insight": "2 to 3 deep original editorial paragraphs helping the reader understand the real implications, strategic stakes, and second-order effects of THIS specific story in BBN's own voice (ONLY mention Bitcoin/crypto if genuinely connected to the topic — NEVER force a Bitcoin angle on unrelated biotech/politics/defense stories). Close the final paragraph with concrete **${isPt ? 'O que observar' : 'What to watch'}** catalysts (separate paragraphs with \\n\\n)",
  "market_reaction": "Accurate description of price, ETF, stablecoin, bond, oil, or FX reaction with exact dates and primary sources mentioned in the source (or '${isPt ? 'Não se aplica.' : 'Not applicable.'}' if none)",
  "tag": "#Hashtag1 #Hashtag2 #Hashtag3 #Hashtag4",
  "subject_type": "One exact value: 'person' (politician, president, minister, central banker, billionaire, CEO, public figure), 'military' (weapon system, missile, drone, fighter jet, warship, tank, airstrike, defense), 'place_institution' (central bank, parliament, court, port, oil platform, named city/landmark/company HQ), or 'market_generic' (abstract market/crypto/inflation trend with no single named person or weapon)",
  "wikimedia_query": "2 to 5 English words naming the EXACT REAL primary subject of the story for Wikipedia/Wikimedia documentary photography. STRICT PRIORITY RULES: (1) MILITARY WEAPONS/DEFENSE: if the story mentions a specific weapon, missile, jet, drone, tank, warship, or air-defense system, name the EXACT model (e.g. 'S-400 missile system', 'F-35 Lightning II', 'MIM-104 Patriot', 'MQ-9 Reaper', 'Shahed 136', 'M142 HIMARS', 'Iron Dome', 'B-2 Spirit', 'Tomahawk missile', 'USS Gerald R. Ford'). (2) POLITICIANS & PUBLIC FIGURES: if the story centers on a politician, president, minister, central banker, executive, or public figure (statements, diplomacy, elections, appointments, deaths, arrests, indictments, sanctions), ALWAYS query their EXACT full real name (e.g. 'Luiz Inacio Lula da Silva', 'Luiz Carlos Trabuco', 'Donald Trump', 'Recep Tayyip Erdogan', 'Ilham Aliyev', 'Jerome Powell', 'Warren Buffett', 'Vladimir Putin', 'Benjamin Netanyahu', 'Volodymyr Zelenskyy'). (3) INSTITUTIONS & LANDMARKS: otherwise name the exact real institution, landmark, facility, or strait (e.g. 'Palacio do Planalto', 'Banco Central do Brasil', 'Federal Reserve Washington', 'Pentagon Washington', 'Strait of Hormuz', 'New York Stock Exchange'). (4) ABSTRACT CRYPTO TOKENS / SOFTWARE / GENERIC MARKET TRENDS (subject_type='market_generic', e.g. Zcash, Solana, DeFi, ETF flows, protocol upgrades with NO named person, weapon, or landmark): return an EMPTY STRING \"\" so the pipeline uses moderated financial photography instead of random Wikimedia uploads. NEVER use vague words like 'base', 'war', 'politics', 'construction', or 'people'",
  "wikimedia_fallback_query": "2 to 5 English words naming a SECOND distinct real documentary subject from the SAME story in case the primary photo is unavailable or already used (e.g. if primary is 'S-400 missile system', use 'F-35 Lightning II' or 'Recep Tayyip Erdogan'; if primary is 'Luiz Carlos Trabuco', use 'Ministerio da Fazenda Brasilia'). Return \"\" when subject_type is 'market_generic'",
  "pexels_query": "2 to 4 English words for a dramatic, high-contrast editorial scene matching the exact subject and tone of the story ONLY as last-resort fallback (e.g. 'crypto trading chart red dark', 'oil tanker ocean', 'stock exchange floor') — NEVER casual, family, or generic office scenes"
}

RAW NEWS DATA:
Title: ${item.title}
Published: ${item.pubDate || 'unknown'}
Content: ${fullText}`;
}

function assembleFallbackMarkdown(ed, _item, lang) {
  const isPt = lang === 'pt';
  const lead = toTextField(ed.article_lead, '');
  const scenario = toTextField(ed.scenario, '');
  const insight = toTextField(ed.insight, '');
  const parts = [lead];
  if (scenario) parts.push(`## ${isPt ? 'O Cenário' : 'The Scenario'}\n\n${scenario}`);
  if (insight) parts.push(`## ${isPt ? 'Análise BBN' : 'BBN Insight'}\n\n${insight}`);
  return parts.filter(Boolean).join('\n\n');
}

function writeGitHubStepSummary(stats) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const statusBanner = stats.fatalFailure
    ? '### ❌ System Error — Action Required'
    : stats.published.length > 0
      ? `### ✅ Healthy — Published ${stats.published.length} breaking news article(s)`
      : `### ✅ Healthy — No new breaking news (score >= ${MIN_ALERT_SCORE}) this cycle`;

  const lines = [
    '## BBN Breaking News Pipeline Summary',
    '',
    statusBanner,
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| RSS Feeds OK | ${stats.feedsOk} / ${RSS_FEEDS.length} |`,
    `| Raw RSS Items | ${stats.rawItems} |`,
    `| Relevant Candidates | ${stats.rankedCandidates} |`,
    `| Blocked by Local Dedupe (L1) | ${stats.blockedL1} |`,
    `| Analyzed by Groq | ${stats.analyzerSuccess} ok / ${stats.analyzerErrors.length} failed |`,
    `| Blocked by AI Dedupe (L2, sim >= ${MAX_AI_SIMILARITY}) | ${stats.blockedL2} |`,
    `| Skipped (score < ${MIN_ALERT_SCORE}) | ${stats.skippedLowScore} |`,
    `| Published Articles | **${stats.published.length}** |`,
    `| Publish Errors | ${stats.publishErrors.length} |`,
    '',
  ];

  if (stats.published.length > 0) {
    lines.push('### Published Articles', '');
    for (const p of stats.published) {
      const socialStr = p.postedChannels?.length ? `📱 ${p.postedChannels.join(', ')}` : '—';
      lines.push(`- **${p.enHeadline}** (PT: *${p.ptHeadline}*) — Writer: \`${p.provider}\` · Image: ${p.hasImage ? '🖼️ Yes' : '—'} · Reel: ${p.hasReel ? '🎬 Yes' : '—'} · PostPulse: ${socialStr}`);
    }
    lines.push('');
  }

  const allErrors = [...stats.analyzerErrors, ...stats.publishErrors];
  if (allErrors.length > 0) {
    lines.push('### Errors Detected', '');
    for (const err of allErrors.slice(0, 10)) {
      lines.push(`- \`${String(err).replace(/`/g, "'")}\``);
    }
    lines.push('');
  }

  try {
    fs.appendFileSync(summaryPath, lines.join('\n') + '\n', 'utf8');
  } catch (err) {
    console.warn(`[Summary] Could not write GITHUB_STEP_SUMMARY: ${err.message}`);
  }
}

async function runRepostBySlug(rawSlug, rawPhotoQuery) {
  const targetSlug = String(rawSlug || '').trim().toLowerCase().replace(/^\/?(?:en|pt)\/news\//i, '').replace(/\/+$/, '');
  if (!targetSlug) return false;
  console.log(`🔁 [Repost] Starting targeted image refresh + social repost for slug="${targetSlug}" (photoQuery="${rawPhotoQuery || 'auto'}")`);

  if (!BBN_ADMIN_SECRET && (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY)) {
    throw new Error('BBN_ADMIN_SECRET (or SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY) is required for repost mode');
  }

  const [recentEn, recentPt] = await Promise.all([
    getRecentSupabaseRecords('articles', 200, 'id,headline,summary,hook,tag,created_at'),
    getRecentSupabaseRecords('artigos', 200, 'id,headline,created_at'),
  ]);

  const enRow = recentEn.find((r) => toSlug(r.headline || r.title || '') === targetSlug || String(r.slug || '').toLowerCase() === targetSlug);
  if (!enRow) {
    throw new Error(`Article slug "${targetSlug}" not found in latest 200 Supabase articles.`);
  }
  const enHeadline = String(enRow.headline || enRow.title || '').replace(/\*\*/g, '').trim();
  const enTimeMs = Date.parse(enRow.created_at || '');
  const ptRow = recentPt.find((r) => {
    const t = Date.parse(r.created_at || '');
    return Number.isFinite(enTimeMs) && Number.isFinite(t) && Math.abs(t - enTimeMs) < 5 * 60 * 1000;
  });
  const ptSlug = ptRow ? toSlug(ptRow.headline || ptRow.title || '') : '';
  const enArticleUrl = `https://bbnews.cc/en/news/${targetSlug}`;
  const photoQuery = String(rawPhotoQuery || '').trim() || enHeadline.split(/[,:–-]/)[0].trim();

  const imageRenderer = await createImageRenderer();
  if (!imageRenderer) throw new Error('Image renderer unavailable for repost.');

  let postPulseToken = '';
  if (POSTPULSE_CLIENT_ID && POSTPULSE_CLIENT_SECRET && POSTPULSE_REFRESH_TOKEN) {
    postPulseToken = await getPostPulseAccessToken({
      clientId: POSTPULSE_CLIENT_ID,
      clientSecret: POSTPULSE_CLIENT_SECRET,
      refreshToken: POSTPULSE_REFRESH_TOKEN,
      supabaseUrl: SUPABASE_URL,
      serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
    });
  }

  try {
    const bgPick = await findBestBackgroundImage({
      headline: enHeadline,
      summary: enRow.summary || enRow.hook || '',
      wikimediaQuery: photoQuery,
      subjectType: rawPhotoQuery ? 'place_institution' : '',
      pexelsQuery: photoQuery,
      pexelsApiKey: PEXELS_API_KEY,
      groqKeys: GROQ_KEYS,
      openRouterKeys: OPENROUTER_KEYS,
      supabaseUrl: SUPABASE_URL,
      serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
    });
    const bgUrl = typeof bgPick === 'string' ? bgPick : (bgPick?.url || '');
    const focalX = typeof bgPick === 'object' ? (bgPick?.focalX ?? 50) : 50;
    const focalY = typeof bgPick === 'object' ? (bgPick?.focalY ?? 25) : 25;
    if (!bgUrl) throw new Error(`Could not find photo for "${photoQuery}"`);

    const words = enHeadline.replace(/[^a-zA-Z0-9$%.\s-]/g, ' ').trim().split(/\s+/).slice(0, 7);
    const cardTitle = words.join(' ').toUpperCase();

    // 1. Upload fresh compact 1080x1080 JPEG (~8x smaller than PNG)
    const { buffer, filename, contentType } = await imageRenderer.render({
      title: cardTitle,
      subline: 'bbnews.cc',
      imgUrl: bgUrl,
      width: 1080,
      height: 1080,
      focalX,
      focalY,
      format: 'jpeg',
    });
    const imgPostUrl = await uploadImageToSupabase({
      buffer,
      filename,
      supabaseUrl: SUPABASE_URL,
      serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
      contentType: contentType || 'image/jpeg',
    });
    console.log(`🖼️ [Repost] Uploaded 1080x1080 JPEG: ${filename}`);

    // 2. Overwrite clean 1200x630 OG JPEG (`og/<slug>.jpg` for EN and PT)
    if (typeof imageRenderer.renderCleanOg === 'function') {
      const ogRendered = await imageRenderer.renderCleanOg({
        imgUrl: bgUrl,
        width: 1200,
        height: 630,
        focalX,
        focalY,
      });
      if (ogRendered?.buffer) {
        await uploadImageToSupabase({
          buffer: ogRendered.buffer,
          filename: `og/${targetSlug}.jpg`,
          supabaseUrl: SUPABASE_URL,
          serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
          contentType: 'image/jpeg',
        });
        if (ptSlug && ptSlug !== targetSlug) {
          await uploadImageToSupabase({
            buffer: ogRendered.buffer,
            filename: `og/${ptSlug}.jpg`,
            supabaseUrl: SUPABASE_URL,
            serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
            contentType: 'image/jpeg',
          });
        }
        console.log(`🔗 [Repost] Overwrote clean 1200x630 OG photo: og/${targetSlug}.jpg`);
      }
    }

    // 3. Render & upload temporary 1080x1920 9:16 MP4 Reel (auto-deleted after PostPulse imports it)
    let reelVideoUrl = '';
    let reelStorageFilename = '';
    try {
      const { buffer: vertPng } = await imageRenderer.render({
        title: cardTitle,
        subline: 'bbnews.cc',
        imgUrl: bgUrl,
        width: 1080,
        height: 1920,
        focalX,
        focalY,
      });
      const { buffer: mp4Buf, filename: mp4Name } = await renderPngToReelMp4({
        pngBuffer: vertPng,
        durationSec: 7,
      });
      reelStorageFilename = `reels/${mp4Name}`;
      reelVideoUrl = await uploadImageToSupabase({
        buffer: mp4Buf,
        filename: reelStorageFilename,
        supabaseUrl: SUPABASE_URL,
        serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
        contentType: 'video/mp4',
      });
      console.log(`🎬 [Repost] Uploaded 1080x1920 MP4 Reel: ${reelStorageFilename}`);
    } catch (reelErr) {
      console.warn(`⚠️ [Repost] Reel MP4 failed: ${reelErr.message}`);
    }

    // 4. Update `articles.img_post` (and `artigos.img_post` if present) in Cloudflare D1 or Supabase
    if (enRow.id && imgPostUrl) {
      if (BBN_ADMIN_SECRET) {
        await bbnAdminRequest('/api/admin/articles', {
          method: 'PATCH',
          body: JSON.stringify({ lang: 'en', id: enRow.id, img_post: imgPostUrl }),
        });
      } else {
        await supabaseRequest(`articles?id=eq.${enRow.id}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ img_post: imgPostUrl }),
        });
      }
      console.log(`✅ [Repost] Updated articles.img_post for id=${enRow.id}`);
    }
    if (ptRow?.id && imgPostUrl && (BBN_ADMIN_SECRET || Object.prototype.hasOwnProperty.call(ptRow, 'img_post'))) {
      if (BBN_ADMIN_SECRET) {
        await bbnAdminRequest('/api/admin/articles', {
          method: 'PATCH',
          body: JSON.stringify({ lang: 'pt', id: ptRow.id, img_post: imgPostUrl }),
        });
      } else {
        await supabaseRequest(`artigos?id=eq.${ptRow.id}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ img_post: imgPostUrl }),
        });
      }
      console.log(`✅ [Repost] Updated artigos.img_post for id=${ptRow.id}`);
    }

    // Warm up OG URL before social crawlers hit it
    try {
      await fetch(enArticleUrl, { signal: AbortSignal.timeout(8000) });
    } catch {
      // non-fatal warmup
    }

    // 5. Repost across PostPulse channels with score=10 priority
    if (postPulseToken) {
      const ppRes = await publishToPostPulse({
        accessToken: postPulseToken,
        headline: enHeadline,
        summary: enRow.summary || enRow.hook || enHeadline,
        tag: enRow.tag || '#Markets #Finance',
        articleUrl: enArticleUrl,
        imageUrl: imgPostUrl,
        videoUrl: reelVideoUrl,
        score: 10,
        supabaseUrl: SUPABASE_URL,
        serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
      });
      console.log(`📱 [Repost] Scheduled across (${(ppRes.publishedChannels || []).join(', ')}): ${enHeadline}`);
      if (reelStorageFilename) {
        await deleteImageFromSupabase({
          filename: reelStorageFilename,
          supabaseUrl: SUPABASE_URL,
          serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
        });
      }
    }
  } finally {
    await imageRenderer.close();
  }
  return true;
}

// ── One-Click Migration: Supabase -> Cloudflare D1 (`bbnews-cc`) ───────────
async function runMigrateFromSupabaseToD1() {
  if (!BBN_ADMIN_SECRET) throw new Error('BBN_ADMIN_SECRET is required to import into Cloudflare D1');
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required to read legacy Supabase');

  console.log('🚚 [Migrate] Starting full Supabase -> Cloudflare D1 migration...');

  const migrateTable = async (table, lang) => {
    let offset = 0;
    const pageSize = 200;
    let total = 0;
    while (true) {
      const rows = await supabaseRequest(`${table}?order=id.asc&limit=${pageSize}&offset=${offset}&select=*`);
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (let i = 0; i < rows.length; i += 40) {
        const chunk = rows.slice(i, i + 40);
        await bbnAdminRequest('/api/admin/articles', {
          method: 'POST',
          body: JSON.stringify({ lang, articles: chunk }),
        });
        total += chunk.length;
      }
      console.log(`  📦 [Migrate:${table}] Imported ${total} rows so far...`);
      if (rows.length < pageSize) break;
      offset += pageSize;
    }
    console.log(`✅ [Migrate:${table}] Finished (${total} total rows imported into D1)`);
    return total;
  };

  await migrateTable('articles', 'en');
  await migrateTable('artigos', 'pt');

  // Migrate system_tokens (including rotated PostPulse OAuth token + rate limits + used_bg_images)
  try {
    const tokens = await supabaseRequest('system_tokens?select=*');
    if (Array.isArray(tokens)) {
      for (const t of tokens) {
        if (!t?.service) continue;
        await bbnAdminRequest(`/api/admin/tokens/${encodeURIComponent(t.service)}`, {
          method: 'PUT',
          body: JSON.stringify({
            access_token: t.access_token || '',
            refresh_token: t.refresh_token || '',
            expires_at: t.expires_at || '',
          }),
        });
      }
      console.log(`✅ [Migrate:system_tokens] Imported ${tokens.length} token/state rows into D1`);
    }
  } catch (err) {
    console.warn(`⚠️ [Migrate:system_tokens] Skipped: ${err.message}`);
  }

  // Migrate article_feedback votes
  try {
    const votes = await supabaseRequest('article_feedback?limit=5000&select=*');
    if (Array.isArray(votes) && votes.length > 0) {
      for (let i = 0; i < votes.length; i += 50) {
        await bbnAdminRequest('/api/admin/feedback-import', {
          method: 'POST',
          body: JSON.stringify({ rows: votes.slice(i, i + 50) }),
        });
      }
      console.log(`✅ [Migrate:article_feedback] Imported ${votes.length} feedback rows into D1`);
    }
  } catch (err) {
    console.warn(`⚠️ [Migrate:article_feedback] Skipped: ${err.message}`);
  }

  console.log('🎉 [Migrate] Full Supabase -> Cloudflare D1 migration completed!');
}

// ── Main ────────────────────────────────────────────────────
async function main() {
  if (process.env.MIGRATE_FROM_SUPABASE === 'true') {
    await runMigrateFromSupabaseToD1();
    return;
  }

  const repostSlug = (process.env.REPOST_SLUG || '').trim();
  if (repostSlug) {
    await runRepostBySlug(repostSlug, process.env.REPOST_PHOTO_QUERY || '');
    return;
  }

  console.log(`🚀 [BBN Pipeline] Starting (dryRun=${DRY_RUN}, groqKeys=${GROQ_KEYS.length}, openRouterKeys=${OPENROUTER_KEYS.length})`);

  const stats = {
    feedsOk: 0,
    rawItems: 0,
    rankedCandidates: 0,
    blockedL1: 0,
    analyzerSuccess: 0,
    analyzerErrors: [],
    blockedL2: 0,
    skippedLowScore: 0,
    publishAttempted: 0,
    published: [],
    publishErrors: [],
    fatalFailure: false,
  };

  // 1. Fetch all 20 RSS feeds in parallel
  const feedResults = await Promise.all(RSS_FEEDS.map(fetchFeed));
  stats.feedsOk = feedResults.filter((f) => f.ok).length;
  const allItems = feedResults.flatMap((f) => f.items);
  stats.rawItems = allItems.length;
  console.log(`📡 [RSS] Collected ${allItems.length} raw items from ${stats.feedsOk}/${RSS_FEEDS.length} feeds`);

  if (stats.feedsOk === 0) {
    stats.fatalFailure = true;
    stats.analyzerErrors.push('All 20 RSS feeds failed to respond.');
    writeGitHubStepSummary(stats);
    throw new Error('All 20 RSS feeds failed to respond.');
  }

  // 2. Filter & rank by recency + relevance
  const ranked = filterAndRank(allItems);
  stats.rankedCandidates = ranked.length;
  console.log(`🎯 [Filter] ${ranked.length} relevant candidates passed Dynamic Filter`);

  if (DRY_RUN) {
    console.log('🧪 [Dry Run] Top 5 candidates:');
    ranked.slice(0, 5).forEach((c, i) => {
      console.log(`  ${i + 1}. [preScore=${c.preScore}] (${c.source}) ${c.title}`);
    });
    return;
  }

  if (!BBN_ADMIN_SECRET && (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY)) {
    throw new Error('BBN_ADMIN_SECRET (or legacy SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY) is required');
  }
  if (GROQ_KEYS.length === 0 && OPENROUTER_KEYS.length === 0) {
    throw new Error('At least one of GROQ_API_KEYS or OPENROUTER_API_KEY is required');
  }

  // 3. Lightweight schema discovery (1 row each) + deduplication query (~38 KB instead of 6.2 MB per cron run!)
  const [enCols, ptCols, recentEn] = await Promise.all([
    getSupabaseTableColumns('articles'),
    getSupabaseTableColumns('artigos'),
    getRecentSupabaseRecords('articles', 250, 'headline,link,created_at'),
  ]);

  const existingLinks = new Set();
  const existingTitles = new Set();
  const recentHeadlines48h = [];
  const cutoff48h = Date.now() - 48 * 60 * 60 * 1000;

  for (const row of recentEn) {
    const u = (row.source_url || row.link || '').split('?')[0].split('#')[0].trim().toLowerCase();
    if (u) existingLinks.add(u);
    const hl = String(row.headline || row.title || '').replace(/\*\*/g, '').trim();
    const t = toSlug(hl);
    if (t) existingTitles.add(t);
    const createdMs = row.created_at ? new Date(row.created_at).getTime() : 0;
    if (hl && (!createdMs || createdMs >= cutoff48h)) {
      recentHeadlines48h.push(hl);
    }
  }

  const freshCandidates = ranked
    .filter((item) => {
      const linkLower = item.cleanLink.toLowerCase();
      const titleSlug = toSlug(item.title);
      if (existingLinks.has(linkLower) || existingTitles.has(titleSlug)) return false;

      // Layer 1: Local similarity pre-filter against last 48h headlines
      const localSim = findMostSimilarLocal(item.title, recentHeadlines48h);
      if (localSim.score >= MAX_LOCAL_SIMILARITY) {
        stats.blockedL1++;
        console.log(`🔁 [Dedupe-L1] localSim=${localSim.score}/100 | Skipping "${item.title.slice(0, 60)}" (similar to "${localSim.match.slice(0, 55)}")`);
        return false;
      }
      return true;
    })
    .slice(0, MAX_ANALYZE);

  console.log(`🆕 [Dedupe] ${freshCandidates.length} new candidates to analyze with Groq (48h reference headlines: ${recentHeadlines48h.length})`);
  if (freshCandidates.length === 0) {
    console.log('✅ Nothing new to publish. Exiting.');
    writeGitHubStepSummary(stats);
    return;
  }

  // 4. Load persistent 2h LLM cooldowns + paid slot timer & init image renderer
  await loadLlmCooldowns();
  let publishedCount = 0;
  let researchPublishedCount = 0;
  const MAX_RESEARCH_PER_RUN = parseInt(process.env.BBN_MAX_RESEARCH_PER_RUN || '1', 10);
  let lastPaidOpenRouterTs = await getLastPaidOpenRouterTs();
  let imageRenderer = await createImageRenderer();
  if (imageRenderer) {
    console.log('🎨 [Image] Headless Chrome renderer ready (Wikimedia Commons -> Pexels -> 1200x1200 BBN template)');
  }

  let postPulseToken = '';
  if (POSTPULSE_CLIENT_ID && POSTPULSE_CLIENT_SECRET && POSTPULSE_REFRESH_TOKEN) {
    try {
      postPulseToken = await getPostPulseAccessToken({
        clientId: POSTPULSE_CLIENT_ID,
        clientSecret: POSTPULSE_CLIENT_SECRET,
        refreshToken: POSTPULSE_REFRESH_TOKEN,
        supabaseUrl: SUPABASE_URL,
        serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
      });
      console.log('📱 [PostPulse] OAuth2 access token refreshed successfully');
    } catch (ppErr) {
      console.warn(`⚠️ [PostPulse] Auth failed (articles will still publish to site): ${ppErr.message}`);
    }
  }

  try {
    for (const item of freshCandidates) {
      if (publishedCount >= MAX_PUBLISH) break;
      if (item.isPrimaryResearch && researchPublishedCount >= MAX_RESEARCH_PER_RUN) continue;

      // Re-check Layer 1 against articles already published earlier in THIS SAME run
      const intraRunSim = findMostSimilarLocal(item.title, recentHeadlines48h);
      if (intraRunSim.score >= MAX_LOCAL_SIMILARITY) {
        stats.blockedL1++;
        console.log(`🔁 [Dedupe-L1] localSim=${intraRunSim.score}/100 (same-run) | Skipping "${item.title.slice(0, 60)}"`);
        continue;
      }

      let analysis;
      try {
        analysis = await callAnalyzerJSON(buildAnalyzerPrompt(item, recentHeadlines48h));
        stats.analyzerSuccess++;
      } catch (err) {
        stats.analyzerErrors.push(`Analyzer (${item.title.slice(0, 40)}): ${err.message}`);
        console.error(`❌ [Analyzer] Failed for "${item.title}": ${err.message}`);
        continue;
      }

      const score = parseInt(analysis?.score, 10) || 0;
      const aiSim = Math.max(0, Math.min(100, parseInt(analysis?.similarity_score, 10) || 0));
      const isDuplicate = Boolean(analysis?.is_duplicate) || aiSim >= MAX_AI_SIMILARITY;
      const shouldAlert = Boolean(analysis?.should_alert) && score >= MIN_ALERT_SCORE && !isDuplicate;
      const simNote = analysis?.similar_to ? ` similarTo="${String(analysis.similar_to).slice(0, 45)}"` : '';
      console.log(`📊 [Analyzer] score=${score}/10 aiSim=${aiSim}/100 dup=${isDuplicate} alert=${shouldAlert}${simNote} | ${item.title.slice(0, 65)}`);

      if (isDuplicate) {
        stats.blockedL2++;
        continue;
      }
      if (!shouldAlert) {
        stats.skippedLowScore++;
        continue;
      }

      stats.publishAttempted++;

      // 5. Fetch full text via Jina AI
      const fullText = await fetchFullArticleText(item.link, item.contentSnippet);
      if (!fullText || fullText.trim().length < 160) {
        console.warn(`🗑️ [Guard] Skipping candidate with insufficient scraped text (${(fullText || '').trim().length} chars): "${item.title}"`);
        continue;
      }

      // 6. Generate long-form EN and PT editorial versions
      // Paid OpenRouter (deepseek-v3.2 / gemini-2.5-flash-lite / gpt-4o-mini) allowed at most 1 article every 3h
      const minsSincePaid = lastPaidOpenRouterTs ? Math.floor((Date.now() - lastPaidOpenRouterTs) / 60000) : Infinity;
      const allowPaidOpenRouter = OPENROUTER_KEYS.length > 0 && minsSincePaid >= OPENROUTER_PAID_INTERVAL_MINUTES;
      if (allowPaidOpenRouter) {
        console.log(`💎 [Writer] Paid OpenRouter slot unlocked (${lastPaidOpenRouterTs ? `${minsSincePaid}m` : 'first run'} >= ${OPENROUTER_PAID_INTERVAL_MINUTES}m)`);
      }

      try {
        const enResult = await callOpenRouterOrGroqJSON(buildEditorialPrompt(item, fullText, 'en'), { allowPaidOpenRouter });
        const ptResult = await callOpenRouterOrGroqJSON(buildEditorialPrompt(item, fullText, 'pt'), { allowPaidOpenRouter });
        if (allowPaidOpenRouter && (enResult.provider.includes('deepseek') || enResult.provider.includes('gemini-2.5-flash-lite') || enResult.provider.includes('gpt-4o-mini'))) {
          lastPaidOpenRouterTs = Date.now();
          await saveLastPaidOpenRouterTs(lastPaidOpenRouterTs);
        }
        const enEd = enResult.parsed;
        const ptEd = ptResult.parsed;

        const cleanEnHeadline = String(enEd.headline || analysis.headline || item.title).replace(/\*\*/g, '').trim();
        const cleanPtHeadline = String(ptEd.headline || cleanEnHeadline).replace(/\*\*/g, '').trim();

        // Guard against cookie-consent / paywall / blocked / AI refusal / empty "Not applicable" / "Não se aplica" garbage
        const PLACEHOLDER_ONLY_RE =
          /^(?:not\s+applicable|n[ãa]o\s+se\s+aplica|n\/a|none|null|undefined|untitled|sem\s+t[íi]tulo|sem\s+conte[úu]do|no\s+content|empty|tbd)[\s.!?:;-]*$/i;
        const GARBAGE_HEADLINE_RE =
          /(cookie consent|not financial news|enable javascript|access denied|subscribe to read|no usable news data|for article generation|cannot generate|unable to generate|insufficient (news|data|information)|no news content|missing article|data unavailable|content blocked|article blocked|article unavailable|content unavailable|unable to access|source unavailable|no article content|blocked by paywall|website security verification|security verification hinders|verify you are human|just a moment|cloudflare|captcha|sem dados utiliz[áa]veis|n[ãa]o foi poss[íi]vel gerar|conte[úu]do indispon[íi]vel|dados indispon[íi]veis|conte[úu]do bloqueado|artigo bloqueado)/i;
        const cleanRealText = (v) =>
          String(v || '')
            .replace(/^#{1,6}\s+.*$/gm, '')
            .replace(/\b(?:not\s+applicable|n[ãa]o\s+se\s+aplica|n\/a)\b\.?/gi, '')
            .replace(/\s+/g, ' ')
            .trim();
        const isSubstantiveEditorial = (ed, hl) => {
          if (!hl || hl.length < 18 || PLACEHOLDER_ONLY_RE.test(hl) || GARBAGE_HEADLINE_RE.test(hl)) return false;
          const lead = cleanRealText(ed?.article_lead);
          const scenario = cleanRealText(ed?.scenario);
          const insight = cleanRealText(ed?.insight);
          const summary = cleanRealText(ed?.summary || ed?.hook);
          const totalProse = lead.length + scenario.length + insight.length;
          if (lead.length < 120 || summary.length < 40 || totalProse < 300) return false;
          if (GARBAGE_HEADLINE_RE.test(lead.slice(0, 200))) return false;
          return true;
        };

        const rawImageHeadline = String(enEd.image_headline || '').trim();
        if (
          !isSubstantiveEditorial(enEd, cleanEnHeadline) ||
          !isSubstantiveEditorial(ptEd, cleanPtHeadline) ||
          PLACEHOLDER_ONLY_RE.test(rawImageHeadline) ||
          GARBAGE_HEADLINE_RE.test(rawImageHeadline)
        ) {
          console.warn(
            `🗑️ [Guard] Rejected empty/placeholder/garbage article: EN="${cleanEnHeadline.slice(0, 60)}" (lead=${cleanRealText(enEd?.article_lead).length}c) | PT="${cleanPtHeadline.slice(0, 60)}" (lead=${cleanRealText(ptEd?.article_lead).length}c)`
          );
          continue;
        }

        // Financial-advice compliance guardrail for primary research articles (FR-P05 / Section 10.3)
        const FINANCIAL_ADVICE_RE =
          /\b(strong buy|buy now|guaranteed return|price target of|you should buy|we recommend buying|can't-miss stock|oportunidade imperd[íi]vel|compre agora|recomendamos comprar|retorno garantido)\b/i;
        if (
          item.isPrimaryResearch &&
          (FINANCIAL_ADVICE_RE.test(`${cleanEnHeadline} ${enEd.summary || ''} ${enEd.insight || ''}`) ||
            FINANCIAL_ADVICE_RE.test(`${cleanPtHeadline} ${ptEd.summary || ''} ${ptEd.insight || ''}`))
        ) {
          console.warn(`🚫 [Guard] Blocked primary research draft containing investment-advice phrasing: "${cleanEnHeadline.slice(0, 60)}"`);
          continue;
        }

        const enSlug = toSlug(cleanEnHeadline);
        const ptSlug = toSlug(cleanPtHeadline);
        const enArticleUrl = enSlug ? `https://bbnews.cc/en/news/${enSlug}` : '';

        // 7. Generate compact 1080x1080 JPEG card + 1200x630 clean OG JPEG + temporary 1080x1920 MP4 Reel
        let imgPostUrl = '';
        let reelVideoUrl = '';
        let reelStorageFilename = '';
        if (imageRenderer) {
          try {
            const bgPick = await findBestBackgroundImage({
              headline: cleanEnHeadline,
              summary: enEd.summary || enEd.hook || '',
              wikimediaQuery: enEd.wikimedia_query,
              wikimediaFallbackQuery: enEd.wikimedia_fallback_query || '',
              subjectType: enEd.subject_type || '',
              pexelsQuery: enEd.pexels_query,
              pexelsApiKey: PEXELS_API_KEY,
              groqKeys: GROQ_KEYS,
              openRouterKeys: OPENROUTER_KEYS,
              supabaseUrl: SUPABASE_URL,
              serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
            });
            const bgUrl = typeof bgPick === 'string' ? bgPick : (bgPick?.url || '');
            const focalX = typeof bgPick === 'object' ? (bgPick?.focalX ?? 50) : 50;
            const focalY = typeof bgPick === 'object' ? (bgPick?.focalY ?? 30) : 30;
            const cardTitle = String(enEd.image_headline || cleanEnHeadline)
              .replace(/\*\*/g, '')
              .replace(/\.+$/, '')
              .trim();

            // 7a. Square 1080x1080 JPEG (~8x smaller than PNG -> saves Supabase Storage & Egress)
            const { buffer, filename, contentType } = await imageRenderer.render({
              title: cardTitle,
              subline: 'bbnews.cc',
              imgUrl: bgUrl,
              width: 1080,
              height: 1080,
              focalX,
              focalY,
              format: 'jpeg',
            });
            imgPostUrl = await uploadImageToSupabase({
              buffer,
              filename,
              supabaseUrl: SUPABASE_URL,
              serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
              contentType: contentType || 'image/jpeg',
            });
            console.log(`🖼️ [Image] Uploaded 1080x1080 JPEG to Supabase Storage: ${filename}`);

            // 7a-OG. 1200x630 horizontal OG JPEG for Threads / X / WhatsApp link cards
            // (Clean photo when bgUrl exists; dignified BBN editorial typography card when bgUrl is empty!)
            if (enSlug) {
              try {
                const ogRendered = (bgUrl && typeof imageRenderer.renderCleanOg === 'function')
                  ? await imageRenderer.renderCleanOg({
                      imgUrl: bgUrl,
                      width: 1200,
                      height: 630,
                      focalX,
                      focalY,
                    })
                  : await imageRenderer.render({
                      title: cardTitle,
                      subline: 'bbnews.cc',
                      imgUrl: '',
                      width: 1200,
                      height: 630,
                      format: 'jpeg',
                    });
                if (ogRendered?.buffer) {
                  await uploadImageToSupabase({
                    buffer: ogRendered.buffer,
                    filename: `og/${enSlug}.jpg`,
                    supabaseUrl: SUPABASE_URL,
                    serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
                    contentType: 'image/jpeg',
                  });
                  if (ptSlug && ptSlug !== enSlug) {
                    await uploadImageToSupabase({
                      buffer: ogRendered.buffer,
                      filename: `og/${ptSlug}.jpg`,
                      supabaseUrl: SUPABASE_URL,
                      serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
                      contentType: 'image/jpeg',
                    });
                  }
                  console.log(`🔗 [OG] Uploaded 1200x630 ${bgUrl ? 'clean photo' : 'editorial text card'}: og/${enSlug}.jpg`);
                }
              } catch (ogErr) {
                console.warn(`⚠️ [OG] Clean 1200x630 render failed (will fallback to img_post): ${ogErr.message}`);
              }
            }

            // 7b. Temporary vertical 1080x1920 9:16 MP4 Reel (auto-deleted right after PostPulse imports to its own S3)
            if (postPulseToken) {
              try {
                const { buffer: vertPng } = await imageRenderer.render({
                  title: cardTitle,
                  subline: 'bbnews.cc',
                  imgUrl: bgUrl,
                  width: 1080,
                  height: 1920,
                  focalX,
                  focalY,
                });
                const { buffer: mp4Buf, filename: mp4Name } = await renderPngToReelMp4({
                  pngBuffer: vertPng,
                  durationSec: 7,
                });
                reelStorageFilename = `reels/${mp4Name}`;
                reelVideoUrl = await uploadImageToSupabase({
                  buffer: mp4Buf,
                  filename: reelStorageFilename,
                  supabaseUrl: SUPABASE_URL,
                  serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
                  contentType: 'video/mp4',
                });
                console.log(`🎬 [Reel] Uploaded 1080x1920 MP4 Reel to Supabase Storage: ${reelStorageFilename}`);
              } catch (reelErr) {
                console.warn(`⚠️ [Reel] MP4 generation failed (Instagram/TikTok will use JPEG): ${reelErr.message}`);
              }
            }
          } catch (imgErr) {
            console.warn(`⚠️ [Image] Failed for "${cleanEnHeadline}": ${imgErr.message}`);
          }
        }

        const ensureResearchTag = (rawTag) => {
          const base = String(rawTag || '#AI #TechMarkets').trim();
          if (!item.isPrimaryResearch) return base;
          return /#BBNResearch\b/i.test(base) ? base : `#BBNResearch ${base}`;
        };
        const enTagsFinal = ensureResearchTag(enEd.tag || analysis.tags || '#Bitcoin #Geopolitics');
        const ptTagsFinal = ensureResearchTag(ptEd.tag || enTagsFinal);

        // 8. Insert into D1 FIRST so bbnews.cc/en/news/<slug> + Cloudflare OG Worker are 100% live BEFORE social crawlers (Threads/Meta) fetch the URL!
        const enRaw = {
          headline: cleanEnHeadline,
          title: cleanEnHeadline,
          hook: toTextField(enEd.hook || analysis.hook, ''),
          summary: toTextField(enEd.summary, ''),
          article_lead: toTextField(enEd.article_lead, ''),
          data_figures: toTextField(enEd.data_figures, 'Not applicable.'),
          scenario: toTextField(enEd.scenario, ''),
          quote_text: toTextField(enEd.quote_text, 'Not applicable.'),
          insight: toTextField(enEd.insight, ''),
          market_reaction: toTextField(enEd.market_reaction, 'Not applicable.'),
          conteudo_blog: assembleFallbackMarkdown(enEd, item, 'en'),
          content: assembleFallbackMarkdown(enEd, item, 'en'),
          tag: toTextField(enTagsFinal, '#Bitcoin #Geopolitics'),
          source_url: item.link,
          link: item.link,
          source_name: item.source,
          img_post: imgPostUrl || undefined,
          USE_LINK: postPulseToken ? 'yes' : 'no',
          slug: enSlug,
        };

        const ptRaw = {
          headline: cleanPtHeadline,
          title: cleanPtHeadline,
          hook: toTextField(ptEd.hook, ''),
          summary: toTextField(ptEd.summary, ''),
          article_lead: toTextField(ptEd.article_lead, ''),
          data_figures: toTextField(ptEd.data_figures, 'Não se aplica.'),
          scenario: toTextField(ptEd.scenario, ''),
          quote_text: toTextField(ptEd.quote_text, 'Não se aplica.'),
          insight: toTextField(ptEd.insight, ''),
          market_reaction: toTextField(ptEd.market_reaction, 'Não se aplica.'),
          conteudo_blog: assembleFallbackMarkdown(ptEd, item, 'pt'),
          content: assembleFallbackMarkdown(ptEd, item, 'pt'),
          tag: toTextField(ptTagsFinal, '#Bitcoin #Geopolitica'),
          source_url: item.link,
          link: item.link,
          source_name: item.source,
          img_post: imgPostUrl || undefined,
          USE_LINK: postPulseToken ? 'yes' : 'no',
          slug: ptSlug,
        };

        const enPayload = buildSchemaMatchedPayload(enCols, enRaw);
        const ptPayload = buildSchemaMatchedPayload(ptCols, ptRaw);

        if (BBN_ADMIN_SECRET) {
          await bbnAdminRequest('/api/admin/articles', {
            method: 'POST',
            body: JSON.stringify({ lang: 'en', article: enPayload }),
          });
          console.log(`✅ [D1] Inserted EN article: ${enRaw.headline}`);

          await bbnAdminRequest('/api/admin/articles', {
            method: 'POST',
            body: JSON.stringify({ lang: 'pt', article: ptPayload }),
          });
          console.log(`✅ [D1] Inserted PT article: ${ptRaw.headline}`);
        } else {
          await supabaseRequest('articles', {
            method: 'POST',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify(enPayload),
          });
          console.log(`✅ [Supabase] Inserted EN article: ${enRaw.headline}`);

          if (ptCols.size > 0) {
            await supabaseRequest('artigos', {
              method: 'POST',
              headers: { Prefer: 'return=minimal' },
              body: JSON.stringify(ptPayload),
            });
            console.log(`✅ [Supabase] Inserted PT article: ${ptRaw.headline}`);
          }
        }

        // Warm up OG URL + same-origin OG image before Threads/Meta crawls it
        if (enArticleUrl) {
          try {
            await fetch(enArticleUrl, { signal: AbortSignal.timeout(8000) });
          } catch {
            // non-fatal warmup
          }
        }

        // 9. Publish to PostPulse (Reels for IG/TikTok, Link Card for Threads, PNG for X/FB)
        let postedSocial = false;
        let postedChannels = [];
        if (postPulseToken && (imgPostUrl || reelVideoUrl || enArticleUrl)) {
          try {
            const ppRes = await publishToPostPulse({
              accessToken: postPulseToken,
              headline: cleanEnHeadline,
              summary: enEd.summary || enEd.hook || cleanEnHeadline,
              tag: enTagsFinal,
              articleUrl: enArticleUrl,
              imageUrl: imgPostUrl,
              videoUrl: reelVideoUrl,
              score,
              supabaseUrl: SUPABASE_URL,
              serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
            });
            postedSocial = true;
            postedChannels = ppRes.publishedChannels || [];
            console.log(`📱 [PostPulse] Scheduled (${postedChannels.join(', ')}): ${cleanEnHeadline.slice(0, 60)}`);
          } catch (ppErr) {
            console.warn(`⚠️ [PostPulse] Failed for "${cleanEnHeadline}": ${ppErr.message}`);
          } finally {
            // PostPulse copies media to its own S3 during import — delete temporary MP4 from Supabase Storage immediately
            if (reelStorageFilename) {
              await deleteImageFromSupabase({
                filename: reelStorageFilename,
                supabaseUrl: SUPABASE_URL,
                serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
              });
            }
          }
        }

        publishedCount++;
        if (item.isPrimaryResearch) researchPublishedCount++;
        stats.published.push({
          enHeadline: enRaw.headline,
          ptHeadline: ptRaw.headline,
          provider: enResult.provider,
          hasImage: Boolean(imgPostUrl),
          hasReel: Boolean(reelVideoUrl),
          postedSocial,
          postedChannels,
        });
        // Register both the generated headline and raw RSS title so later candidates in this same run are deduplicated
        recentHeadlines48h.unshift(cleanEnHeadline, item.title);
      } catch (err) {
        stats.publishErrors.push(`Publish (${item.title.slice(0, 40)}): ${err.message}`);
        console.error(`❌ [Publish] Failed for "${item.title}": ${err.message}`);
      }
    }
  } finally {
    await saveLlmCooldowns();
    if (imageRenderer) {
      await imageRenderer.close();
    }
  }

  // Detect real system failures so GitHub Actions marks the run red (❌) and emails the owner
  const allAnalyzersFailed = freshCandidates.length > 0 && stats.analyzerSuccess === 0 && stats.analyzerErrors.length > 0;
  const allPublishesFailed = stats.publishAttempted > 0 && publishedCount === 0 && stats.publishErrors.length > 0;
  stats.fatalFailure = allAnalyzersFailed || allPublishesFailed;

  writeGitHubStepSummary(stats);

  console.log(`🏁 [BBN Pipeline] Done. Published ${publishedCount} breaking news article(s).`);

  if (stats.fatalFailure) {
    throw new Error(
      allAnalyzersFailed
        ? `All Groq analyzer calls failed (${stats.analyzerErrors.length} errors)`
        : `All article publish attempts failed (${stats.publishErrors.length} errors)`
    );
  }
}

main().catch((err) => {
  console.error('💥 [BBN Pipeline] Fatal error:', err);
  process.exit(1);
});
