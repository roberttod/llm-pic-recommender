// Crawl Hacker News story links host-side, gather 20 images, render as a list on the phone.
import WebSocket from 'ws';

const WS_URL = process.argv[2] || 'ws://localhost:9222/devtools/page/1';
const TARGET = 20;

const UA = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' };

async function fetchWithTimeout(url, ms = 8000, asBuffer = false) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { headers: UA, signal: ctrl.signal, redirect: 'follow' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    if (asBuffer) {
      const type = r.headers.get('content-type') || '';
      return { type, buf: Buffer.from(await r.arrayBuffer()) };
    }
    return r.text();
  } finally { clearTimeout(t); }
}

// Get external story links from the HN front page.
async function getStoryLinks() {
  const html = await fetchWithTimeout('https://news.ycombinator.com/');
  const links = new Set();
  const re = /<span class="titleline"><a href="([^"]+)"/gi;
  let m;
  while ((m = re.exec(html))) {
    const u = m[1];
    if (/^https?:\/\//i.test(u) && !/ycombinator\.com/.test(u)) links.add(u);
  }
  return [...links];
}

// Extract promising image URLs from a page's HTML.
function extractImages(html, baseUrl) {
  const out = [];
  const push = (raw) => {
    if (!raw) return;
    try {
      const u = new URL(raw, baseUrl).href;
      if (/^https?:/i.test(u)) out.push(u);
    } catch {}
  };
  // og:image / twitter:image — usually the best single image
  let m;
  const meta = /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::secure_url)?["'][^>]+content=["']([^"']+)["']/gi;
  while ((m = meta.exec(html))) push(m[1]);
  const metaRev = /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image|twitter:image)["']/gi;
  while ((m = metaRev.exec(html))) push(m[1]);
  // regular <img>
  const img = /<img[^>]+src=["']([^"']+)["']/gi;
  while ((m = img.exec(html))) push(m[1]);
  return out;
}

function looksJunk(u) {
  return /\.svg(\?|$)/i.test(u) ||
    /sprite|icon|logo|avatar|favicon|spacer|pixel|1x1|blank|tracking|badge|emoji/i.test(u) ||
    /\.(gif)(\?|$)/i.test(u);
}

async function collectImages() {
  const links = await getStoryLinks();
  console.log(`HN front page → ${links.length} external story links`);
  const images = [];
  const seen = new Set();

  for (const link of links) {
    if (images.length >= TARGET) break;
    let html;
    try { html = await fetchWithTimeout(link, 8000); }
    catch (e) { console.log(`  skip page ${link} (${e.message})`); continue; }

    const cands = extractImages(html, link).filter((u) => !looksJunk(u) && !seen.has(u));
    let gotFromThisPage = 0;
    for (const u of cands) {
      if (images.length >= TARGET || gotFromThisPage >= 3) break;
      seen.add(u);
      try {
        const { type, buf } = await fetchWithTimeout(u, 8000, true);
        if (!/^image\//.test(type)) continue;
        if (buf.length < 3000) continue; // skip tiny
        images.push({ src: u, from: link, dataUri: `data:${type};base64,${buf.toString('base64')}` });
        gotFromThisPage++;
        console.log(`  [${images.length}/${TARGET}] ${(buf.length/1024|0)}KB  ${u.slice(0,80)}`);
      } catch (e) { /* skip */ }
    }
  }
  return images;
}

// --- WebKit inspector plumbing ---
let id = 0, targetId = null;
const pending = new Map();
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    const inner = JSON.stringify({ id: msgId, method, params });
    ws.send(JSON.stringify({ id: ++id, method: 'Target.sendMessageToTarget', params: { targetId, message: inner } }));
  });
}
const evalJS = (expr) => send('Runtime.evaluate', { expression: expr, returnByValue: true });

async function main() {
  await send('Runtime.enable');
  const images = await collectImages();
  console.log(`\nCollected ${images.length} images. Rendering on phone...`);

  const payload = images.map((im) => ({ src: im.dataUri, from: im.from }));
  const inject = `(() => {
    document.documentElement.style.removeProperty('background');
    if (document.body) document.body.style.removeProperty('background');
    let el = document.getElementById('__rec_list');
    if (el) el.remove();
    el = document.createElement('div');
    el.id = '__rec_list';
    el.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#111;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:12px;font:15px -apple-system,sans-serif;';
    const items = ${JSON.stringify(payload)};
    el.innerHTML = '<div style="color:#fff;padding:8px 4px;font-weight:600;font-size:18px">' + items.length + ' images crawled from Hacker News links</div>' +
      items.map((it,i) => {
        let host=''; try { host = new URL(it.from).hostname; } catch(e){}
        return '<div style="margin:0 0 14px">' +
          '<div style="color:#888;font-size:12px;margin:0 0 4px">'+(i+1)+'. '+host+'</div>' +
          '<img src="'+it.src+'" style="width:100%;border-radius:10px;display:block">' +
          '</div>';
      }).join('');
    document.body.appendChild(el);
    el.scrollTop = 0;
    return 'rendered ' + items.length + ' images';
  })()`;
  const res = await evalJS(inject);
  console.log('inject:', res.result?.value, res.exceptionDetails ? JSON.stringify(res.exceptionDetails) : '');
  ws.close();
  process.exit(0);
}

const ws = new WebSocket(WS_URL);
ws.on('open', () => ws.send(JSON.stringify({ id: ++id, method: 'Target.setReady', params: {} })));
ws.on('message', (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.method === 'Target.targetCreated') {
    targetId = msg.params.targetInfo.targetId;
    main().catch((e) => { console.error('ERR', e.message); ws.close(); process.exit(1); });
  } else if (msg.method === 'Target.dispatchMessageFromTarget') {
    const inner = JSON.parse(msg.params.message);
    if (inner.id && pending.has(inner.id)) {
      const { resolve, reject } = pending.get(inner.id);
      pending.delete(inner.id);
      inner.error ? reject(new Error(JSON.stringify(inner.error))) : resolve(inner.result);
    }
  }
});
ws.on('error', (e) => { console.error('WS error:', e.message); process.exit(1); });
setTimeout(() => { console.error('overall timeout'); process.exit(1); }, 120000);
