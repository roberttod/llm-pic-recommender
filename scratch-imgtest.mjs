import WebSocket from 'ws';
const WS_URL = process.argv[2] || 'ws://localhost:9222/devtools/page/1';
const ws = new WebSocket(WS_URL);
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

// Fetch one real HN-style image host-side as a data URI.
async function oneDataUri() {
  const url = 'https://blogs.nvidia.com/wp-content/uploads/2026/06/45CLiquidCooling.jpg';
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const type = r.headers.get('content-type') || 'image/jpeg';
  const buf = Buffer.from(await r.arrayBuffer());
  return { dataUri: `data:${type};base64,${buf.toString('base64')}`, size: buf.length, type };
}

async function main() {
  await send('Runtime.enable');
  const { dataUri, size, type } = await oneDataUri();
  console.log(`fetched image: ${type}, ${size} bytes, dataUri len ${dataUri.length}`);

  // Decode it inside the page, awaiting the promise so we get a real verdict.
  const expr = `(async () => {
    const img = new Image();
    img.src = ${JSON.stringify(dataUri)};
    try { await img.decode(); return 'DECODED ok ' + img.naturalWidth + 'x' + img.naturalHeight; }
    catch (e) { return 'DECODE FAILED: ' + (e && e.message); }
  })()`;
  const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  console.log('verdict:', res.result?.value, res.exceptionDetails ? JSON.stringify(res.exceptionDetails) : '');
  ws.close(); process.exit(0);
}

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
setTimeout(() => { console.error('timeout'); process.exit(1); }, 20000);
