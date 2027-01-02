// api/intel.js — Market Intel: потенциал мини-продукта по следам в интернете.
// Действия: login | logout | plan | run | enrich | deep | history.
// Источники: Яндекс Search API (ключ+каталог; в т.ч. поиск по ВК, Пикабу, Хабру, vc.ru, Telegram и отзовикам),
//   YouTube Data API (комментарии под видео; YOUTUBE_API_KEY), ВК API (посты и комментарии; VK_SERVICE_TOKEN),
//   Reddit RSS, HN Algolia. Источник без ключа в запуск не включается.
// Нет доказательства — нет утверждения. Пакет списывается только при успешном отчёте.
// deep («Разбор идеи») — отдельный платный шаг: лимит intel_accesses.deep_limit (tools/intel_deep_dive.sql).
// Дневной лимит на один код (сутки по Москве): INTEL_DAILY_RUNS (анализы, по умолчанию 3) и INTEL_DAILY_DEEP (разборы, по умолчанию 1); 0 — без дневного лимита.
import crypto from 'crypto';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { rateLimit, dailyCap } from './_guard.js';

const ALLOW = ['https://my-pro-skills.ru', 'http://localhost:8000'];
const UA = 'MarketIntel/1.0 (research; my-pro-skills.ru)';
const SUBREDDIT = /^[A-Za-z0-9_]{2,30}$/;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const BUDGET_MS = 40000;   // vercel.json: maxDuration 60 с
const MIN_SNIPPETS = 4, MIN_CITED = 4, MIN_MEASURED = 3;
const SIGNAL_KEYS = ['demand', 'unresolved_pain', 'willingness_to_pay', 'competition', 'audience_reach'];
const MAX_TRACES = 24;

// Рынки. «Европа» = ЕС и Великобритания. Город влияет только на ранжирование Яндекса (lr) и на подсказку модели.
const GEOS = ['RU', 'EU', 'US'];
const GEO_LABEL = { RU: 'Россия', EU: 'Европа (ЕС и Великобритания)', US: 'США' };
const CITIES = {
  moscow: { name: 'Москва', lr: 213 }, spb: { name: 'Санкт-Петербург', lr: 2 }, novosibirsk: { name: 'Новосибирск', lr: 65 },
  ekaterinburg: { name: 'Екатеринбург', lr: 54 }, kazan: { name: 'Казань', lr: 43 }, nizhny: { name: 'Нижний Новгород', lr: 47 },
  samara: { name: 'Самара', lr: 51 }, krasnodar: { name: 'Краснодар', lr: 35 }, rostov: { name: 'Ростов-на-Дону', lr: 39 },
  ufa: { name: 'Уфа', lr: 172 }, chelyabinsk: { name: 'Челябинск', lr: 56 }, perm: { name: 'Пермь', lr: 50 },
  voronezh: { name: 'Воронеж', lr: 193 }, krasnoyarsk: { name: 'Красноярск', lr: 62 }, omsk: { name: 'Омск', lr: 66 },
  volgograd: { name: 'Волгоград', lr: 38 }
};
const geoLabel = b => b.target_geo === 'RU' && CITIES[b.target_city] ? `Россия, ${CITIES[b.target_city].name}` : (GEO_LABEL[b.target_geo] || GEO_LABEL.RU);

// Площадки, которые ищем через Яндекс (у большинства нет открытого API): форумы, соцсети, отзовики.
const RU_FORUMS = '(site:vk.com | site:pikabu.ru | site:vc.ru | site:habr.com | site:t.me)';
const RU_REVIEWS = '(site:otzovik.com | site:irecommend.ru)';
const RU_QA = '(site:otvet.mail.ru | site:q.yandex.ru | site:buhonline.ru | site:klerk.ru)';
const RU_APPS = '(site:play.google.com | site:rustore.ru | site:apps.apple.com)';
const HOSTS = [['vk.com', 'vk'], ['pikabu.ru', 'pikabu'], ['vc.ru', 'vc.ru'], ['habr.com', 'habr'], ['t.me', 'telegram'], ['otzovik.com', 'otzovik'], ['irecommend.ru', 'irecommend']];
function hostSource(link) {
  try {
    const h = new URL(link).hostname.replace(/^www\./, '');
    const hit = HOSTS.find(([d]) => h === d || h.endsWith('.' + d));
    return hit ? hit[1] : 'yandex';
  } catch (_) { return 'yandex'; }
}

// ---------- Supabase ----------
function sb() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return { url: process.env.SUPABASE_URL, h: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } };
}

// ---------- пароль / сессия ----------
const secret = () => process.env.INTEL_SECRET || '';
const sha256hex = s => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
const hmac = d => crypto.createHmac('sha256', secret()).update(d).digest('hex');
const makeToken = id => { const p = `${id}.${Date.now() + 7 * 86400000}`; return `${p}.${hmac(p)}`; };
function verifyToken(req) {
  const raw = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(c => c.startsWith('intel_token='));
  const t = raw ? raw.slice(12) : '';
  const [id, exp, sig] = t.split('.');
  if (!id || !exp || !sig || !ID_RE.test(id) || Date.now() > Number(exp)) return null;
  const a = Buffer.from(hmac(`${id}.${exp}`), 'hex'), b = Buffer.from(sig, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? id : null;
}
const clientIp = req => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';

async function rpcHit(key, win, limit) {
  const { url, h } = sb();
  try {
    const r = await fetch(`${url}/rest/v1/rpc/api_rate_hit`, { method: 'POST', headers: h, body: JSON.stringify({ p_key: key, p_window_sec: win, p_limit: limit }), signal: AbortSignal.timeout ? AbortSignal.timeout(3000) : undefined });
    if (!r.ok) return null;
    const v = await r.json();
    return typeof v === 'boolean' ? v : null;
  } catch (_) { return null; }
}
const cap = () => Number(process.env.INTEL_DAILY_CAP) || 200;

// ---------- HTTP ----------
function sreq(method, urlStr, headers, body, timeoutMs = 3000, insecure = false) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const r = https.request({ hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method, headers, rejectUnauthorized: !insecure, timeout: timeoutMs }, res => {
      res.setEncoding('utf8');
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve({ status: res.statusCode, text: d }));
    });
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

// ---------- очистка текста: CDATA → сущности → теги → пробелы ----------
const ENT = { quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D' };
const cp = n => { try { return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : ''; } catch (_) { return ''; } };
function decodeEnt(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => cp(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => cp(+d))
    .replace(/&([a-z]+);/gi, (m, n) => { n = n.toLowerCase(); return n === 'amp' ? m : (ENT[n] !== undefined ? ENT[n] : m); })
    .replace(/&amp;/gi, '&');
}
const stripTags = s => s.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
function cleanTxt(raw) {
  const t = String(raw || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  const d = decodeEnt(t);
  if (!/</.test(t) && /<[a-z!\/]/i.test(d)) return decodeEnt(stripTags(d));
  return stripTags(d);
}

function parseRss(xml, source, limit = 6) {
  const items = String(xml).match(/<item>[\s\S]*?<\/item>|<entry>[\s\S]*?<\/entry>/g) || [];
  const pick = (s, re) => { const m = s.match(re); return cleanTxt(m ? (m.slice(1).find(Boolean) || '') : ''); };
  return items.slice(0, limit).map(it => ({
    title: pick(it, /<title[^>]*>([\s\S]*?)<\/title>/).slice(0, 200),
    snippet: pick(it, /<description[^>]*>([\s\S]*?)<\/description>|<content[^>]*>([\s\S]*?)<\/content>|<summary[^>]*>([\s\S]*?)<\/summary>/).slice(0, 350),
    link: pick(it, /<link[^>]*>([\s\S]*?)<\/link>/) || ((it.match(/<link[^>]*href="([^"]+)"/) || [])[1] || ''),
    source
  })).filter(x => x.title);
}

// ---------- источники ----------
// Яндекс Search API v2: ответ — JSON { rawData: base64(XML) }, внутри — group/doc, подсветка <hlword>.
// Яндекс отвечает 429, если несколько запросов уходят одновременно: ставим их в очередь с интервалом
// и один раз повторяем запрос, получивший 429.
let yGate = Promise.resolve();
function yandexSlot(gapMs = 1100) {
  const p = yGate.then(() => new Promise(r => setTimeout(r, gapMs)));
  yGate = p;
  return p;
}
async function yandexSearch(q, geo, lr) {
  const first = await yandexSearchOnce(q, geo, lr);
  if (first.status !== 429) return first;
  await new Promise(r => setTimeout(r, 1500));
  return yandexSearchOnce(q, geo, lr);
}
async function yandexSearchOnce(q, geo, lr) {
  const key = process.env.YANDEX_SEARCH_API_KEY, folder = process.env.YANDEX_FOLDER_ID;
  if (!key || !folder) return { status: 'no_key', items: [] };
  const ru = geo === 'RU';
  const body = JSON.stringify({
    query: { searchType: ru ? 'SEARCH_TYPE_RU' : 'SEARCH_TYPE_COM', queryText: String(q).slice(0, 400) },
    folderId: folder,
    responseFormat: 'FORMAT_XML',
    groupSpec: { groupMode: 'GROUP_MODE_FLAT', groupsOnPage: '8', docsInGroup: '1' },
    maxPassages: '3',
    l10n: ru ? 'LOCALIZATION_RU' : 'LOCALIZATION_EN',
    ...(ru ? { region: String(lr || 225) } : {})
  });
  try {
    await yandexSlot();
    const r = await sreq('POST', 'https://searchapi.api.cloud.yandex.net/v2/web/search', { Authorization: `Api-Key ${key}`, 'Content-Type': 'application/json' }, body, 6000);
    if (r.status !== 200) return { status: r.status, items: [] };
    const xml = Buffer.from(JSON.parse(r.text).rawData || '', 'base64').toString('utf8');
    const err = xml.match(/<error[^>]*code="(\d+)"/);
    if (err) return { status: Number(err[1]), items: [] };
    const docs = xml.match(/<doc(?:\s[^>]*)?>[\s\S]*?<\/doc>/g) || [];
    const pick = (s, re) => { const m = s.match(re); return m ? cleanTxt(m[1]) : ''; };
    const items = docs.map(d => {
      const passages = (d.match(/<passage>([\s\S]*?)<\/passage>/g) || [])
        .map(p => cleanTxt(p.replace(/<\/?passage>/g, ''))).filter(Boolean);
      const title = pick(d, /<title>([\s\S]*?)<\/title>/);
      return {
        title: title.slice(0, 200),
        snippet: (passages.join(' ') || title).slice(0, 350),
        link: pick(d, /<url>([\s\S]*?)<\/url>/),
        source: hostSource(pick(d, /<url>([\s\S]*?)<\/url>/))
      };
    }).filter(x => x.title && /^https?:\/\//i.test(x.link));
    return { status: 200, items: items.slice(0, 8) };
  } catch (e) { return { status: String(e.message || 'error'), items: [] }; }
}

async function redditRss(q, sub) {
  const url = sub
    ? `https://www.reddit.com/r/${sub}/search.rss?q=${encodeURIComponent(q)}&restrict_sr=on&sort=relevance&t=all`
    : `https://www.reddit.com/search.rss?q=${encodeURIComponent(q)}&sort=relevance&t=all`;
  try {
    const r = await sreq('GET', url, { 'User-Agent': UA, Accept: 'application/atom+xml, application/rss+xml, application/xml, text/xml' }, null, 1800);
    return { status: r.status, items: r.status === 200 ? parseRss(r.text, 'reddit') : [] };
  } catch (e) { return { status: String(e.message || 'error'), items: [] }; }
}

async function hnSearch(q) {
  try {
    const r = await sreq('GET', `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&tags=story&hitsPerPage=6`, { 'User-Agent': UA }, null, 1800);
    if (r.status !== 200) return { status: r.status, items: [] };
    return { status: 200, items: (JSON.parse(r.text).hits || []).filter(x => x.title).map(x => ({
      title: String(x.title).slice(0, 200),
      snippet: cleanTxt(x.story_text || x.title).slice(0, 350),
      link: x.url || `https://news.ycombinator.com/item?id=${x.objectID}`, source: 'hn'
    })) };
  } catch (e) { return { status: String(e.message || 'error'), items: [] }; }
}

// YouTube: ищем видео по теме и берём комментарии под ними (сами видео не разбираем).
// Квота: search.list ограничен 100 вызовами в сутки на проект, поэтому ставим свой суточный счётчик.
async function youtubeComments(q, geo, stems) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) return { status: 'no_key', items: [] };
  const cap = Number(process.env.YOUTUBE_DAILY_SEARCHES) || 90;
  if (!(await dailyCap('intel:yt', cap)).ok) return { status: 'daily_cap', items: [] };
  const hdr = { 'x-goog-api-key': key, Accept: 'application/json' };
  const lang = geo === 'RU' ? 'ru' : 'en';
  try {
    const r = await sreq('GET', `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=4&order=relevance&relevanceLanguage=${lang}&q=${encodeURIComponent(String(q).slice(0, 120))}`, hdr, null, 5000);
    if (r.status !== 200) return { status: r.status, items: [] };
    const videos = (JSON.parse(r.text).items || []).map(v => ({ id: v.id && v.id.videoId, title: cleanTxt(v.snippet && v.snippet.title) })).filter(v => v.id && /^[\w-]{6,20}$/.test(v.id))
      .filter(v => !stems || stems.size < 3 || topicOverlap({ title: v.title, snippet: '' }, stems) >= 1);   // комментарии берём только под видео по теме
    const got = await Promise.allSettled(videos.map(v =>
      sreq('GET', `https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&videoId=${v.id}&maxResults=25&order=relevance&textFormat=plainText`, hdr, null, 5000)
        .then(c => ({ v, c }))));
    const all = [];
    for (const g of got) {
      if (g.status !== 'fulfilled' || g.value.c.status !== 200) continue;   // комментарии отключены — это не ошибка источника
      let items = [];
      try { items = JSON.parse(g.value.c.text).items || []; } catch (_) { continue; }
      for (const t of items) {
        const sn = t.snippet && t.snippet.topLevelComment && t.snippet.topLevelComment.snippet;
        const text = cleanTxt(sn && sn.textDisplay);
        if (!t.id || text.length < 40) continue;
        all.push({ likes: Number(sn.likeCount) || 0, item: { title: `Комментарий под видео «${g.value.v.title.slice(0, 90)}»`, snippet: text.slice(0, 350), link: `https://www.youtube.com/watch?v=${g.value.v.id}&lc=${encodeURIComponent(t.id)}`, source: 'youtube' } });
      }
    }
    const kept = all.filter(x => !isPraise(x.item.snippet)).map(x => ({ ...x, pain: painScore(x.item.snippet) }));
    kept.sort((a, b) => (b.pain - a.pain) || (b.likes - a.likes));
    return { status: 200, items: kept.slice(0, 8).map(x => ({ ...x.item, kind: 'comment' })) };
  } catch (e) { return { status: String(e.message || 'error'), items: [] }; }
}

// ВКонтакте: поиск постов (newsfeed.search) и комментарии под самыми обсуждаемыми (wall.getComments).
// Авторов не сохраняем: в следах только текст и ссылка. Ошибки VK приходят с HTTP 200 и error.error_code.
async function vkCall(method, params, key) {
  const body = new URLSearchParams({ ...params, v: '5.199', access_token: key }).toString();
  const r = await sreq('POST', `https://api.vk.com/method/${method}`, { 'Content-Type': 'application/x-www-form-urlencoded' }, body, 5000);
  if (r.status !== 200) return { status: r.status };
  const j = JSON.parse(r.text);
  if (j.error) console.log('VK error', method, j.error.error_code, String(j.error.error_msg || '').slice(0, 200));
  return j.error ? { status: `vk_${j.error.error_code}` } : { status: 200, data: j.response };
}
async function vkSearch(q, stems) {
  const key = process.env.VK_SERVICE_TOKEN;
  if (!key) return { status: 'no_key', items: [] };
  try {
    // start_time: без него VK отдаёт только недавние посты, берём полгода.
    const since = String(Math.floor(Date.now() / 1000) - 180 * 86400);
    const s1 = await vkCall('newsfeed.search', { q: String(q).slice(0, 150), count: '20', extended: '0', start_time: since }, key);
    if (s1.status !== 200) return { status: s1.status, items: [] };
    const posts = ((s1.data && s1.data.items) || []).filter(p => p && p.id && p.owner_id && cleanTxt(p.text).length >= 40 && (!stems || stems.size < 3 || topicOverlap({ title: '', snippet: cleanTxt(p.text) }, stems) >= (stems.size >= 12 ? 3 : 2)));
    const out = posts.slice(0, 5).map(p => ({ title: cleanTxt(p.text).slice(0, 90), snippet: cleanTxt(p.text).slice(0, 350), link: `https://vk.com/wall${p.owner_id}_${p.id}`, source: 'vk', kind: 'post' }));
    const hot = posts.filter(p => p.comments && p.comments.count > 0).sort((a, b) => b.comments.count - a.comments.count).slice(0, 3);
    const got = await Promise.allSettled(hot.map(p => vkCall('wall.getComments', { owner_id: String(p.owner_id), post_id: String(p.id), count: '25', sort: 'desc', thread_items_count: '0' }, key).then(c => ({ p, c }))));
    const comments = [];
    for (const g of got) {
      if (g.status !== 'fulfilled' || g.value.c.status !== 200) continue;
      for (const c of (g.value.c.data && g.value.c.data.items) || []) {
        const text = cleanTxt(c.text);
        if (c.id && text.length >= 30) comments.push({ title: `Комментарий к посту ВК: «${cleanTxt(g.value.p.text).slice(0, 70)}»`, snippet: text.slice(0, 350), link: `https://vk.com/wall${g.value.p.owner_id}_${g.value.p.id}?reply=${c.id}`, source: 'vk', kind: 'comment' });
      }
    }
    const best = comments.filter(c => !isPraise(c.snippet)).map(c => ({ c, pain: painScore(c.snippet) })).sort((a, b) => b.pain - a.pain).map(x => x.c);
    return { status: 200, items: out.concat(best.slice(0, 6)) };
  } catch (e) { return { status: String(e.message || 'error'), items: [] }; }
}

// ---------- качество следов ----------
const GENERIC_STEMS = new Set(['бизне', 'идеи', 'идея', 'проек', 'проду', 'рынок', 'рынка', 'клиен', 'услуг', 'товар', 'серви', 'компа', 'работ', 'люди', 'людей', 'польз', 'систе', 'онлай', 'деньг', 'нужно', 'можно', 'очень', 'после', 'когда', 'котор', 'этого', 'чтобы', 'такой', 'help', 'with', 'that', 'this', 'from', 'your']);
const tokens = t => String(t == null ? '' : t).toLowerCase().replace(/ё/g, 'е').match(/[a-zа-я0-9]{4,}/g) || [];
const stemOf = w => (w.length >= 5 ? w.slice(0, 5) : w);
function topicStems(...texts) {
  const out = new Set();
  for (const t of texts) for (const w of tokens(t)) { const st = stemOf(w); if (!GENERIC_STEMS.has(st)) out.add(st); }
  return out;
}
function topicOverlap(item, stems) {
  const have = new Set(tokens(`${item.title} ${item.snippet}`).map(stemOf));
  let n = 0;
  for (const st of stems) if (have.has(st)) n++;
  return n;
}
const PAIN_RE = /(не могу|не получается|не знаю|проблем|сложно|трудно|дорого|бесит|надоел|устал|боюсь|страшно|стыдно|долго|тяжело|как найти|где найти|посоветуйте|подскажите|помогите|не работает|развод|обман|сколько стоит|стоит ли|не хватает|нет времени|нет денег|\?|can't|cannot|struggl|expensive|annoying|hate|how do i|any alternative)/gi;
const painScore = t => new Set((String(t || '').match(PAIN_RE) || []).map(x => x.toLowerCase())).size;
const isPraise = t => { const x = String(t || '').trim(); return x.length < 140 && painScore(x) === 0 && /(спасибо|благодар|лайк|супер|класс|отлично|полезно|круто|молодец|огонь|thanks|great video|nice|good video)/i.test(x); };
const normQ = t => String(t == null ? '' : t).toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, ' ').trim();
// цитата считается найденной, если её слова дословно (с точностью до регистра и знаков) входят в заголовок или сниппет следа
function quoteIn(quote, sn) {
  const q = normQ(String(quote || '').replace(/[…]|\.{3}/g, ' '));
  if (q.length < 15 || !sn) return false;
  return normQ(`${sn.title} ${sn.snippet}`).includes(q);
}
const WEAK_CAP = 50;   // сигнал без подтверждения цитатой или без живых обсуждений не может дать больше 50

// ---------- план поиска ----------
function validatePlan(p) {
  const strs = (a, n, max) => [...new Set((Array.isArray(a) ? a : []).map(x => String(x == null ? '' : x).replace(/\s+/g, ' ').trim()).filter(x => x.length >= 3 && x.length <= max))].slice(0, n);
  return {
    queries: strs(p && p.queries, 3, 100),
    ru_queries: strs(p && p.ru_queries, 2, 100),
    subreddits: [...new Set((Array.isArray(p && p.subreddits) ? p.subreddits : []).map(x => String(x == null ? '' : x).replace(/^r\//i, '').trim()).filter(x => SUBREDDIT.test(x)))].slice(0, 3),
    hn_queries: strs(p && p.hn_queries, 2, 100),
    video_queries: strs(p && p.video_queries, 2, 100)
  };
}
function fallbackPlan(brief) {
  return validatePlan({
    queries: brief.pains.length ? brief.pains.slice(0, 3) : [brief.product_name],
    ru_queries: brief.pains.length ? brief.pains.slice(0, 3) : [brief.product_name],
    subreddits: [],
    hn_queries: [brief.category || brief.product_name],
    video_queries: [brief.target_geo === 'RU' ? brief.product_name : (brief.category || brief.product_name)]
  });
}

async function gatherSignals(plan, geo, lr, brief) {
  const jobs = [];
  const yOn = !!(process.env.YANDEX_SEARCH_API_KEY && process.env.YANDEX_FOLDER_ID);
  const ru = geo === 'RU';
  const ruQ = (plan.ru_queries.length ? plan.ru_queries : plan.queries);
  const stems = brief ? topicStems(brief.product_name, brief.description, brief.category, ...(brief.pains || []), ...plan.queries, ...plan.ru_queries) : new Set();
  if (yOn) {
    ruQ.slice(0, 2).forEach(q => jobs.push(['yandex', () => yandexSearch(q, geo, lr)]));
    if (ru && ruQ[0]) {   // обсуждения и отзывы там, где люди пишут о болях (ВК, Пикабу, Хабр, vc.ru, Telegram, отзовики)
      jobs.push(['yandex:forums', () => yandexSearch(`${ruQ[0]} ${RU_FORUMS}`, geo, lr)]);
      jobs.push(['yandex:reviews', () => yandexSearch(`${ruQ[ruQ.length > 1 ? 1 : 0]} ${RU_REVIEWS}`, geo, lr)]);
      if (process.env.INTEL_EXTRA_SOURCES !== '0') {   // вопросы людей и отзывы на приложения: там боль названа прямо
        jobs.push(['yandex:qa', () => yandexSearch(`${ruQ[0]} ${RU_QA}`, geo, lr)]);
        jobs.push(['yandex:apps', () => yandexSearch(`${ruQ[ruQ.length > 1 ? 1 : 0]} ${RU_APPS}`, geo, lr)]);
      }
    }
  }
  if (!(ru && yOn)) plan.queries.forEach(q => jobs.push(['reddit:all', () => redditRss(q)]));
  if (!(ru && yOn) && plan.queries[0]) plan.subreddits.forEach(s => jobs.push([`reddit:r/${s}`, () => redditRss(plan.queries[0], s)]));
  if (!(ru && yOn)) plan.hn_queries.forEach(q => jobs.push(['hn', () => hnSearch(q)]));   // для русскоязычных ниш HN даёт шум
  const vq0 = ru ? ruQ[0] : plan.queries[0];
  const vqs = [...new Set([plan.video_queries[0] || vq0, plan.video_queries[1] || vq0].filter(Boolean))];
  if (process.env.YOUTUBE_API_KEY) vqs.forEach(vq => jobs.push(['youtube', () => youtubeComments(vq, geo, stems)]));
  if (ru && process.env.VK_SERVICE_TOKEN) [...new Set(ruQ.slice(0, 2))].forEach(q => jobs.push(['vk', () => vkSearch(q, stems)]));
  const use = jobs.slice(0, 14);
  const settled = await Promise.allSettled(use.map(([, fn]) => fn()));
  const stats = {}, lists = [];
  // тематический фильтр: ВК и YouTube отбираются внутри источников (по постам и видео), результаты Яндекса должны пересекаться с брифом
  settled.forEach((s, i) => {
    const label = use[i][0], v = s.status === 'fulfilled' ? s.value : { status: 'error', items: [] };
    const st = stats[label] || (stats[label] = { requests: 0, items: 0, codes: [] });
    const min = stems.size >= 3 && /^yandex/.test(label) ? 1 : 0;
    const items = min ? v.items.filter(it => topicOverlap(it, stems) >= min) : v.items;
    items.forEach(it => { if (!it.kind) it.kind = label.startsWith('yandex') ? kindOfLink(it.link, 'web') : 'post'; });
    st.requests++; st.items += items.length; if (v.items.length > items.length) st.dropped = (st.dropped || 0) + v.items.length - items.length;
    if (!st.codes.includes(v.status)) st.codes.push(v.status);
    lists.push(items);
  });
  const out = [], seen = new Set();
  for (let r = 0; out.length < MAX_TRACES && lists.some(l => r < l.length); r++) {
    for (const l of lists) {
      const it = l[r];
      if (!it || out.length >= MAX_TRACES) continue;
      const key = it.link || it.title, k2 = 'n:' + normQ(it.snippet).slice(0, 90);
      if (seen.has(key) || seen.has(k2)) continue;
      seen.add(key); seen.add(k2); out.push({ ...it, idx: out.length });
    }
  }
  // семейство источников недоступно целиком (только 403/429, ноль следов) — это не вина описания
  const fam = {};
  for (const [label, st] of Object.entries(stats)) {
    const f = label.split(':')[0];
    const bad = st.items === 0 && st.codes.length > 0 && st.codes.every(c => c === 403 || c === 429);
    fam[f] = fam[f] === undefined ? bad : (fam[f] && bad);
  }
  const names = { reddit: 'Reddit', hn: 'Hacker News', yandex: 'Яндекс', youtube: 'YouTube', vk: 'ВКонтакте' };
  const unavailable = Object.keys(fam).filter(f => fam[f]).map(f => names[f] || f);
  return { items: out, stats, unavailable };
}

// ---------- Groq: strict JSON ----------
async function groq(messages, schema, name, maxTokens, timeoutMs) {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY not set');
  const r = await sreq('POST', 'https://api.groq.com/openai/v1/chat/completions', { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, JSON.stringify({
    model: 'openai/gpt-oss-120b', messages, temperature: 0.2, reasoning_effort: 'low', max_tokens: maxTokens,
    response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } }
  }), timeoutMs);
  if (r.status === 429) throw new Error('groq_rate_limited');
  if (r.status !== 200) throw new Error('groq ' + r.status + ': ' + r.text.slice(0, 200));
  const c = (JSON.parse(r.text).choices?.[0]?.message?.content || '').trim();
  if (!c) throw new Error('groq empty');
  return JSON.parse(c);
}

// ---------- GigaChat: RU-сегменты ----------
let gCache = { token: null, exp: 0 };
async function gigaToken() {
  if (gCache.token && Date.now() < gCache.exp - 60000) return gCache.token;
  const auth = process.env.GIGACHAT_AUTH_KEY || Buffer.from((process.env.GIGACHAT_CLIENT_ID || '') + ':' + (process.env.GIGACHAT_CLIENT_SECRET || '')).toString('base64');
  const r = await sreq('POST', 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth', { Authorization: 'Basic ' + auth, RqUID: crypto.randomUUID(), 'Content-Type': 'application/x-www-form-urlencoded' }, 'scope=' + (process.env.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS'), 6000, true);
  if (r.status !== 200) throw new Error('giga oauth ' + r.status);
  const j = JSON.parse(r.text);
  gCache = { token: j.access_token, exp: Date.now() + (j.expires_in || 1800) * 1000 };
  return gCache.token;
}
async function gigaChat(messages) {
  const t = await gigaToken();
  const r = await sreq('POST', 'https://api.giga.chat/v1/chat/completions', { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, JSON.stringify({ model: process.env.GIGACHAT_MODEL || 'GigaChat-2-Pro', messages, temperature: 0.4, max_tokens: 1500 }), 8000, true);
  if (r.status !== 200) throw new Error('giga ' + r.status);
  return (JSON.parse(r.text).choices?.[0]?.message?.content || '').trim();
}

// ---------- скоринг (ключи с пробелами нормализуются) ----------
let scCache = null;
function scoring() {
  if (scCache) return scCache;
  const def = { weights: { demand: .30, unresolved_pain: .25, willingness_to_pay: .20, competition: .15, audience_reach: .10 }, thresholds: { high: 70, medium: 45 } };
  const trim = o => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [String(k).trim(), v]));
  const paths = [
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'intel', 'scoring.json'),
    path.join(process.cwd(), 'intel', 'scoring.json')
  ];
  for (const p of paths) {
    try {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      scCache = { weights: { ...def.weights, ...trim(raw.weights) }, thresholds: { ...def.thresholds, ...trim(raw.thresholds) } };
      return scCache;
    } catch (_) { /* пробуем следующий путь */ }
  }
  scCache = def;
  return scCache;
}
// Сигнал считается подтверждённым, если по нему есть следы и нет пометки weak (оценка без цитаты или только по статьям).
// INTEL_WEAK_MODE=neutral возвращает прежнее поведение: слабый сигнал остаётся в итоге с оценкой не выше 50.
const weakExcluded = () => (process.env.INTEL_WEAK_MODE || 'exclude') !== 'neutral';
const isVerified = sg => !!(sg && sg.measured && !sg.weak);
function scoreOf(signals) {
  const w = scoring().weights;
  const inScore = k => signals[k] && signals[k].measured && (!weakExcluded() || !signals[k].weak);
  let used = SIGNAL_KEYS.filter(inScore);
  if (!used.length) used = SIGNAL_KEYS.filter(k => signals[k] && signals[k].measured);   // все сигналы слабые: балл нужен для записи, вердикт при этом «Данных мало»
  const wsum = used.reduce((s, k) => s + (Number(w[k]) || 0), 0);
  if (!used.length || !wsum) return null;
  return Math.round(used.reduce((s, k) => s + signals[k].score * (Number(w[k]) || 0), 0) / wsum);
}
// Диапазон: пропущенные сигналы подставляются худшим (0) и лучшим (100) значением. Это честная ширина неопределённости,
// а не прогноз: чем меньше подтверждённых сигналов, тем шире вилка.
function scoreRange(signals) {
  const w = scoring().weights;
  const total = SIGNAL_KEYS.reduce((s, k) => s + (Number(w[k]) || 0), 0) || 1;
  const used = SIGNAL_KEYS.filter(k => signals[k] && signals[k].measured && (!weakExcluded() || !signals[k].weak));
  const known = used.reduce((s, k) => s + signals[k].score * (Number(w[k]) || 0), 0);
  const unknown = SIGNAL_KEYS.filter(k => !used.includes(k)).reduce((s, k) => s + (Number(w[k]) || 0), 0);
  return [Math.round(known / total), Math.round((known + 100 * unknown) / total)];
}
function confidenceOf(signals, stats, unavailable) {
  const verified = SIGNAL_KEYS.filter(k => isVerified(signals[k]));
  const weak = SIGNAL_KEYS.filter(k => signals[k] && signals[k].measured && signals[k].weak);
  const missing = SIGNAL_KEYS.filter(k => !(signals[k] && signals[k].measured));
  const degraded = Object.keys(stats || {}).filter(l => (stats[l].codes || []).some(c => c === 429 || (typeof c === 'number' && c >= 500)) && !(stats[l].items > 0));
  return { verified_signals: verified.length, verified, weak_signals: weak, missing_signals: missing, degraded_sources: degraded, unavailable: Array.isArray(unavailable) ? unavailable : [], score_range: scoreRange(signals) };
}
// Вердикт зависит не только от балла: «Стоит тестировать» требует минимум четырёх подтверждённых сигналов и подтверждённой готовности платить.
function verdictOf(score, measuredCount, signals) {
  const t = scoring().thresholds;
  if (!signals) {
    const base = score >= t.high ? 'Стоит тестировать' : score >= t.medium ? 'Спорно: нужен дешёвый эксперимент' : 'Спроса не видно';
    return measuredCount < SIGNAL_KEYS.length ? `${base} (по неполным данным)` : base;
  }
  const verified = SIGNAL_KEYS.filter(k => isVerified(signals[k])).length;
  if (verified < 3) return 'Данных мало для вердикта';
  let base = score >= t.high ? 'Стоит тестировать' : score >= t.medium ? 'Спорно: нужен дешёвый эксперимент' : 'Спроса не видно';
  if (base === 'Стоит тестировать' && (verified < 4 || !isVerified(signals.willingness_to_pay))) base = 'Спорно: нужен дешёвый эксперимент';
  return verified < SIGNAL_KEYS.length ? `${base} (по неполным данным)` : base;
}

// ---------- анти-галлюцинации ----------
// «Топ-10 сервисов», «подборка», «обзор» это статья, а не продукт: такое имя конкурентом не считается
const ROUNDUP_RE = /(^|\s)(топ[\s-]?\d*|подборк|обзор|рейтинг|сервис[ыа]? из|лучш(ие|их)\s+\d*|список|гайд)/i;
function sanitize(a, n, snippets, stems) {
  const strictQ = Array.isArray(snippets);
  const rawIdx = arr => [...new Set((Array.isArray(arr) ? arr : []).map(Number).filter(i => Number.isInteger(i) && i >= 0 && i < n))];
  const off = new Set(rawIdx(a.off_topic_idx));
  // модель иногда помечает «не по теме» комментарий с настоящей просьбой или жалобой, хотя видео по теме: возвращаем такие комментарии
  const rescued = [];
  if (Array.isArray(snippets) && stems && stems.size >= 3) {
    for (const i of [...off]) {
      const sn = snippets[i];
      if (sn && sn.kind === 'comment' && isVoiceText(sn) && topicOverlap({ title: sn.title, snippet: '' }, stems) >= 1) { off.delete(i); rescued.push(i); }
    }
  }
  const idx = arr => rawIdx(arr).filter(i => !off.has(i));
  const str = (v, m) => String(v == null ? '' : v).slice(0, m);
  const signals = {};
  for (const k of SIGNAL_KEYS) {
    const s = (a.signals || {})[k] || {};
    let ev = idx(s.evidence_idx), score = Math.max(0, Math.min(100, Math.round(Number(s.score) || 0)));
    let quotes = [], weak = '';
    if (strictQ) {
      quotes = (Array.isArray(s.quotes) ? s.quotes : []).map(q => ({ idx: Number(q && q.idx), quote: str(q && q.quote, 260) }))
        .filter(q => Number.isInteger(q.idx) && q.idx >= 0 && q.idx < n && !off.has(q.idx) && quoteIn(q.quote, snippets[q.idx])).slice(0, 3);
      // найденный кодом живой голос по теме добавляется к боли как след с дословной цитатой из самого комментария
      if (k === 'unresolved_pain' && rescued.length) {
        for (const i of rescued.slice(0, 3)) {
          if (quotes.length >= 3) break;
          const q = str(snippets[i].snippet, 200);
          if (!quotes.some(x => x.idx === i) && quoteIn(q, snippets[i])) { quotes.push({ idx: i, quote: q }); ev = [...new Set([...ev, i])]; }
        }
      }
      if (ev.length) {
        if (!quotes.length) weak = 'нет цитаты, подтверждающей вывод';
        else ev = [...new Set([...quotes.map(q => q.idx), ...ev])];
        if (!weak && (k === 'unresolved_pain' || k === 'willingness_to_pay') && !ev.some(i => ['comment', 'post', 'forum', 'review'].includes(snippets[i] && snippets[i].kind))) weak = 'найдены только статьи, живых обсуждений нет';
      }
      if (weak && score > WEAK_CAP) score = WEAK_CAP;
    }
    signals[k] = { score, comment: str(s.comment, 400), evidence_idx: ev, measured: ev.length > 0, ...(strictQ ? { quotes } : {}), ...(weak ? { weak: true, weak_reason: weak } : {}) };
  }
  const keep = x => x.evidence_idx.length > 0;
  const list = v => (Array.isArray(v) ? v : []);
  return {
    signals,
    competitors: list(a.competitors).filter(c => !ROUNDUP_RE.test(String((c && c.name) || ''))).map(c => ({ name: str(c.name, 100), type: c.type === 'indirect' ? 'indirect' : 'direct', positioning: str(c.positioning, 300), weakness: str(c.weakness, 300), evidence_idx: idx(c.evidence_idx) })).filter(keep).slice(0, 8),
    trends: list(a.trends).map(t => ({ trend: str(t.trend, 120), opportunity: str(t.opportunity, 300), evidence_idx: idx(t.evidence_idx) })).filter(keep).slice(0, 6),
    base_segments: list(a.base_segments).map(s => ({ name: str(s.name, 120), pain: str(s.pain, 300), habitats: list(s.habitats).slice(0, 6).map(h => str(h, 80)), offer_hypothesis: str(s.offer_hypothesis, 300), evidence_idx: idx(s.evidence_idx) })).filter(keep).slice(0, 4),
    summary: str(a.summary, 800),
    off_topic_idx: [...off]
  };
}
function citedUnique(rep) {
  const set = new Set();
  SIGNAL_KEYS.forEach(k => rep.signals[k].evidence_idx.forEach(i => set.add(i)));
  [rep.competitors, rep.trends, rep.base_segments].forEach(arr => arr.forEach(x => x.evidence_idx.forEach(i => set.add(i))));
  return set.size;
}

// ---------- чек-лист доказательств и вердикт (методика v2) ----------
// Вместо числа 0-100 по мнению модели: проверяемые пункты. Каждый пункт код считает сам по найденным следам и проверенным цитатам.
const LIVE_KINDS = ['comment', 'post', 'forum', 'review'];
const PRICE_RE = /\d[\d\s\u00a0.,]*\s?(₽|руб|р\.|\$|€|usd|eur)|(₽|\$|€)\s?\d/i;
const SIG_NAME = { demand: 'спрос', unresolved_pain: 'боль', willingness_to_pay: 'готовность платить', competition: 'конкуренты', audience_reach: 'доступность аудитории' };
const SIG_AGAINST = { demand: 'спрос слабый', unresolved_pain: 'боль выражена слабо' };
function hostOf(link) { try { return new URL(link).hostname.replace(/^www\./, ''); } catch (_) { return ''; } }
function hostsOf(idxs, snippets, liveOnly) {
  const set = new Set();
  idxs.forEach(i => { const sn = snippets[i]; if (!sn || (liveOnly && !LIVE_KINDS.includes(sn.kind))) return; const h = hostOf(sn.link) || sn.source; if (h) set.add(h); });
  return set.size;
}
// Для офлайн-идей готовность платить и доступность аудитории из интернета не измерить: нужны юнит-экономика, карты и проходимость.
const isNa = (k, brief) => !!brief && brief.idea_type === 'offline' && (k === 'willingness_to_pay' || k === 'audience_reach');
function decorateSignals(rep, brief) {
  for (const k of SIGNAL_KEYS) {
    const sg = rep.signals[k];
    sg.state = isNa(k, brief) ? 'na' : isVerified(sg) ? 'confirmed' : 'not_found';
    sg.direction = sg.state === 'confirmed' ? (sg.score >= 60 ? 'for' : sg.score <= 40 ? 'against' : 'unclear') : null;
  }
}
const ASK_RE = /(подскаж|посоветуй|помогит|как (найти|сделать|проверить|перестать|быть|справиться|избежать)|что делать|где (найти|искать|взять)|можно ли|есть ли|кто (знает|сталкивал))/i;
const PROMO_RE = /(https?:\/\/|t\.me\/|vk\.cc|►|мастер-?класс|подписывайтесь|подписаться на|канал в telegram|промокод|скидк[аи]|записывайтесь|вебинар)/i;
const FIRST_PERSON_RE = /(^|[^а-яё])(я|мне|мой|моя|моё|мои|меня|мы|нам|наш[аеи]?|у нас|у меня)([^а-яё]|$)/i;
// голос человека по тексту следа (без проверки «не по теме»)
function isVoiceText(sn) {
  if (!sn || !LIVE_KINDS.includes(sn.kind)) return false;
  // у комментария заголовок это название видео: слова из него голосом человека не считаются
  const t = sn.kind === 'comment' ? String(sn.snippet || '') : `${sn.title} ${sn.snippet}`;
  if (PROMO_RE.test(t)) return false;
  // знак вопроса сам по себе боль не показывает («Кто у вас гений?»): ищем слова боли и явные просьбы
  const p = painScore(t.replace(/\?/g, ' '));
  // пост (ВК, Телеграм) чаще реклама: для него нужна жалоба из двух формулировок, первое лицо или вопрос; комментарий, форум и отзыв проще
  if (sn.kind === 'post') return ASK_RE.test(t) || p >= 2 || (p >= 1 && FIRST_PERSON_RE.test(t));
  return p >= 1 || ASK_RE.test(t);
}
function evidenceOf(rep, snippets, brief) {
  const sg = rep.signals, items = [];
  const add = (signal, label, ok, hint) => items.push({ signal, label, state: isNa(signal, brief) ? 'na' : ok ? 'ok' : 'no', ...(!ok && hint ? { hint } : {}) });
  // «живой голос»: комментарий, пост, форум или отзыв человека. Вопрос и просьба тоже боль («подскажите», «как перестать»); жалоба это сильнее, но не обязательно
  const voice = i => { const sn = snippets[i]; return !!sn && !sn.off_topic && isVoiceText(sn); };
  const liveQuotes = k => (sg[k].quotes || []).filter(q => voice(q.idx));
  const liveHostSet = idxs => { const set = new Set(); idxs.filter(voice).forEach(i => set.add(hostOf(snippets[i].link) || snippets[i].source)); return set; };
  const hostsLive = idxs => liveHostSet(idxs).size;
  const allEv = [].concat(sg.willingness_to_pay.evidence_idx, ...rep.competitors.map(c => c.evidence_idx));
  const priceFound = allEv.some(i => snippets[i] && !snippets[i].off_topic && PRICE_RE.test(`${snippets[i].title} ${snippets[i].snippet}`));
  const freeFound = allEv.some(i => snippets[i] && !snippets[i].off_topic && /бесплатн/i.test(`${snippets[i].title} ${snippets[i].snippet}`));
  const painHosts = hostsLive(sg.unresolved_pain.evidence_idx);
  add('demand', 'Следы спроса найдены минимум на двух независимых сайтах', hostsOf(sg.demand.evidence_idx, snippets, false) >= 2,
    'Следы спроса только на одном сайте. Как добрать: добавьте в бриф формулировки проблемы без названия продукта.');
  add('demand', 'Спрос подтверждён дословной цитатой', isVerified(sg.demand) && (sg.demand.quotes || []).length > 0,
    'Спрос не подтверждён цитатой. Как добрать: уточните категорию и аудиторию в брифе.');
  add('unresolved_pain', 'Боль названа живым человеком: вопрос, просьба или жалоба в комментарии, посте, на форуме или в отзыве', isVerified(sg.unresolved_pain) && liveQuotes('unresolved_pain').length > 0,
    'Живых голосов с болью не найдено: следы это статьи. Как добрать: добавьте запросы по названию продукта и конкурентов в отзовики и ответы (Яндекс Кью, otvet.mail.ru) и повторите.');
  add('unresolved_pain', 'Боль подтверждена на двух независимых площадках среди живых голосов (сильное подтверждение)', isVerified(sg.unresolved_pain) && painHosts >= 2,
    painHosts === 1 ? 'Достигнуто: живой голос на одной площадке. Для сильного уровня нужна вторая независимая. Как добрать: добавьте форумные запросы.' : 'Живых голосов с болью нет. Как добрать: см. пункт выше.');
  add('willingness_to_pay', 'Найдена цена или тариф аналога', priceFound,
    'Цен аналогов не найдено. Как добрать: проверьте тарифы вручную и укажите цену в брифе, это обострит поиск.');
  add('willingness_to_pay', 'Готовность платить подтверждена дословной цитатой', isVerified(sg.willingness_to_pay) && (sg.willingness_to_pay.quotes || []).length > 0,
    (priceFound ? 'Цены аналогов найдены' : 'Цены аналогов не найдены') + (freeFound ? ' (среди аналогов есть бесплатные: рынок может ожидать бесплатного)' : '') +
    ', но готовность платить за ваш продукт из открытых следов не доказана. Как добрать: предзаказ, опрос с ценой или лендинг с ценой и трафиком.');
  add('competition', 'Названо минимум два конкурента со ссылками', rep.competitors.length >= 2,
    'Конкурентов со ссылками меньше двух. Как добрать: уточните категорию и «что делают вместо» в брифе.');
  add('competition', 'Слабое место конкурента подтверждено жалобой пользователя', rep.competitors.some(c => c.weakness && c.evidence_idx.some(voice)),
    'Слабость конкурента остаётся гипотезой модели: рядом нет живого голоса. Как добрать: найдите отзывы о конкуренте вручную (отзовики, Яндекс Кью).');
  const cited0 = new Set();
  SIGNAL_KEYS.forEach(k => sg[k].evidence_idx.forEach(i => cited0.add(i)));
  [rep.competitors, rep.trends, rep.base_segments].forEach(arr => arr.forEach(x => x.evidence_idx.forEach(i => cited0.add(i))));
  // площадки выводим из адресов живых следов, а не из того, что назвала модель: комментарий под нишевым видео показывает, что аудитория присутствует там
  const habitats = [...liveHostSet([...cited0])].slice(0, 6);
  add('audience_reach', 'Площадки, где присутствует аудитория: живые голоса со ссылками', isVerified(sg.audience_reach) || habitats.length > 0,
    'Живых следов нет, площадки не определены. Как добрать: добавьте запросы в отзовики, на форумы и в обсуждения под видео.');
  const cited = new Set();
  SIGNAL_KEYS.forEach(k => sg[k].evidence_idx.forEach(i => cited.add(i)));
  [rep.competitors, rep.trends, rep.base_segments].forEach(arr => arr.forEach(x => x.evidence_idx.forEach(i => cited.add(i))));
  add('sources', 'Использованные следы получены минимум из трёх разных источников поиска', new Set([...cited].map(i => snippets[i] && snippets[i].source).filter(Boolean)).size >= 3);
  const counted = items.filter(x => x.state !== 'na');
  // критичные гипотезы показываются отдельно: 9 из 10 при недоказанной готовности платить не значит «почти готово»
  const critical = ['demand', 'unresolved_pain', 'willingness_to_pay'].filter(k => !isNa(k, brief));
  const painLive = (items.find(x => x.signal === 'unresolved_pain' && /живым человеком/.test(x.label)) || {}).state === 'ok';
  const critOk = critical.filter(k => rep.signals[k].state === 'confirmed' && rep.signals[k].direction !== 'against' && (k !== 'unresolved_pain' || painLive));
  return { version: 2, habitats, passed: counted.filter(x => x.state === 'ok').length, total: counted.length, critical: { passed: critOk.length, total: critical.length, missing: critical.filter(k => !critOk.includes(k)) }, items };
}
// Вердикт - следующий шаг, а не оценка успешности. Критичные гипотезы: спрос, боль, готовность платить.
function nextStepVerdict(rep, brief) {
  if (brief.idea_type === 'offline') return 'Офлайн-идея: вердикт не выдаётся';
  const sg = rep.signals;
  const confirmed = SIGNAL_KEYS.filter(k => sg[k].state === 'confirmed');
  if (confirmed.length < 3) return 'Данных мало для вердикта';
  const against = ['demand', 'unresolved_pain'].filter(k => sg[k].state === 'confirmed' && sg[k].direction === 'against');
  if (against.length) return `Пересмотреть идею: ${SIG_AGAINST[against[0]]}`;
  const shaky = ['willingness_to_pay', 'unresolved_pain', 'demand'].filter(k => !(sg[k].state === 'confirmed' && sg[k].direction !== 'against'));
  if (shaky.length) return `Сначала проверить: ${SIG_NAME[shaky[0]]}`;
  return rep.evidence.passed / rep.evidence.total >= 0.7 ? 'Проверять дальше: запустите дешёвый эксперимент' : 'Проверять дальше, но усилить доказательства';
}
// Краткий итог строится только по подтверждённым сигналам: текст модели мог утверждать то, чего цитаты не подтверждают.
// что читает инструмент и что нет: «не найдено» значит «не найдено здесь», а не «этого нет»
const READ_SOURCES = ['Яндекс: обычный поиск, форумы, отзовики, вопросы и ответы, магазины приложений (то, что показала выдача)', 'YouTube: комментарии под видео', 'ВКонтакте: посты и комментарии'];
const NOT_READ_SOURCES = ['Telegram напрямую (видно только проиндексированное Яндексом)', 'Threads, Instagram, Facebook', 'Дзен и Одноклассники', 'закрытые чаты и сообщества', 'Яндекс Карты, 2ГИС, маркетплейсы', 'статистика поисковых запросов (Вордстат)'];
// Слово рядом с сигналом: у конкурентов шкала обратная (высокая оценка = конкуренты слабые), поэтому «против» звучит как «конкуренты сильные»
const dirWord = (k, d) => k === 'competition' ? ({ for: 'конкуренты слабые', against: 'конкуренты сильные', unclear: 'умеренная конкуренция' }[d] || 'неясно') : ({ for: 'за', against: 'против', unclear: 'неясно' }[d] || 'неясно');
function summaryOf(rep) {
  const sg = rep.signals, name = k => SIG_NAME[k][0].toUpperCase() + SIG_NAME[k].slice(1);
  const ok = SIGNAL_KEYS.filter(k => sg[k].state === 'confirmed');
  const no = SIGNAL_KEYS.filter(k => sg[k].state === 'not_found');
  const na = SIGNAL_KEYS.filter(k => sg[k].state === 'na');
  const parts = [];
  if (ok.length) parts.push('Подтверждено: ' + ok.map(k => `${name(k)} (${dirWord(k, sg[k].direction)}): ${sg[k].comment}`).join(' '));
  else parts.push('Подтверждающих следов по сигналам не найдено.');
  const hab = (rep.evidence && rep.evidence.habitats) || [];
  if (no.length) parts.push('Не подтверждено: ' + no.map(k => SIG_NAME[k] + (k === 'audience_reach' && hab.length ? ` (живые голоса есть на площадках ${hab.join(', ')}, но охват аудитории не доказан)` : '')).join(', ') + '.');
  if (na.length) parts.push('Не применимо для этого типа идеи: ' + na.map(k => SIG_NAME[k]).join(', ') + '.');
  return parts.join(' ').slice(0, 1800);
}
function finalizeReport(rep, snippets, brief) {
  rep.version = 2;
  rep.idea_type = brief.idea_type || 'digital';
  rep.summary_model = rep.summary;
  decorateSignals(rep, brief);
  rep.evidence = evidenceOf(rep, snippets, brief);
  rep.verdict_note = nextStepVerdict(rep, brief) + (rep.verified === false ? ' (смысл цитат моделью не проверен)' : '');
  rep.summary = summaryOf(rep);
  return rep.verdict_note;
}

// ---------- вид следа по адресу ----------
// Запрос «по форумам» возвращает и статьи (vc.ru, habr, klerk): они не живой голос, а публикация.
function kindOfLink(link, fallback) {
  let u; try { u = new URL(link); } catch (_) { return fallback; }
  const h = u.hostname.replace(/^www\./, ''), p = u.pathname;
  if (/(^|\.)(otvet\.mail\.ru|q\.yandex\.ru|qna\.habr\.com)$/.test(h) || /\/(forum|question|questions|qa)(\/|$)/.test(p)) return 'forum';
  if (/(^|\.)(apps\.apple\.com|play\.google\.com|rustore\.ru|otzovik\.com|irecommend\.ru)$/.test(h)) return 'review';
  if (/(^|\.)(vk\.com|t\.me|pikabu\.ru|reddit\.com)$/.test(h)) return 'post';
  return 'web';
}

// ---------- квота ----------
// Дневной лимит на код. Сутки считаются по Москве (UTC+3, переводов часов нет). 0 в переменной окружения — без лимита.
function envLimit(name, dflt) {
  const v = process.env[name];
  if (v === undefined || String(v).trim() === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}
const dayRunsLimit = () => envLimit('INTEL_DAILY_RUNS', 3);
const dayDeepLimit = () => envLimit('INTEL_DAILY_DEEP', 1);
function dayStartIso(now = Date.now()) {
  const d = new Date(now + 3 * 3600e3);
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() - 3 * 3600e3).toISOString();
}
const dayInfo = (limit, used) => limit > 0 ? { limit, used, remaining: Math.max(0, limit - used) } : null;
async function todayRuns(id) {
  const { url, h } = sb();
  try {
    const r = await fetch(`${url}/rest/v1/intel_runs?access_id=eq.${id}&created_at=gte.${encodeURIComponent(dayStartIso())}&select=id`, { headers: h });
    const j = await r.json();
    return Array.isArray(j) ? j.length : 0;
  } catch (_) { return 0; }
}
async function todayDeep(id) {
  const { url, h } = sb();
  try {
    const r = await fetch(`${url}/rest/v1/intel_runs?access_id=eq.${id}&report->deep->>ok=eq.true&report->deep->>at=gte.${encodeURIComponent(dayStartIso())}&select=id`, { headers: h });
    const j = await r.json();
    return Array.isArray(j) ? j.length : 0;
  } catch (_) { return 0; }
}
async function quota(id) {
  const { url, h } = sb();
  const [a, u, today] = await Promise.all([
    fetch(`${url}/rest/v1/intel_accesses?id=eq.${id}&select=package_limit`, { headers: h }),
    fetch(`${url}/rest/v1/intel_runs?access_id=eq.${id}&select=id`, { headers: h }),
    todayRuns(id)
  ]);
  const ar = await a.json(), ur = await u.json();
  if (!Array.isArray(ar) || !ar.length) return null;
  const limit = ar[0].package_limit, used = Array.isArray(ur) ? ur.length : 0;
  return { limit, used, remaining: Math.max(0, limit - used), day: dayInfo(dayRunsLimit(), today) };
}

// ---------- схемы Groq ----------
const IDX = { type: 'array', items: { type: 'integer' } };
const STR = { type: 'string' };
const QUOTES = { type: 'array', items: { type: 'object', properties: { idx: { type: 'integer' }, quote: STR }, required: ['idx', 'quote'], additionalProperties: false } };
const SIG_SCHEMA = { type: 'object', properties: { score: { type: 'integer' }, comment: STR, evidence_idx: IDX, quotes: QUOTES }, required: ['score', 'comment', 'evidence_idx', 'quotes'], additionalProperties: false };
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const SCHEMA = obj({
  signals: obj({ demand: SIG_SCHEMA, unresolved_pain: SIG_SCHEMA, willingness_to_pay: SIG_SCHEMA, competition: SIG_SCHEMA, audience_reach: SIG_SCHEMA }),
  competitors: { type: 'array', items: obj({ name: STR, type: { type: 'string', enum: ['direct', 'indirect'] }, positioning: STR, weakness: STR, evidence_idx: IDX }) },
  trends: { type: 'array', items: obj({ trend: STR, opportunity: STR, evidence_idx: IDX }) },
  base_segments: { type: 'array', items: obj({ name: STR, pain: STR, habitats: { type: 'array', items: STR }, offer_hypothesis: STR, evidence_idx: IDX }) },
  summary: STR,
  off_topic_idx: IDX
});
const PLAN_SCHEMA = obj({ queries: { type: 'array', items: STR }, ru_queries: { type: 'array', items: STR }, subreddits: { type: 'array', items: STR }, hn_queries: { type: 'array', items: STR }, video_queries: { type: 'array', items: STR } });

const SYS_ANALYZE = 'Ты — старший аналитик рынка. Оцени потенциал мини-продукта ТОЛЬКО по приведённым следам. Сигналы 0-100: demand (активность поиска решения), unresolved_pain (боль не закрыта текущими решениями), willingness_to_pay (платные аналоги/жалобы на цены), competition (ИНВЕРСИЯ: 100=конкуренты слабые, 0=рынок перегрет), audience_reach (концентрированные места обитания ЦА). Каждый сигнал, конкурент, тренд и сегмент ОБЯЗАН ссылаться хотя бы на один сниппет через evidence_idx; ссылайся только на сниппеты, которые действительно относятся к продукту и его аудитории. Если доказательств нет — для сигнала верни evidence_idx: [] и низкий score, для конкурентов, трендов и сегментов верни пустой массив. НЕ придумывай названия продуктов, каналов и сообществ. Среди следов бывают комментарии под видео и постами (YouTube, ВКонтакте): это голос аудитории, но мнение отдельных людей, не статистика; не делай по одному комментарию выводов о масштабе. Учитывай рынок из поля ГЕО. Все тексты (comment, summary, positioning, weakness, pain, offer_hypothesis, trend, opportunity) пиши ПО-РУССКИ. summary — 2-4 предложения. Для КАЖДОГО сигнала верни quotes: 1-3 объекта {idx, quote}, где quote — ДОСЛОВНЫЙ фрагмент (5-25 слов) из сниппета с этим номером, скопированный без изменений и пересказа, который прямо подтверждает твой вывод. unresolved_pain подтверждай только словами людей о проблеме (жалобы, вопросы «как…», «не получается…»), а не статьями-инструкциями и рекламой; willingness_to_pay подтверждай только упоминанием цен, тарифов или оплаты. Если подходящей цитаты нет, верни quotes: [] и низкий score. Конкурент — это продукт или сервис, который решает ту же задачу пользователя; в name пиши название продукта или компании, а не заголовок статьи. Сервисы, делающие лишь одну функцию продукта (например, мониторинг цен), не считай прямыми конкурентами. В off_topic_idx перечисли номера следов, которые не относятся ни к продукту, ни к его аудитории (случайные посты, комментарии под посторонними видео): такие следы не используй в выводах.';
const SYS_PLAN = 'Ты помогаешь искать в интернете следы спроса на мини-продукт. По брифу составь: queries — 2-3 поисковых запроса НА АНГЛИЙСКОМ (до 80 символов) так, как боль формулируют сами люди на Reddit; ru_queries — 2 запроса ПО-РУССКИ для Яндекса: первый — как аудитория описывает свою боль на форумах и отзовиках, второй — про готовые сервисы и цены для ТОЙ ЖЕ задачи пользователя, которую решает продукт (не про отдельные функции внутри продукта); subreddits — 2-3 реальных профильных сабреддита без «r/» (только латиница, цифры, подчёркивание); hn_queries — 1-2 коротких запроса для Hacker News про аналоги и рынок; video_queries — 2 запроса для поиска видео на YouTube на языке целевого рынка (по-русски для России, по-английски для Европы и США): первый по теме продукта так, как называют ролики; второй про саму боль так, как её называют зрители («не получается…», «дорого…», «как найти…»), чтобы под такими роликами были жалобы в комментариях. Если рынок Европа или США, учитывай местные реалии (сервисы, правила, валюту) и выбирай сабреддиты этого региона. Только JSON по схеме.';

const SYS_VERIFY = 'Ты проверяющий аналитик. Для каждого сигнала даны оценка, вывод и дословные цитаты из найденных следов (в скобках источник и тип следа). Реши по каждому сигналу, подтверждают ли цитаты этот вывод. Критерии. unresolved_pain: supported=true, если человек жалуется, просит совета, задаёт вопрос о трудности или описывает проблему; вопрос «как сделать X, помогите» это боль. demand: supported=true, если видно, что люди ищут решение или способ («как проверить…», вопросы, инструкции, обсуждение нового требования или срока). willingness_to_pay: supported=true только если в цитате названа цена, тариф или оплата либо человек говорит, что платит или не хочет платить. competition: supported=true, если цитата описывает продукт или услугу, решающую ту же задачу; описание аналога на его странице достаточно. audience_reach: supported=true, если цитата показывает площадку или сообщество, где люди обсуждают тему (комментарий, вопрос, пост, форум). supported=false только если цитаты явно про другую тему, это общие рассуждения без связи с продуктом, мотивационный текст или реклама, не относящаяся к сигналу. При сомнении в связи с темой ставь true: слабость вывода отдельно покажет чек-лист. note — одна короткая фраза по-русски, почему. Только JSON по схеме.';
const VERIFY_SCHEMA = { type: 'object', properties: { checks: { type: 'array', items: { type: 'object', properties: { signal: { type: 'string', enum: SIGNAL_KEYS }, supported: { type: 'boolean' }, note: STR }, required: ['signal', 'supported', 'note'], additionalProperties: false } } }, required: ['checks'], additionalProperties: false };
async function verifySignals(brief, rep, timeoutMs, snippets) {
  const rows = SIGNAL_KEYS.filter(k => rep.signals[k].measured && !rep.signals[k].weak && (rep.signals[k].quotes || []).length);
  if (!rows.length) return;
  const txt = rows.map(k => { const g = rep.signals[k]; return `signal: ${k}\nоценка: ${g.score}\nвывод: ${g.comment}\nцитаты:\n${g.quotes.map(q => { const sn = snippets && snippets[q.idx]; return '- «' + q.quote + '»' + (sn ? ' (' + sn.source + ', ' + sn.kind + ')' : ''); }).join('\n')}`; }).join('\n\n');
  const r = await groq([{ role: 'system', content: SYS_VERIFY }, { role: 'user', content: `${briefText(brief)}\n\n${txt}` }], VERIFY_SCHEMA, 'intel_verify', 900, timeoutMs);
  for (const c of (Array.isArray(r.checks) ? r.checks : [])) {
    const g = rep.signals[c && c.signal];
    if (!g || c.supported !== false || g.weak) continue;
    g.weak = true; g.weak_reason = 'проверка не подтвердила: ' + String(c.note || '').slice(0, 160);
    if (g.score > WEAK_CAP) g.score = WEAK_CAP;
  }
  rep.verified = true;
}

// фраза про то, ГДЕ обсуждают боль, не является болью: в поисковые запросы она не идёт
const CHANNEL_RE = /(обсужда|комментар|форум|в чатах?\b|в канал|в соцсет|пишут в|в тг|телеграм|в вк\b|youtube|ютуб|reddit|реддит)/i;
const IDEA_TYPES = ['digital', 'service', 'b2b', 'offline'];
const IDEA_TYPE_LABEL = { digital: 'цифровой продукт', service: 'онлайн-услуга', b2b: 'продукт или услуга для бизнеса', offline: 'офлайн-точка (общепит, розница)' };
const briefText = b => `ПРОДУКТ: ${b.product_name}\nОПИСАНИЕ: ${b.description}\nКАТЕГОРИЯ: ${b.category || '—'}\nТИП ИДЕИ: ${IDEA_TYPE_LABEL[b.idea_type] || IDEA_TYPE_LABEL.digital}\nЧТО ДЕЛАЮТ СЕЙЧАС ВМЕСТО ПРОДУКТА: ${b.alternatives || '—'}\nГЕО: ${geoLabel(b)}\nБОЛИ: ${b.pains.join(' | ') || '—'}`;
function readBrief(b) {
  b = b || {};
  const name = String(b.product_name || '').trim(), desc = String(b.description || '').trim();
  const allPains = (Array.isArray(b.pains) ? b.pains : []).slice(0, 6).map(x => String(x).trim().slice(0, 200)).filter(Boolean);
  const pains = allPains.filter(x => !CHANNEL_RE.test(x));
  const channelNotes = [String(b.channel_notes || '').trim().slice(0, 300), ...allPains.filter(x => CHANNEL_RE.test(x))].filter(Boolean).join(' | ').slice(0, 300);
  if (!name || !desc) return { error: 'product_name and description required' };
  if (name.length > 120 || desc.length > 2000) return { error: 'too long' };
  const geo = GEOS.includes(b.target_geo) ? b.target_geo : (b.target_geo === 'EN' ? 'US' : 'RU');   // старые отчёты хранили EN
  return { brief: { product_name: name, description: desc, category: String(b.category || '').slice(0, 120), channel_notes: channelNotes, idea_type: IDEA_TYPES.includes(b.idea_type) ? b.idea_type : 'digital', alternatives: String(b.alternatives || '').trim().slice(0, 300), target_geo: geo, target_city: geo === 'RU' && CITIES[b.target_city] ? b.target_city : '', price_model: String(b.price_model || '').slice(0, 120), pains } };
}
const noData = (res, stage, snippets, stats, extra = {}) => {
  const un = Array.isArray(extra.unavailable) ? extra.unavailable : [];
  return res.status(200).json({
    ok: false, reason: 'no_data', stage,
    coverage: { snippets: snippets.length, sources: [...new Set(snippets.map(s => s.source))], stats, ...extra },
    message: un.length
      ? `Источники недоступны с сервера: ${un.join(', ')}. Это ограничение доступа, а не вина вашего описания. Пакет не списан.`
      : 'Не удалось собрать достаточно следов по этому описанию. Пакет не списан. Уточните боли словами аудитории или повторите позже.'
  });
};

// ---------- разбор идеи (deep): отдельный платный шаг ----------
// Лимит — intel_accesses.deep_limit (по умолчанию 0). Списывается только разбор, прошедший проверки (report.deep.ok = true).
// Если колонки ещё нет (миграция не применена), разбор просто недоступен, остальное работает.
async function deepQuota(id) {
  const { url, h } = sb();
  try {
    const [a, u, today] = await Promise.all([
      fetch(`${url}/rest/v1/intel_accesses?id=eq.${id}&select=deep_limit`, { headers: h }),
      fetch(`${url}/rest/v1/intel_runs?access_id=eq.${id}&report->deep->>ok=eq.true&select=id`, { headers: h }),
      todayDeep(id)
    ]);
    const ar = await a.json(), ur = await u.json();
    if (!Array.isArray(ar) || !ar.length || !Array.isArray(ur)) return { limit: 0, used: 0, remaining: 0, available: false, day: null };
    const limit = Number(ar[0].deep_limit) || 0, used = ur.length;
    return { limit, used, remaining: Math.max(0, limit - used), available: true, day: dayInfo(dayDeepLimit(), today) };
  } catch (_) { return { limit: 0, used: 0, remaining: 0, available: false, day: null }; }
}

const normTxt = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const digitsOf = s => (String(s || '').match(/\d+/g) || []).filter(x => x.length > 1);

const SYS_DEEP = 'Ты — стратег продукта. Тебе даны бриф, итоги базового анализа и пронумерованные следы (сначала базовые, затем свежие данные о конкурентах). Построй разбор идеи ТОЛЬКО по этим материалам. 1) competitor_analysis: для каждого конкурента из базового отчёта, о котором есть следы: strengths и weaknesses (коротко, по следам), evidence_idx. Не добавляй конкурентов, которых нет в базовом отчёте. 2) positioning: как отстроиться от конкурентов (2-3 предложения). 3) strategy: summary (3-4 предложения), differentiators, channels (типы каналов; названия площадок только если они есть в следах), risks. 4) next_steps — РОВНО 3 шага: title (действие), details (что именно сделать, 2-3 предложения), success_metric (дешёвая проверка: как понять, что шаг удался), based_on (какую слабость, сильную сторону конкурента или сигнал учитывает шаг), evidence_idx (подтверждающие следы; если шаг — гипотеза без следов, верни пустой массив). 5) pricing: price_points — только цены, которые ДОСЛОВНО встречаются в сниппетах (competitor, price_quote — дословная цитата с ценой, evidence_idx); advice — ориентир по цене подписки только если найдено минимум 2 цены, иначе пустая строка. Не придумывай цены, названия, цифры и сообщества. Всё пиши ПО-РУССКИ. Цену называй только если это заявленная цена или тариф продукта: вопрос или сумма в комментарии, где человек спрашивает, не цена. Шаги должны развивать продукт из брифа, а не повторять функции конкурентов.';
const DEEP_SCHEMA = obj({
  competitor_analysis: { type: 'array', items: obj({ name: STR, strengths: { type: 'array', items: STR }, weaknesses: { type: 'array', items: STR }, evidence_idx: IDX }) },
  positioning: STR,
  strategy: obj({ summary: STR, differentiators: { type: 'array', items: STR }, channels: { type: 'array', items: STR }, risks: { type: 'array', items: STR } }),
  next_steps: { type: 'array', items: obj({ title: STR, details: STR, success_metric: STR, based_on: STR, evidence_idx: IDX }) },
  pricing: obj({ advice: STR, price_points: { type: 'array', items: obj({ competitor: STR, price_quote: STR, evidence_idx: IDX }) } })
});
const NO_PRICE_ADVICE = 'В найденных источниках недостаточно цен конкурентов, чтобы назвать ориентир. Проверьте тарифы конкурентов вручную перед тем, как назначать цену.';

// Проверки: только известные конкуренты, только существующие следы, цены — дословные цитаты, числа в совете — из найденных цен.
function sanitizeDeep(a, traces, baseCompetitors, priceModel) {
  const n = traces.length, a0 = a || {};
  const idx = arr => [...new Set((Array.isArray(arr) ? arr : []).map(Number).filter(i => Number.isInteger(i) && i >= 0 && i < n))];
  const str = (v, m) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, m);
  const strs = (v, k, m) => (Array.isArray(v) ? v : []).map(x => str(x, m)).filter(Boolean).slice(0, k);
  const known = (baseCompetitors || []).map(c => normTxt(c.name)).filter(Boolean);
  const isKnown = name => { const x = normTxt(name); return !!x && known.some(k => x.includes(k) || k.includes(x)); };

  const competitor_analysis = (Array.isArray(a0.competitor_analysis) ? a0.competitor_analysis : [])
    .map(c => ({ name: str(c.name, 100), strengths: strs(c.strengths, 4, 220), weaknesses: strs(c.weaknesses, 4, 220), evidence_idx: idx(c.evidence_idx) }))
    .filter(c => isKnown(c.name) && c.evidence_idx.length && (c.strengths.length || c.weaknesses.length)).slice(0, 4);

  const s0 = a0.strategy || {};
  const strategy = { summary: str(s0.summary, 700), differentiators: strs(s0.differentiators, 4, 240), channels: strs(s0.channels, 4, 200), risks: strs(s0.risks, 4, 240) };

  const next_steps = (Array.isArray(a0.next_steps) ? a0.next_steps : [])
    .map(x => { const ev = idx(x.evidence_idx); return { title: str(x.title, 140), details: str(x.details, 500), success_metric: str(x.success_metric, 240), based_on: str(x.based_on, 240), evidence_idx: ev, hypothesis: ev.length === 0 }; })
    .filter(x => x.title && x.details).slice(0, 3);

  const p0 = a0.pricing || {};
  const price_points = (Array.isArray(p0.price_points) ? p0.price_points : []).map(x => ({ competitor: str(x.competitor, 100), price_quote: str(x.price_quote, 160), evidence_idx: idx(x.evidence_idx) }))
    .filter(x => x.price_quote && /\d/.test(x.price_quote) && x.evidence_idx.some(i => normTxt(traces[i].snippet + ' ' + traces[i].title).includes(normTxt(x.price_quote)))).slice(0, 6);
  let advice = price_points.length >= 2 ? str(p0.advice, 500) : '';
  if (advice) {
    const allowed = new Set(digitsOf(price_points.map(x => x.price_quote).join(' ') + ' ' + (priceModel || '')));
    if (!digitsOf(advice).every(d => allowed.has(d))) advice = '';   // число, которого нет в найденных ценах — выдумка
  }
  return { competitor_analysis, positioning: str(a0.positioning, 600), strategy, next_steps, pricing: { advice: advice || NO_PRICE_ADVICE, price_points, advice_from_sources: !!advice } };
}

// ---------- HANDLER ----------
export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOW.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (secret().length < 16) { console.error('INTEL_SECRET is not set or too short'); return res.status(500).json({ error: 'server_misconfigured' }); }
  const action = String(req.query.action || '');
  const t0 = Date.now();

  // ===== LOGIN =====
  if (action === 'login' && req.method === 'POST') {
    const ip = clientIp(req);
    const a = await rpcHit(`intel:login:${ip}:m`, 60, 5), b = await rpcHit(`intel:login:${ip}:h`, 3600, 30);
    if (a === null || b === null) return res.status(503).json({ error: 'guard_unavailable' });
    if (!a || !b) return res.status(429).json({ error: 'too_many_attempts' });
    const pw = String((req.body && req.body.password) || '');
    if (!pw || pw.length > 128) return res.status(400).json({ error: 'password required' });
    const { url, h } = sb();
    const r = await fetch(`${url}/rest/v1/intel_accesses?password_hash=eq.${sha256hex(pw)}&is_active=eq.true&select=id,label`, { headers: h });
    const rows = await r.json();
    if (!Array.isArray(rows) || !rows.length) return res.status(401).json({ error: 'Неверный пароль' });
    res.setHeader('Set-Cookie', `intel_token=${makeToken(rows[0].id)}; HttpOnly; Secure; SameSite=Strict; Path=/api/intel; Max-Age=604800`);
    const [q0, dq0] = await Promise.all([quota(rows[0].id), deepQuota(rows[0].id)]);
    return res.status(200).json({ ok: true, label: rows[0].label, quota: q0, deep: dq0 });
  }

  if (action === 'logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie', 'intel_token=; HttpOnly; Secure; SameSite=Strict; Path=/api/intel; Max-Age=0');
    return res.status(200).json({ ok: true });
  }

  // ===== HISTORY =====
  if (action === 'history' && req.method === 'GET') {
    const id = verifyToken(req);
    if (!id) return res.status(401).json({ error: 'unauthorized' });
    const { url, h } = sb();
    const rid = String(req.query.id || '');
    if (rid) {
      if (!ID_RE.test(rid)) return res.status(400).json({ error: 'bad id' });
      const r = await fetch(`${url}/rest/v1/intel_runs?id=eq.${rid}&access_id=eq.${id}&select=*`, { headers: h });
      const rows = await r.json();
      if (!Array.isArray(rows) || !rows.length) return res.status(404).json({ error: 'not found' });
      const [q1, dq1] = await Promise.all([quota(id), deepQuota(id)]);
      return res.status(200).json({ run: rows[0], quota: q1, deep: dq1 });
    }
    const r = await fetch(`${url}/rest/v1/intel_runs?access_id=eq.${id}&select=id,brief,score,verdict,created_at,evidence:report->evidence&order=created_at.desc&limit=20`, { headers: h });
    const items = ((await r.json()) || []).map(x => ({ id: x.id, product: (x.brief && x.brief.product_name) || '—', score: x.score, verdict: x.verdict, created_at: x.created_at, evidence: x.evidence && x.evidence.total ? { passed: x.evidence.passed, total: x.evidence.total } : null }));
    const [q2, dq2] = await Promise.all([quota(id), deepQuota(id)]);
    return res.status(200).json({ items, quota: q2, deep: dq2 });
  }

  // ===== PLAN =====
  if (action === 'plan' && req.method === 'POST') {
    const id = verifyToken(req);
    if (!id) return res.status(401).json({ error: 'unauthorized' });
    if (!(await rateLimit(req, 'intel:plan', { limit: 10, windowSec: 60 })).ok) return res.status(429).json({ error: 'too_many_requests' });
    const rb = readBrief(req.body && req.body.brief);
    if (rb.error) return res.status(400).json({ error: rb.error });
    const qp = await quota(id);
    if (!qp) return res.status(401).json({ error: 'access not found' });
    if (qp.remaining <= 0) return res.status(429).json({ error: 'package_exhausted', quota: qp });
    if (qp.day && qp.day.remaining <= 0) return res.status(429).json({ error: 'user_daily_limit', quota: qp });
    const dc = await dailyCap('intel:plan', cap());
    if (!dc.ok) return dc.unavailable ? res.status(503).json({ error: 'guard_unavailable' }) : res.status(429).json({ error: 'daily_cap', message: 'Дневной лимит анализов исчерпан. Попробуйте завтра.' });
    try {
      const plan = validatePlan(await groq([{ role: 'system', content: SYS_PLAN }, { role: 'user', content: briefText(rb.brief) }], PLAN_SCHEMA, 'intel_plan', 600, 12000));
      if (plan.queries.length || plan.ru_queries.length) return res.status(200).json({ ok: true, plan });
    } catch (e) { console.error('plan failed:', e.message); }
    return res.status(200).json({ ok: true, plan: fallbackPlan(rb.brief), fallback: true });
  }

  // ===== RUN =====
  if (action === 'run' && req.method === 'POST') {
    const id = verifyToken(req);
    if (!id) return res.status(401).json({ error: 'unauthorized' });
    if (!(await rateLimit(req, 'intel:run', { limit: 6, windowSec: 60 })).ok) return res.status(429).json({ error: 'too_many_requests' });
    const q = await quota(id);
    if (!q) return res.status(401).json({ error: 'access not found' });
    if (q.remaining <= 0) return res.status(429).json({ error: 'package_exhausted', quota: q });
    if (q.day && q.day.remaining <= 0) return res.status(429).json({ error: 'user_daily_limit', quota: q });
    const rb = readBrief(req.body && req.body.brief);
    if (rb.error) return res.status(400).json({ error: rb.error });
    const brief = rb.brief;
    const dc = await dailyCap('intel:run', cap());
    if (!dc.ok) return dc.unavailable ? res.status(503).json({ error: 'guard_unavailable' }) : res.status(429).json({ error: 'daily_cap', message: 'Дневной лимит анализов исчерпан. Попробуйте завтра.' });

    let plan = validatePlan(req.body && req.body.plan);
    if (!plan.queries.length && !plan.ru_queries.length) plan = fallbackPlan(brief);
    const { items: snippets, stats, unavailable } = await gatherSignals(plan, brief.target_geo, brief.target_city ? CITIES[brief.target_city].lr : 225, brief);
    if (snippets.length < MIN_SNIPPETS) return noData(res, 'collect', snippets, stats, { unavailable });

    const left = BUDGET_MS - (Date.now() - t0);
    if (left < 3500) return res.status(200).json({ ok: false, reason: 'too_slow', message: 'Источники ответили слишком медленно. Пакет не списан, повторите.', coverage: { snippets: snippets.length, stats, unavailable } });
    let analysis;
    try {
      analysis = await groq([
        { role: 'system', content: SYS_ANALYZE },
        { role: 'user', content: `${briefText(brief)}\n\nСЛЕДЫ (индекс = номер):\n${snippets.map(s => `[${s.idx}] (${s.source}) ${s.title}\n    ${s.snippet}\n    ${s.link}`).join('\n\n')}\n\nВерни JSON по схеме.` }
      ], SCHEMA, 'intel_report', 3600, Math.min(25000, left - 6000));
    } catch (e) {
      console.error('groq failed:', e.message);
      return res.status(502).json({ error: 'analyze_failed', detail: String(e.message) });
    }

    const rep = sanitize(analysis, snippets.length, snippets, topicStems(brief.product_name, brief.description, brief.category, ...(brief.pains || [])));
    rep.off_topic_idx.forEach(i => { if (snippets[i]) snippets[i].off_topic = true; });
    if (process.env.INTEL_VERIFY !== '0') {
      const vleft = BUDGET_MS - (Date.now() - t0);
      if (vleft > 6000) {
        try { await verifySignals(brief, rep, Math.min(15000, vleft - 3000), snippets); }
        catch (e) {
          console.error('verify failed:', e.message);
          rep.verified = false;
          // лимит токенов Groq считается за минуту: один повтор через паузу, если остался запас времени
          const left2 = BUDGET_MS - (Date.now() - t0);
          if (/rate_limited/.test(e.message) && left2 > 22000) {
            try { await new Promise(r => setTimeout(r, 12000)); await verifySignals(brief, rep, Math.min(15000, left2 - 15000), snippets); }
            catch (e2) { console.error('verify retry failed:', e2.message); rep.verified = false; }
          }
        }
      }
    }
    const measured = SIGNAL_KEYS.filter(k => rep.signals[k].measured).length, cited = citedUnique(rep);
    rep.coverage = { snippets: snippets.length, sources: [...new Set(snippets.map(s => s.source))], stats, measured_signals: measured, cited_unique: cited, off_topic: rep.off_topic_idx.length, unavailable, read: READ_SOURCES, not_read: NOT_READ_SOURCES };
    if (cited < MIN_CITED || measured < MIN_MEASURED) {
      return res.status(200).json({ ok: false, reason: 'no_data', stage: 'analyze', coverage: rep.coverage, summary: rep.summary,
        message: 'Найденные следы почти не относятся к вашему продукту, поэтому оценку по ним давать нельзя. Пакет не списан.' });
    }
    const score = scoreOf(rep.signals);   // прежний взвешенный балл остаётся в базе для совместимости, в отчёте v2 не показывается
    rep.confidence = confidenceOf(rep.signals, stats, unavailable);
    const verdict = finalizeReport(rep, snippets, brief);

    // повторная проверка дневного лимита: за время анализа мог завершиться параллельный запуск
    if (q.day && (await todayRuns(id)) >= q.day.limit) return res.status(429).json({ error: 'user_daily_limit', quota: await quota(id) });
    const { url, h } = sb();
    const ins = await fetch(`${url}/rest/v1/rpc/intel_try_insert_run`, { method: 'POST', headers: h, body: JSON.stringify({ p_access_id: id, p_brief: brief, p_signals: snippets, p_report: rep, p_score: score, p_verdict: verdict }) });
    if (!ins.ok) { console.error('intel_try_insert_run failed:', ins.status); return res.status(503).json({ error: 'migration_missing' }); }
    const runId = await ins.json();
    if (!runId) return res.status(429).json({ error: 'package_exhausted', quota: await quota(id) });
    // без повторного чтения из БД: экономим ~1 с на критическом пути
    const saved = { id: runId, access_id: id, brief, signals: snippets, report: rep, score, verdict, created_at: new Date().toISOString() };
    return res.status(200).json({ ok: true, run: saved, quota: { limit: q.limit, used: q.used + 1, remaining: Math.max(0, q.remaining - 1), day: q.day ? dayInfo(q.day.limit, q.day.used + 1) : null } });
  }

  // ===== ENRICH =====
  if (action === 'enrich' && req.method === 'POST') {
    const id = verifyToken(req);
    if (!id) return res.status(401).json({ error: 'unauthorized' });
    const rid = String((req.body && req.body.run_id) || '');
    if (!ID_RE.test(rid)) return res.status(400).json({ error: 'run_id required' });
    if (!(await rateLimit(req, 'intel:enrich', { limit: 6, windowSec: 60 })).ok) return res.status(429).json({ error: 'too_many_requests' });
    const { url, h } = sb();
    const r = await fetch(`${url}/rest/v1/intel_runs?id=eq.${encodeURIComponent(rid)}&access_id=eq.${id}&select=*`, { headers: h });
    const rows = await r.json();
    if (!Array.isArray(rows) || !rows.length) return res.status(404).json({ error: 'not found' });
    const run = rows[0], report = run.report || {};
    if (Array.isArray(report.segments) && report.segments.length) return res.status(200).json({ ok: true, already_enriched: true, run });
    const en = report.enrich || { attempts: 0, last_at: 0 };
    if (en.attempts >= 2) return res.status(200).json({ ok: true, enrich_unavailable: 'attempts_exhausted', run });
    if (Date.now() - (en.last_at || 0) < 60000) return res.status(429).json({ error: 'too_soon' });
    const dc = await dailyCap('intel:enrich', cap());
    if (!dc.ok) return dc.unavailable ? res.status(503).json({ error: 'guard_unavailable' }) : res.status(429).json({ error: 'daily_cap' });
    report.enrich = { attempts: (en.attempts || 0) + 1, last_at: Date.now() };
    await fetch(`${url}/rest/v1/intel_runs?id=eq.${encodeURIComponent(rid)}`, { method: 'PATCH', headers: h, body: JSON.stringify({ report }) });

    const sn = Array.isArray(run.signals) ? run.signals : [];
    const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    let segments = [];
    try {
      const raw = await gigaChat([
        { role: 'system', content: 'Выдели 2-4 сегмента ЦА продукта по сниппетам. Для каждого: name, pain_quote (ДОСЛОВНАЯ цитата боли из сниппета, до 25 слов; если нет — пустая строка), habitats (каналы/форумы/сабреддиты), offer_hypothesis. ТОЛЬКО JSON-массив, без markdown. Не выдумывай сообщества: если по сниппетам их не видно, оставь habitats пустым.' },
        { role: 'user', content: `Продукт: ${(run.brief && run.brief.product_name) || ''}\nОписание: ${(run.brief && run.brief.description) || ''}\n\nСниппеты:\n${sn.map(s => `[${s.idx}] ${s.title}\n    ${s.snippet}`).join('\n\n') || '—'}\n\nВерни JSON-массив.` }
      ]);
      const f = raw.indexOf('['), l = raw.lastIndexOf(']');
      if (f !== -1 && l > f) {
        const pool = sn.map(s => norm(s.snippet)).join('\n');
        segments = (JSON.parse(raw.slice(f, l + 1).replace(/,(\s*[}\]])/g, '$1')) || []).slice(0, 4).map(s => ({
          name: String(s.name || '').slice(0, 120),
          pain_quote: String(s.pain_quote || '').slice(0, 300),
          habitats: (Array.isArray(s.habitats) ? s.habitats : []).slice(0, 6).map(x => String(x).slice(0, 80)),
          offer_hypothesis: String(s.offer_hypothesis || '').slice(0, 300)
        }));
        for (const s of segments) if (s.pain_quote && !pool.includes(norm(s.pain_quote))) s.pain_quote = '';
      }
    } catch (e) { console.error('enrich failed:', e.message); }
    if (segments.length) {
      report.segments = segments;
      await fetch(`${url}/rest/v1/intel_runs?id=eq.${encodeURIComponent(rid)}`, { method: 'PATCH', headers: h, body: JSON.stringify({ report }) });
    }
    return res.status(200).json({ ok: true, run: { ...run, report } });
  }

  // ===== DEEP: разбор идеи (collect → analyze) =====
  if (action === 'deep' && req.method === 'POST') {
    const id = verifyToken(req);
    if (!id) return res.status(401).json({ error: 'unauthorized' });
    const rid = String((req.body && req.body.run_id) || ''), step = String((req.body && req.body.step) || '');
    if (!ID_RE.test(rid) || !['collect', 'analyze'].includes(step)) return res.status(400).json({ error: 'run_id and step required' });
    if (!(await rateLimit(req, 'intel:deep', { limit: 6, windowSec: 60 })).ok) return res.status(429).json({ error: 'too_many_requests' });
    const dq = await deepQuota(id);
    if (!dq.available || dq.limit <= 0) return res.status(403).json({ error: 'deep_disabled', deep: dq });
    const { url, h } = sb();
    const r = await fetch(`${url}/rest/v1/intel_runs?id=eq.${encodeURIComponent(rid)}&access_id=eq.${id}&select=*`, { headers: h });
    const rows = await r.json();
    if (!Array.isArray(rows) || !rows.length) return res.status(404).json({ error: 'not found' });
    const run = rows[0], report = run.report || {}, brief = run.brief || {}, base = Array.isArray(run.signals) ? run.signals : [];
    if (report.deep && report.deep.ok) return res.status(200).json({ ok: true, already_done: true, run, deep: dq });
    if (dq.remaining <= 0) return res.status(429).json({ error: 'deep_exhausted', deep: dq });
    if (dq.day && dq.day.remaining <= 0) return res.status(429).json({ error: 'deep_daily_limit', deep: dq });
    const comps = (report.competitors || []).filter(c => c && c.name).slice(0, 3);
    if (!comps.length) return res.status(200).json({ ok: false, reason: 'no_competitors', message: 'В базовом отчёте нет конкурентов с доказательствами, разбору не на чем строиться. Разбор не списан.' });
    const meta = report.deep_meta || { attempts: 0, last_at: 0 };
    const patch = body => fetch(`${url}/rest/v1/intel_runs?id=eq.${encodeURIComponent(rid)}`, { method: 'PATCH', headers: h, body: JSON.stringify({ report: body }) });

    if (step === 'collect') {
      if (meta.attempts >= 4) return res.status(200).json({ ok: false, reason: 'attempts_exhausted', message: 'Попытки разбора для этого отчёта исчерпаны. Разбор не списан.' });
      if (Date.now() - (meta.last_at || 0) < 15000) return res.status(429).json({ error: 'too_soon' });
      const dc = await dailyCap('intel:deep', cap());
      if (!dc.ok) return dc.unavailable ? res.status(503).json({ error: 'guard_unavailable' }) : res.status(429).json({ error: 'daily_cap' });
      const ru = brief.target_geo === 'RU', geo = ['RU', 'EU', 'US'].includes(brief.target_geo) ? brief.target_geo : (brief.target_geo === 'EN' ? 'US' : 'RU');
      const lr = brief.target_city && CITIES[brief.target_city] ? CITIES[brief.target_city].lr : 225;
      const yOn = !!(process.env.YANDEX_SEARCH_API_KEY && process.env.YANDEX_FOLDER_ID);
      const jobs = [];
      for (const c of comps) {
        const nm = String(c.name).slice(0, 60);
        const qs = ru ? [`${nm} отзывы`, `${nm} цена тариф`] : [`${nm} reviews`, `${nm} pricing`];
        qs.forEach((q, k) => jobs.push({ c: nm, kind: k ? 'pricing' : 'reviews', run: () => (yOn ? yandexSearch(q, geo, lr) : redditRss(q)) }));
      }
      const settled = await Promise.allSettled(jobs.map(j => j.run()));
      const seen = new Set(base.map(x => x.link || x.title)), traces = [];
      settled.forEach((sv, i) => {
        const items = sv.status === 'fulfilled' ? sv.value.items : [];
        const nmKey = normQ(String(jobs[i].c)).replace(/\s+/g, '');
        for (const it of items.slice(0, 5)) {
          const key = it.link || it.title;
          // тариф или отзыв чужого сервиса (кино, оператор связи) конкурентом не считается: название должно быть в тексте или в адресе
          const hay = normQ(`${it.title} ${it.snippet} ${it.link}`).replace(/\s+/g, '');
          if (nmKey.length >= 4 && !hay.includes(nmKey)) continue;
          if (seen.has(key) || traces.length >= 18) continue;
          seen.add(key); traces.push({ ...it, idx: base.length + traces.length, competitor: jobs[i].c, kind: jobs[i].kind });
        }
      });
      report.deep_meta = { attempts: (meta.attempts || 0) + 1, last_at: Date.now() };
      if (traces.length < 4) {
        await patch(report);
        return res.status(200).json({ ok: false, reason: 'no_data', message: 'Не нашлось достаточно данных о конкурентах. Разбор не списан, можно повторить позже.' });
      }
      report.deep = { ok: false, traces, collected_at: new Date().toISOString() };
      await patch(report);
      return res.status(200).json({ ok: true, step: 'collected', traces: traces.length });
    }

    // step === 'analyze'
    const traces = report.deep && Array.isArray(report.deep.traces) ? report.deep.traces : [];
    if (traces.length < 4) return res.status(409).json({ error: 'collect_first' });
    const dc2 = await dailyCap('intel:deep-llm', cap());
    if (!dc2.ok) return dc2.unavailable ? res.status(503).json({ error: 'guard_unavailable' }) : res.status(429).json({ error: 'daily_cap' });
    const all = base.concat(traces);
    const baseSig = SIGNAL_KEYS.map(k => { const g = (report.signals || {})[k] || {}; return `${k}: ${g.measured ? g.score : 'нет данных'}`; }).join(', ');
    const left = 45000 - (Date.now() - t0);
    if (left < 3000) return res.status(200).json({ ok: false, reason: 'too_slow', message: 'Сервер не успел. Разбор не списан, повторите.' });
    let analysis;
    try {
      analysis = await groq([
        { role: 'system', content: SYS_DEEP },
        { role: 'user', content: `${briefText({ product_name: brief.product_name || '', description: brief.description || '', category: brief.category, target_geo: brief.target_geo, target_city: brief.target_city, pains: brief.pains || [] })}\nМОДЕЛЬ ЦЕНЫ ВЛАДЕЛЬЦА: ${brief.price_model || '—'}\n\nИТОГ БАЗОВОГО АНАЛИЗА: ${report.summary || ''}\nСИГНАЛЫ: ${baseSig}\nКОНКУРЕНТЫ БАЗОВОГО ОТЧЁТА: ${JSON.stringify((report.competitors || []).map(c => ({ name: c.name, type: c.type, positioning: c.positioning, weakness: c.weakness })))}\n\nСЛЕДЫ (индекс = номер):\n${all.filter(s => !s.off_topic).map(s => `[${s.idx}] (${s.source}${s.competitor ? ', о конкуренте ' + s.competitor : ''}) ${s.title}\n    ${s.snippet}`).join('\n\n')}\n\nВерни JSON по схеме.` }
      ], DEEP_SCHEMA, 'intel_deep', 3500, Math.min(30000, left - 1500));
    } catch (e) {
      console.error('deep groq failed:', e.message);
      return res.status(502).json({ error: 'analyze_failed', detail: String(e.message) });
    }
    const deep = sanitizeDeep(analysis, all, report.competitors, brief.price_model);
    if (!deep.competitor_analysis.length || deep.next_steps.length < 3 || !deep.strategy.summary) {
      return res.status(200).json({ ok: false, reason: 'no_data', message: 'Модель не смогла построить разбор, который подтверждается найденными следами. Разбор не списан, можно повторить позже.' });
    }
    const dq2 = await deepQuota(id);   // повторная проверка: за время работы мог быть параллельный запуск
    if (dq2.remaining <= 0) return res.status(429).json({ error: 'deep_exhausted', deep: dq2 });
    if (dq2.day && dq2.day.remaining <= 0) return res.status(429).json({ error: 'deep_daily_limit', deep: dq2 });
    report.deep = { ok: true, at: new Date().toISOString(), traces, ...deep };
    const pr = await patch(report);
    if (!pr.ok) { console.error('deep save failed:', pr.status); return res.status(503).json({ error: 'migration_missing' }); }
    return res.status(200).json({ ok: true, run: { ...run, report }, deep: { ...dq2, used: dq2.used + 1, remaining: Math.max(0, dq2.remaining - 1), day: dq2.day ? dayInfo(dq2.day.limit, dq2.day.used + 1) : null } });
  }

  return res.status(404).json({ error: 'unknown action' });
}

// для автотестов чистых функций
export const _t = { topicStems, dirWord, isVoiceText, sanitize, painScore, kindOfLink, decorateSignals, evidenceOf, nextStepVerdict, summaryOf, finalizeReport, hostOf, PRICE_RE, ROUNDUP_RE, scoreOf, scoreRange, confidenceOf, verdictOf, quoteIn, topicStems, topicOverlap, painScore, isPraise, yandexSlot, dayStartIso, envLimit, sanitizeDeep, validatePlan, readBrief, hostSource, sanitize, geoLabel, CITIES };
