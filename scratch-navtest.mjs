// Hypothesis test: if the device LOADS our own page (normal navigation),
// do remote + data-uri images decode? (vs failing when injected via inspector eval)
import http from 'http';
import WebSocket from 'ws';

const HOST_IP = '172.20.10.6';
const PORT = 8099;
const WS_URL = process.argv[2] || 'ws://localhost:9222/devtools/page/1';

// A visible 1x1-scaled red PNG (64-ish bytes) + an SVG data uri + a remote image.
const RED_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PAGE = `<!doctype html><html><head><meta name=viewport content="width=device-width,initial-scale=1"><title>NAVTEST</title></head>
<body style="margin:0;background:#102030;color:#fff;font:16px -apple-system">
<h2 style="padding:12px">navtest page (loaded as real navigation)</h2>
<div style="padding:12px">remote image:</div>
<img id=remote referrerpolicy=no-referrer style="width:200px;display:block;margin:0 12px" src="https://upload.wikimedia.org/wikipedia/commons/thumb/e/e7/Everest_North_Face_toward_Base_Camp_Tibet_Luca_Galuzzi_2006.jpg/330px-Everest_North_Face_toward_Base_Camp_Tibet_Luca_Galuzzi_2006.jpg">
<div style="padding:12px">data-uri image (red bar, stretched):</div>
<img id=datauri style="width:200px;height:40px;display:block;margin:0 12px" src="${RED_PNG}">
</body></html>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE);
});

// WebKit plumbing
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await send('Runtime.enable');
  await send('Page.enable').catch(() => {});
  const url = `http://${HOST_IP}:${PORT}/`;
  console.log('navigating device Safari to', url);
  await send('Page.navigate', { url });
  // Wait for load + image fetches.
  await sleep(6000);
  const res = await evalJS("JSON.stringify({title:document.title, remote:(()=>{const i=document.getElementById('remote');return i?{nw:i.naturalWidth,nh:i.naturalHeight,complete:i.complete}:'missing'})(), datauri:(()=>{const i=document.getElementById('datauri');return i?{nw:i.naturalWidth,complete:i.complete}:'missing'})()})");
  console.log('VERDICT:', res.result?.value, res.exceptionDetails ? JSON.stringify(res.exceptionDetails) : '');
  ws.close(); server.close(); process.exit(0);
}

server.listen(PORT, () => {
  console.log(`server on http://${HOST_IP}:${PORT}/`);
  ws = new WebSocket(WS_URL);
  ws.on('open', () => ws.send(JSON.stringify({ id: ++id, method: 'Target.setReady', params: {} })));
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    if (msg.method === 'Target.targetCreated') {
      targetId = msg.params.targetInfo.targetId;
      main().catch((e) => { console.error('ERR', e.message); ws.close(); server.close(); process.exit(1); });
    } else if (msg.method === 'Target.dispatchMessageFromTarget') {
      const inner = JSON.parse(msg.params.message);
      if (inner.id && pending.has(inner.id)) {
        const { resolve, reject } = pending.get(inner.id);
        pending.delete(inner.id);
        inner.error ? reject(new Error(JSON.stringify(inner.error))) : resolve(inner.result);
      }
    }
  });
  ws.on('error', (e) => { console.error('WS error:', e.message); server.close(); process.exit(1); });
});
let ws;
setTimeout(() => { console.error('timeout'); try{server.close()}catch{}; process.exit(1); }, 25000);
