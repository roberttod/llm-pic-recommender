// Connects to the Safari page and runs an arbitrary JS expression passed as argv[3].
import WebSocket from 'ws';

const WS_URL = process.argv[2] || 'ws://localhost:9222/devtools/page/1';
const EXPR = process.argv[3] || 'document.title';
const ws = new WebSocket(WS_URL);

let id = 0;
let targetId = null;
const pending = new Map();

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    const inner = JSON.stringify({ id: msgId, method, params });
    ws.send(JSON.stringify({ id: ++id, method: 'Target.sendMessageToTarget', params: { targetId, message: inner } }));
  });
}

async function run() {
  await send('Runtime.enable');
  const res = await send('Runtime.evaluate', { expression: EXPR, returnByValue: true });
  console.log('result:', JSON.stringify(res.result?.value));
  if (res.exceptionDetails) console.log('exception:', JSON.stringify(res.exceptionDetails));
  ws.close();
  process.exit(0);
}

ws.on('open', () => ws.send(JSON.stringify({ id: ++id, method: 'Target.setReady', params: {} })));
ws.on('message', (data) => {
  const msg = JSON.parse(data.toString());
  if (msg.method === 'Target.targetCreated') {
    targetId = msg.params.targetInfo.targetId;
    run().catch((e) => { console.error('ERR', e.message); ws.close(); process.exit(1); });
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
setTimeout(() => { console.error('timeout'); process.exit(1); }, 15000);
