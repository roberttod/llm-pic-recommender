// Combine images from TWO different pages onto one blank page, no server.
// Recipe: visit A (warms cache) -> harvest URLs; visit B -> harvest URLs;
// go to about:blank -> recreate <img> from both sets (cache hits) -> all render.
import WebSocket from 'ws';

const WS_URL = 'ws://localhost:9222/devtools/page/1';
const PAGE_A = 'https://en.m.wikipedia.org/wiki/Cat';
const PAGE_B = 'https://en.m.wikipedia.org/wiki/Volcano';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Connect, do the iOS Target handshake, hand back an evalJS, then let caller close.
function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    let id = 0, targetId = null;
    const pending = new Map();
    const evalJS = (expression) =>
      new Promise((res, rej) => {
        const msgId = ++id;
        pending.set(msgId, { res, rej });
        const inner = JSON.stringify({ id: msgId, method: 'Runtime.evaluate', params: { expression, returnByValue: true } });
        ws.send(JSON.stringify({ id: ++id, method: 'Target.sendMessageToTarget', params: { targetId, message: inner } }));
      });
    ws.on('open', () => ws.send(JSON.stringify({ id: ++id, method: 'Target.setReady', params: {} })));
    ws.on('message', async (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.method === 'Target.targetCreated') {
        targetId = msg.params.targetInfo.targetId;
        try { await sendRaw('Runtime.enable'); } catch {}
        resolve({ evalJS, close: () => ws.close() });
      } else if (msg.method === 'Target.dispatchMessageFromTarget') {
        const inner = JSON.parse(msg.params.message);
        if (inner.id && pending.has(inner.id)) {
          const { res, rej } = pending.get(inner.id);
          pending.delete(inner.id);
          // Target-tunneled Runtime.evaluate nests as inner.result.result.value
          inner.error ? rej(new Error(JSON.stringify(inner.error))) : res(inner.result?.result?.value);
        }
      }
    });
    function sendRaw(method) {
      return new Promise((res, rej) => {
        const msgId = ++id; pending.set(msgId, { res, rej });
        const inner = JSON.stringify({ id: msgId, method, params: {} });
        ws.send(JSON.stringify({ id: ++id, method: 'Target.sendMessageToTarget', params: { targetId, message: inner } }));
      });
    }
    ws.on('error', reject);
    setTimeout(() => reject(new Error('connect timeout')), 12000);
  });
}

// Run one eval against a fresh connection (handles target recreation after nav).
async function once(expr) {
  const { evalJS, close } = await connect();
  try { return await evalJS(expr); } finally { close(); }
}

async function visitAndHarvest(url, n) {
  await once(`(window.location.href=${JSON.stringify(url)}, 'go')`);
  // wait for load + image decode
  for (let i = 0; i < 15; i++) {
    await sleep(2000);
    let status;
    try { status = await once(`JSON.stringify({u:location.href, ready:document.readyState, decoded:[...document.images].filter(i=>i.naturalWidth>200).length})`); }
    catch { continue; }
    if (!status || typeof status !== 'string') continue; // mid-navigation
    let s; try { s = JSON.parse(status); } catch { continue; }
    if (s.decoded >= n) { console.log(`  loaded, ${s.decoded} photos decoded`); break; }
  }
  let urls;
  for (let i = 0; i < 5; i++) {
    try { urls = await once(`JSON.stringify([...document.images].filter(i=>i.naturalWidth>200).slice(0,${n}).map(i=>i.src))`); }
    catch { await sleep(1000); continue; }
    if (typeof urls === 'string') break;
    await sleep(1000);
  }
  return JSON.parse(urls);
}

async function main() {
  console.log('visiting page A:', PAGE_A);
  const a = await visitAndHarvest(PAGE_A, 4);
  console.log('  harvested', a.length, 'urls from A');
  console.log('visiting page B:', PAGE_B);
  const b = await visitAndHarvest(PAGE_B, 4);
  console.log('  harvested', b.length, 'urls from B');

  const items = [
    ...a.map((src) => ({ src, tag: 'Cat' })),
    ...b.map((src) => ({ src, tag: 'Volcano' })),
  ];
  console.log(`assembling ${items.length} images (from 2 pages) on about:blank...`);
  await once(`(window.location.href='about:blank','go')`);
  await sleep(2500);
  const build = `(function(){
    document.body.style.cssText='margin:0;background:#111;font:15px -apple-system';
    var items=${JSON.stringify(items)};
    document.body.innerHTML='<h2 style="color:#fff;padding:12px">'+items.length+' images combined from 2 pages (Cat + Volcano)</h2>'+
      items.map(function(it){var c=it.tag==='Cat'?'#6cf':'#f96';
        return '<figure style="margin:0 0 12px;padding:0 12px"><figcaption style="color:'+c+';font-size:12px">'+it.tag+'</figcaption>'+
          '<img referrerpolicy="no-referrer" src="'+it.src+'" style="width:100%;border-radius:8px;border:3px solid '+c+'"></figure>';
      }).join('');
    return 'built';
  })()`;
  await once(build);
  await sleep(2000);
  const verify = await once(`JSON.stringify({total:document.images.length, rendered:[...document.images].filter(i=>i.naturalWidth>0).length})`);
  console.log('VERIFY on about:blank:', verify);
}

main().then(() => process.exit(0)).catch((e) => { console.error('ERR', e.message); process.exit(1); });
