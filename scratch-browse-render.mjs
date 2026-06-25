// PROOF: host-side "browse other places" → render here, no iframes.
// 1) Host fetches an external page (no CORS), extracts image URLs.
// 2) Host downloads a few images, base64-encodes them.
// 3) Injects them as data: URIs into the live Safari tab via the inspector channel.
import WebSocket from 'ws';

const WS_URL = process.argv[2] || 'ws://localhost:9222/devtools/page/1';

// --- Source pages to "browse" (host-side, no framing/CORS limits) ---
const SOURCES = [
  'https://en.wikipedia.org/wiki/Cat',
  'https://en.wikipedia.org/wiki/Mountain',
];

function extractImageUrls(html, baseUrl) {
  const urls = new Set();
  const re = /<img[^>]+src=["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    try { urls.add(new URL(m[1], baseUrl).href); } catch {}
  }
  return [...urls];
}

async function fetchText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  return r.text();
}

async function fetchAsDataUri(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const type = r.headers.get('content-type') || 'image/jpeg';
  const buf = Buffer.from(await r.arrayBuffer());
  return `data:${type};base64,${buf.toString('base64')}`;
}

// --- WebKit inspector plumbing (Target-tunneled) ---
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

  // 1) Browse + scrape host-side
  const candidates = [];
  for (const src of SOURCES) {
    const html = await fetchText(src);
    const imgs = extractImageUrls(html, src)
      .filter((u) => /\.(jpe?g|png|svg)/i.test(u))
      .filter((u) => /upload\.wikimedia\.org/.test(u)); // real content images
    console.log(`browsed ${src} → ${imgs.length} image urls`);
    candidates.push(...imgs.slice(0, 2));
  }
  console.log('picked candidates:', candidates);

  // 2) Download → data URIs (host fetches bytes; dodges hotlink/CORS entirely)
  const dataUris = [];
  for (const u of candidates) {
    try { dataUris.push(await fetchAsDataUri(u)); }
    catch (e) { console.log('skip', u, e.message); }
  }
  console.log(`downloaded ${dataUris.length} images as data URIs`);

  // 3) Render here: inject an overlay strip into the Safari page
  const inject = `(() => {
    document.documentElement.style.removeProperty('background');
    if (document.body) document.body.style.removeProperty('background');
    let bar = document.getElementById('__rec_overlay');
    if (bar) bar.remove();
    bar = document.createElement('div');
    bar.id = '__rec_overlay';
    bar.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:rgba(0,0,0,.85);padding:10px;display:flex;gap:10px;overflow-x:auto;';
    const imgs = ${JSON.stringify(dataUris)};
    bar.innerHTML = '<div style="color:#fff;font:14px -apple-system;align-self:center">Surfaced (' + imgs.length + '):</div>' +
      imgs.map(s => '<img src="'+s+'" style="height:120px;border-radius:8px;flex:0 0 auto">').join('');
    document.body.appendChild(bar);
    return 'injected ' + imgs.length + ' images';
  })()`;
  const res = await evalJS(inject);
  console.log('inject result:', res.result?.value, res.exceptionDetails ? JSON.stringify(res.exceptionDetails) : '');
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
setTimeout(() => { console.error('timeout'); process.exit(1); }, 30000);
