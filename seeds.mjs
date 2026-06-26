// Seed selection + host-side scoring. R1 proposes URLs (using learned history),
// we fetch each and count real images = the yield score, then persist it.
import Anthropic from '@anthropic-ai/sdk';
import { rankedFor, record, save } from './store.mjs';

// Curation + seed URL-finding now run on Anthropic models instead of a local
// Ollama server. Both roles default to the most capable model; override per role
// via env if you want a cheaper model for the fast seed-finding pass.
const REASON_MODEL = process.env.REASON_MODEL || 'claude-opus-4-8';  // reasoning: curation
const FAST_MODEL = process.env.FAST_MODEL || 'claude-opus-4-8';      // fast: seed URL-finding
const anthropic = new Anthropic();  // reads ANTHROPIC_API_KEY from the environment
const UA = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' };
// Domains that reliably break the browse loop (login walls / heavy SPA / watermarked
// stock paywalls / anti-bot) — never use.
const BLOCKED = [
  /(^|\.)reddit\.com/i, /(^|\.)pinterest\./i,
  /shutterstock\./i, /gettyimages\./i, /istockphoto\./i, /dreamstime\./i,
  /alamy\./i, /123rf\./i, /depositphotos\./i, /stock\.adobe\./i,
  /(^|\.)facebook\./i, /(^|\.)instagram\./i, /(^|\.)x\.com/i, /(^|\.)twitter\./i,
];
const isBlocked = (u) => BLOCKED.some((re) => { try { return re.test(new URL(u).hostname); } catch { return false; } });

// One Messages API call per prompt. Adaptive thinking lets the model decide how
// much to reason about curation/seed-finding; we only read the final text blocks.
async function chat(model, user, system, timeoutMs = 90000) {
  const msg = await anthropic.messages.create({
    model,
    max_tokens: 4096,
    thinking: { type: 'adaptive' },
    ...(system ? { system } : {}),
    messages: [{ role: 'user', content: user }],
  }, { timeout: timeoutMs });
  return msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}
export const r1 = (user, system, timeoutMs) => chat(REASON_MODEL, user, system, timeoutMs);  // reasoning
export const fast = (user, system, timeoutMs) => chat(FAST_MODEL, user, system, timeoutMs);  // fast
export function extractJSON(txt) { const m = txt.match(/\[[\s\S]*\]/); if (!m) throw new Error('no JSON'); return JSON.parse(m[0]); }

const isJunk = (u) => /\.svg(\?|$)/i.test(u) || /sprite|icon|logo|avatar|favicon|spacer|pixel|1x1|blank|emoji/i.test(u);
function extractImageUrls(html, base) {
  const out = new Set();
  const add = (raw) => { try { const u = new URL(raw, base).href; if (/^https?:/i.test(u) && !isJunk(u)) out.add(u); } catch {} };
  let m;
  const og = /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::secure_url)?["'][^>]*content=["']([^"']+)/gi;
  while ((m = og.exec(html))) add(m[1]);
  for (const re of [/<img[^>]+src=["']([^"']+)["']/gi, /<img[^>]+data-src=["']([^"']+)["']/gi]) {
    while ((m = re.exec(html))) add(m[1]);
  }
  return [...out];
}

// Fetch a page host-side and count its real images (the yield score).
export async function countImages(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(url, { headers: UA, redirect: 'follow', signal: ctrl.signal });
    if (!r.ok) return { status: r.status, images: 0, urls: [] };
    const ct = r.headers.get('content-type') || '';
    if (/^image\//.test(ct)) return { status: r.status, images: 1, urls: [r.url] }; // direct image
    if (!/html/.test(ct)) return { status: r.status, images: 0, urls: [] };
    const html = await r.text();
    const urls = extractImageUrls(html, r.url);
    return { status: r.status, images: urls.length, urls };
  } catch (e) {
    return { status: 0, images: 0, urls: [], err: e.cause?.code || e.name };
  } finally { clearTimeout(t); }
}

// Propose pages to browse: known proven ones (with their learned tips) + fresh R1
// picks. Each item is {url, tip} where tip = how to surface the best images there.
export async function proposeUrls(store, query, n = 12) {
  // Only consider history that actually yielded images (0-yield URLs are noise).
  const useful = rankedFor(store, query, 30).filter((k) => k.images > 0);
  const hist = useful.length
    ? 'Pages that worked before (url — worked-for-queries — avg images/try — tip). Reuse ONLY if relevant to this query:\n' +
      useful.slice(0, 15).map((k) => `${k.url} — [${k.queries.join(', ')}] — ${(k.images / Math.max(1, k.tries)).toFixed(1)} — ${k.tip || '(no tip yet)'}`).join('\n')
    : '(no history yet)';
  let items = [];
  try {
    const out = await r1(
      `Find up to ${n} OLD-SCHOOL, simple image forums / photo galleries packed with photos of: "${query}".\n${hist}\n\nTarget classic, server-rendered sites that are mostly plain HTML with many <img> thumbnails and NO crazy JavaScript — e.g. phpBB / vBulletin hobby forums with a photo gallery or "post your pics" thread, Coppermine / Gallery2 photo galleries, pbase galleries, niche enthusiast community boards, and simple wiki category pages. These load fast and have no login wall or infinite scroll.\nExamples of the KIND of URL (for "dogs"; adapt to "${query}"):\n- https://commons.wikimedia.org/wiki/Category:Dogs\n- a phpBB/vBulletin dog forum's photo-gallery section or "post your dog photos" thread\n- a Coppermine/pbase dog photo gallery\nAVOID anything modern or JS-heavy: NO reddit, pinterest, instagram, twitter/x, facebook; NO stock-photo sites (shutterstock/getty/istock/etc.); NO infinite-scroll React/Vue apps.\nGive the DEEP gallery or thread URL (not the site homepage). For each, add a short "tip" on finding the best images there (e.g. "open the Gallery section", "sort by most viewed", "browse the sticky 'post your ${query}' thread").\nReturn ONLY a JSON array of objects: {"url":"...","tip":"..."}.`,
      'You recall REAL, old-school, low-JavaScript image forums and photo galleries (phpBB/vBulletin/Coppermine/pbase/wiki categories) rich in topic-relevant photos. Only output real domains/URLs — never placeholders, never reddit/pinterest/instagram/stock-photo sites. Prefer deep gallery/thread URLs over homepages.'
    );
    const arr = extractJSON(out);
    items = arr.map((x) => (typeof x === 'string' ? { url: x, tip: '' } : { url: x.url || x.URL || '', tip: x.tip || x.note || '' }))
      .filter((x) => /^https?:/i.test(x.url) && !isBlocked(x.url));
  } catch (e) { /* fall back to history only */ }
  // Force-reuse only pages PROVEN FOR THIS EXACT QUERY (not just globally high-scoring).
  // Cross-query reuse is left to R1's judgment via the history block above.
  const provenHere = useful.filter((k) => k.queries.includes(query));
  for (const k of provenHere.slice(0, 5).reverse()) if (!items.find((it) => it.url === k.url)) items.unshift({ url: k.url, tip: k.tip || '' });
  const seen = new Set();
  return items.filter((it) => !seen.has(it.url) && seen.add(it.url)).slice(0, n + 5);
}

// Fallback discovery: when we know no live pages, search the web for old-school
// forums/galleries and return their URLs to browse (we scrape them ourselves).
// (Google blocks server-side scraping, so we use DuckDuckGo's HTML endpoint.)
export async function webDiscover(query, n = 8) {
  const seen = new Set(), out = [];
  const pushUrl = (raw) => {
    let u = raw;
    const mm = raw.match(/[?&]uddg=([^&]+)/);            // DDG redirect wrapper
    if (mm) u = decodeURIComponent(mm[1]);
    if (u.startsWith('//')) u = 'https:' + u;
    try {
      const h = new URL(u).hostname;
      if (/^https?:/i.test(u) && !isBlocked(u) && !/duckduckgo\./i.test(h) && !seen.has(h)) {
        seen.add(h); out.push(u);
      }
    } catch {}
  };
  // DuckDuckGo's HTML endpoint requires a POST (GET returns an anti-bot stub).
  for (const endpoint of ['https://html.duckduckgo.com/html/', 'https://lite.duckduckgo.com/lite/']) {
    if (out.length >= n) break;
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { ...UA, 'content-type': 'application/x-www-form-urlencoded' },
        // kp=1 turns on DuckDuckGo's strict SafeSearch so the surfaced pages stay
        // safe-for-work regardless of what the user typed in the search input.
        body: 'q=' + encodeURIComponent(query + ' photo gallery forum') + '&kp=1',
      });
      const html = await r.text();
      let m;
      const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"/gi;
      while ((m = re.exec(html))) pushUrl(m[1]);
      if (out.length < n) { // lite layout: plain result links
        const re2 = /<a[^>]+href="((?:\/\/duckduckgo\.com\/l\/\?uddg=|https?:\/\/)[^"]+)"[^>]*>/gi;
        while ((m = re2.exec(html))) pushUrl(m[1]);
      }
    } catch {}
  }
  return out.slice(0, n).map((url) => ({ url, tip: 'found via web search — open its gallery/photo section' }));
}

// "Jump between forums": from each discovered page, follow promising links (its own
// gallery/photo sections and other linked boards) to enrich the seed set. Host-side
// link-following works because old-school forums are plain HTML.
export async function expandSeeds(items, cap = 12, follow = 4) {
  const out = [...items];
  const seen = new Set(items.map((i) => i.url));
  const linkRe = /<a[^>]+href="([^"#]+)"[^>]*>([^<]{0,70})/gi;
  const interesting = /galler|photo|album|image|media|pics|picture|board|forum|thread|topic|index/i;
  for (const it of items.slice(0, follow)) {
    if (out.length >= cap) break;
    try {
      const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 8000);
      const r = await fetch(it.url, { headers: UA, redirect: 'follow', signal: ctrl.signal }).finally(() => clearTimeout(t));
      if (!r.ok || !/html/.test(r.headers.get('content-type') || '')) continue;
      const html = await r.text();
      let m;
      while ((m = linkRe.exec(html)) && out.length < cap) {
        const href = m[1], label = m[2] || '';
        if (!interesting.test(href + ' ' + label)) continue;
        try {
          const u = new URL(href, r.url).href;
          if (/^https?:/i.test(u) && !isBlocked(u) && !seen.has(u)) {
            seen.add(u);
            out.push({ url: u, tip: `followed a link from ${new URL(it.url).hostname}` });
          }
        } catch {}
      }
    } catch {}
  }
  return out.slice(0, cap);
}

// Full seed pass: propose -> crawl/score -> persist. Returns scored results + image pool.
export async function runQuery(store, query) {
  const cands = await proposeUrls(store, query);
  const results = [];
  await Promise.all(cands.map(async ({ url, tip }) => {
    const c = await countImages(url);
    record(store, query, url, c.images, c.status, tip);
    results.push({ url, tip, ...c });
  }));
  save(store);
  results.sort((a, b) => b.images - a.images);
  return results;
}
