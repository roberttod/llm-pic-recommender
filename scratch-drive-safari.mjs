// Proof-of-control for modern iOS (12.2+): commands are tunneled through the Target domain.
import WebSocket from 'ws';

const WS_URL = process.argv[2] || 'ws://localhost:9222/devtools/page/1';
const ws = new WebSocket(WS_URL);

let id = 0;
let targetId = null;
const pending = new Map();

// Send a command INTO the page target (wrapped).
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const msgId = ++id;
    pending.set(msgId, { resolve, reject });
    const inner = JSON.stringify({ id: msgId, method, params });
    ws.send(JSON.stringify({
      id: ++id, // outer id (unused for correlation)
      method: 'Target.sendMessageToTarget',
      params: { targetId, message: inner },
    }));
  });
}

async function run() {
  await send('Runtime.enable');
  const evalJS = (expr) =>
    send('Runtime.evaluate', { expression: expr, returnByValue: true });

  const title = await evalJS('document.title');
  const url = await evalJS('location.href');
  const imgCount = await evalJS('document.images.length');
  const firstImgs = await evalJS('Array.from(document.images).slice(0,5).map(i => i.src)');

  console.log('title    :', title.result?.value);
  console.log('url      :', url.result?.value);
  console.log('img count:', imgCount.result?.value);
  console.log('first imgs:', firstImgs.result?.value);
  console.log('\n✅ Successfully executed JS in the live Safari page (via Target domain).');
  ws.close();
}

ws.on('open', () => {
  // Newer iOS needs the inspector flagged as ready before targets are emitted.
  ws.send(JSON.stringify({ id: ++id, method: 'Target.setReady', params: {} }));
});

ws.on('message', (data) => {
  const msg = JSON.parse(data.toString());

  // Target lifecycle (outer protocol)
  if (msg.method === 'Target.targetCreated') {
    targetId = msg.params.targetInfo.targetId;
    console.log('target created:', targetId);
    run().catch((e) => { console.error('ERR', e.message); ws.close(); });
    return;
  }
  if (msg.method === 'Target.dispatchMessageFromTarget') {
    const inner = JSON.parse(msg.params.message);
    if (inner.id && pending.has(inner.id)) {
      const { resolve, reject } = pending.get(inner.id);
      pending.delete(inner.id);
      inner.error ? reject(new Error(JSON.stringify(inner.error))) : resolve(inner.result);
    }
    return;
  }
});

ws.on('error', (e) => console.error('WS error:', e.message));

// Safety timeout
setTimeout(() => { console.error('timeout — no target/response'); ws.close(); }, 15000);
