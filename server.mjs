// Minimal recommender server: crawl Hacker News links host-side for image URLs,
// serve a page of <img src="remote-url"> (URL-only — image bytes go phone->origin directly).
import http from 'http';

const PORT = process.env.PORT || 8099;
const UA = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' };

async function fetchText(url, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers: UA, signal: ctrl.signal, redirect: 'follow' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } finally { clearTimeout(t); }
}

async function getStoryLinks() {
  const html = await fetchText('https://news.ycombinator.com/');
  const links = new Set();
  const re = /<span class="titleline"><a href="([^"]+)"/gi;
  let m;
  while ((m = re.exec(html))) {
    const u = m[1];
    if (/^https?:\/\//i.test(u) && !/ycombinator\.com/.test(u)) links.add(u);
  }
  return [...links];
}

function extractImages(html, baseUrl) {
  const out = [];
  const push = (raw) => {
    if (!raw) return;
    try { const u = new URL(raw, baseUrl).href; if (/^https:/i.test(u)) out.push(u); } catch {}
  };
  let m;
  // Prefer og:image / twitter:image (usually the page's hero image).
  const meta = /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::secure_url)?["'][^>]+content=["']([^"']+)["']/gi;
  while ((m = meta.exec(html))) push(m[1]);
  const metaRev = /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/gi;
  while ((m = metaRev.exec(html))) push(m[1]);
  const img = /<img[^>]+src=["']([^"']+)["']/gi;
  while ((m = img.exec(html))) push(m[1]);
  return out;
}

const looksJunk = (u) =>
  /\.svg(\?|$)/i.test(u) ||
  /sprite|icon|logo|avatar|favicon|spacer|pixel|1x1|blank|tracking|badge|emoji|gravatar/i.test(u);

async function crawl(target = 20) {
  const links = await getStoryLinks();
  const picks = [];
  const seen = new Set();
  for (const link of links) {
    if (picks.length >= target) break;
    let html;
    try { html = await fetchText(link); } catch { continue; }
    let host = ''; try { host = new URL(link).hostname.replace(/^www\./, ''); } catch {}
    let fromThis = 0;
    for (const u of extractImages(html, link)) {
      if (picks.length >= target || fromThis >= 2) break;
      if (looksJunk(u) || seen.has(u)) continue;
      seen.add(u);
      picks.push({ src: u, from: link, host });
      fromThis++;
    }
  }
  return picks;
}

function renderPage(picks) {
  const cards = picks.map((p, i) => `
    <figure style="margin:0 0 14px">
      <figcaption style="color:#888;font-size:12px;margin:0 0 4px">${i + 1}. ${p.host}</figcaption>
      <img src="${p.src}" referrerpolicy="no-referrer" loading="eager"
           style="width:100%;border-radius:10px;display:block;background:#222;min-height:60px"
           onerror="this.parentElement.style.opacity=.3;this.alt='(failed to load)'">
    </figure>`).join('');
  return `<!doctype html><html><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>HN image crawl</title></head>
    <body style="margin:0;background:#111;color:#fff;font:15px -apple-system,sans-serif;padding:12px">
      <h1 style="font-size:18px;margin:4px 0 14px">${picks.length} images crawled from Hacker News links</h1>
      ${cards}
    </body></html>`;
}

let cache = null;
const server = http.createServer(async (req, res) => {
  try {
    if (!cache || /refresh/.test(req.url)) {
      console.log('crawling...');
      cache = await crawl(20);
      console.log(`crawled ${cache.length} image urls`);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(renderPage(cache));
  } catch (e) {
    res.writeHead(500); res.end('error: ' + e.message);
  }
});
server.listen(PORT, () => console.log(`server on http://localhost:${PORT}/`));
