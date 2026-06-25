// Prompt-driven image surfacer that builds its OWN index by browsing multiple
// individual content pages (not an image-search grid). Fully client-side via the
// WebKit inspector: phone visits each page (hidden behind our UI), we scrape
// {imageURL, alt, sourceTitle} into an index, rank against the prompt, and the
// best images (already cache-warmed by the visits) fade in one by one.
import WebSocket from 'ws';
import fs from 'fs';
import * as store from './store.mjs';
import { r1, extractJSON, proposeUrls, countImages, webDiscover, expandSeeds } from './seeds.mjs';

const WS_URL = process.env.WS || 'ws://localhost:9222/devtools/page/1';
const SEED_COUNT = 5;        // how many individual pages to browse per prompt
const SHOW = 12;             // how many images to surface
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };

// Seeds: R1 proposes URLs (reusing proven pages from the learned store), then we
// host-check to drop genuinely-dead links before spending a phone visit. The real
// image-yield SCORE comes later from the phone browse, not this check.
// Host-check candidates and PRE-FILTER so the phone never visits empty/stuck pages.
// Old-school low-JS forums expose their images in raw HTML, so the host-side count
// predicts phone yield. Keep image-rich pages + bot-blocked ones (phone may work);
// drop dead links and empty 200s (those are the pages that "get stuck").
async function validate(db, q, cands) {
  const checked = await Promise.all(cands.map(async ({ url, tip }) => ({ url, tip, c: await countImages(url) })));
  const seeds = [];
  for (const { url, tip, c } of checked) {
    const botBlocked = [202, 401, 403, 429].includes(c.status); // host blocked, phone might load
    const dead = c.status === 404 || c.status === 410 || c.status === 0;
    const empty = c.status === 200 && c.images < 3;             // loads but has ~no images
    if (dead || empty) { store.record(db, q, url, c.images || 0, c.status, ''); continue; }
    seeds.push({ title: hostOf(url), url, status: c.status, tip, hostImages: botBlocked ? 5 : c.images });
  }
  // browse the richest pages first
  seeds.sort((a, b) => b.hostImages - a.hostImages);
  return seeds;
}

async function getSeeds(db, q, setStatus = () => {}) {
  // 1) If the learned index already has enough proven pages for THIS query, reuse them
  //    instead of searching again (faster, and uses what it has learned).
  const proven = store.rankedFor(db, q, 30).filter((k) => k.queries.includes(q) && (k.images / Math.max(1, k.tries)) >= 5);
  if (proven.length >= 3) {
    setStatus('using your saved best pages…');
    console.log(`  reusing ${Math.min(proven.length, SEED_COUNT)} proven pages from index (no new search)`);
    return proven.slice(0, SEED_COUNT).map((k) => ({ title: hostOf(k.url), url: k.url, status: 200, tip: k.tip || '' }));
  }
  // 2) Gather candidates from BOTH web-search discovery (reliable real forums, then hop
  //    into their galleries) AND R1 (variety / history reuse). Web results go first.
  setStatus('searching the web for forums…');
  const [webCands, r1Cands] = await Promise.all([
    webDiscover(q, SEED_COUNT).then((d) => expandSeeds(d, SEED_COUNT + 6)).catch(() => []),
    proposeUrls(db, q, SEED_COUNT).catch(() => []),
  ]);
  const seen = new Set();
  const merged = [...webCands, ...r1Cands].filter((it) => it && it.url && !seen.has(it.url) && seen.add(it.url));
  // Prefer actual gallery/media/photo pages over forum landing pages (thread lists).
  const galleryish = (u) => /galler|\/media|\/photo|\/album|\/pics|picture|attachment|\/image/i.test(u);
  merged.sort((a, b) => (galleryish(b.url) ? 1 : 0) - (galleryish(a.url) ? 1 : 0));
  // One page per host (gallery-first sort means we keep the best URL per site).
  const perHost = new Set();
  const unique = merged.filter((it) => { const h = hostOf(it.url); if (perHost.has(h)) return false; perHost.add(h); return true; });
  setStatus('checking pages…');
  const seeds = await validate(db, q, unique);
  return seeds.slice(0, SEED_COUNT);
}

// The descriptive original filename is embedded in every Wikimedia thumb URL:
//   …/thumb/a/ab/Show_jumping_at_Hickstead.jpg/330px-…  -> "Show jumping at Hickstead"
function nameFromUrl(src) {
  try {
    const parts = decodeURIComponent(src).split('/');
    const t = parts.indexOf('thumb');
    const file = (t >= 0 && parts.length > t + 3) ? parts[t + 3] : parts[parts.length - 1];
    return file.replace(/\.(jpe?g|png|gif|svg|webp)$/i, '').replace(/[_-]+/g, ' ').trim();
  } catch { return ''; }
}
// A human description for each image = caption (alt) + filename, for R1 to judge.
const describe = (e) => [e.alt, nameFromUrl(e.src)].filter(Boolean).join(' — ').slice(0, 120) || '(untitled)';

// Ranking: R1 reads each image's description + source and ORDERS them; we take the top.
async function rankIndex(index, q) {
  const seen = new Set(), all = [];
  for (const e of index) { if (e.src && !seen.has(e.src)) { seen.add(e.src); all.push(e); } }
  if (!all.length) return [];
  const items = all.slice(0, 16); // cap what R1 reasons over (keeps curation fast)
  try {
    const listing = items.map((e, i) => `${i}: ${describe(e)} [source: ${e.title}]`).join('\n');
    const out = await r1(
      `User wants images of: "${q}".\nCandidate images (id: description [source article]):\n${listing}\n\nOrder the ids from most to least relevant to the request. INCLUDE every image that plausibly shows the subject. Only exclude clear non-photos (logos, icons, flags, coats of arms, maps, charts, diagrams) and clearly unrelated subjects. Aim to return at least ${Math.min(SHOW, items.length)} ids if available.\nReturn ONLY a JSON array of ids, best first.`,
      'You curate images for a user by reading their descriptions and source titles. Be inclusive of on-topic photos; only drop obvious non-photographic or unrelated items.',
      45000
    );
    const ids = extractJSON(out).map(Number).filter((n) => Number.isInteger(n));
    const picked = ids.map((i) => items[i]).filter(Boolean);
    if (picked.length) { console.log('  R1 ordered', picked.length, 'of', items.length); return picked.slice(0, SHOW); }
  } catch (e) { console.log('  R1 rank fallback:', e.message); }
  // fallback: keyword scoring over description + source (over the full set)
  const words = q.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const scored = all.map((e) => {
    const hay = (describe(e) + ' ' + (e.title || '')).toLowerCase();
    let s = 0; for (const w of words) if (hay.includes(w)) s += 1;
    return { ...e, score: s };
  });
  const m = scored.filter((e) => e.score > 0).sort((a, b) => b.score - a.score);
  return (m.length ? m : scored).slice(0, SHOW);
}

// Probe a page for whether it's the foreground tab (iOS marks background tabs hidden).
function probeVisible(wsUrl) {
  return new Promise((resolve) => {
    const ws = new WebSocket(wsUrl); let id = 0, tid = null, done = false;
    const fin = (v) => { if (!done) { done = true; try { ws.close(); } catch {} resolve(v); } };
    ws.on('open', () => ws.send(JSON.stringify({ id: ++id, method: 'Target.setReady', params: {} })));
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.method === 'Target.targetCreated') {
        tid = m.params.targetInfo.targetId;
        ws.send(JSON.stringify({ id: ++id, method: 'Target.sendMessageToTarget', params: { targetId: tid, message: JSON.stringify({ id: 99, method: 'Runtime.evaluate', params: { expression: 'document.visibilityState', returnByValue: true } }) } }));
      } else if (m.method === 'Target.dispatchMessageFromTarget') {
        const inner = JSON.parse(m.params.message);
        if (inner.id === 99) fin(inner.result?.result?.value === 'visible');
      }
    });
    ws.on('error', () => fin(false));
    setTimeout(() => fin(false), 4000);
  });
}
// Candidate Safari tabs to try, foreground-first. Excludes app webviews (Gmail etc.).
// The inspector lists stale/closed tabs, so we return an ordered list and let the
// caller try each until one actually mounts.
async function listCandidates() {
  try {
    const list = await (await fetch('http://localhost:9222/json')).json();
    const pages = list.filter((p) => p.webSocketDebuggerUrl
      && /^(https?:|about:)/.test(p.url || 'about:blank') && !/\.app\//.test(p.url || ''));
    const withVis = await Promise.all(pages.map(async (p) => ({ url: p.webSocketDebuggerUrl, vis: await probeVisible(p.webSocketDebuggerUrl).catch(() => false) })));
    withVis.sort((a, b) => (b.vis ? 1 : 0) - (a.vis ? 1 : 0)); // visible tabs first
    return withVis.map((x) => x.url);
  } catch { return [WS_URL]; }
}

// ---- persistent inspector client: tracks targets across navigation AND
//      auto-reconnects the WebSocket (the device drops idle/long-lived sockets). ----
function makeClient(wsUrl = WS_URL) {
  let ws, id = 0, targetId = null, closed = false, openResolve;
  const pending = new Map(); const targetWaiters = [];
  const opened = new Promise((r) => { openResolve = r; });
  const wsReady = () => ws && ws.readyState === 1;
  const sendSetReady = () => { try { if (wsReady()) ws.send(JSON.stringify({ id: ++id, method: 'Target.setReady', params: {} })); } catch {} };

  function connect() {
    ws = new WebSocket(wsUrl);
    ws.on('open', () => { openResolve(); sendSetReady(); });
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.method === 'Target.targetCreated') { targetId = msg.params.targetInfo.targetId; while (targetWaiters.length) targetWaiters.shift()(); }
      else if (msg.method === 'Target.targetDestroyed') { targetId = null; }
      else if (msg.method === 'Target.dispatchMessageFromTarget') {
        const inner = JSON.parse(msg.params.message);
        if (inner.id && pending.has(inner.id)) { const { res, rej } = pending.get(inner.id); pending.delete(inner.id);
          inner.error ? rej(new Error(JSON.stringify(inner.error))) : res(inner.result?.result?.value); }
      }
    });
    ws.on('close', () => { targetId = null; if (!closed) setTimeout(connect, 600); }); // reconnect
    ws.on('error', () => {}); // 'close' follows; reconnect handles it
  }

  function waitForTarget() {
    if (targetId) return Promise.resolve();
    return new Promise((resolve) => {
      targetWaiters.push(resolve);
      sendSetReady();
      const nudge = setInterval(() => { if (targetId) clearInterval(nudge); else sendSetReady(); }, 600);
      setTimeout(() => clearInterval(nudge), 8000);
    });
  }
  function rawEval(expression) {
    return new Promise((res, rej) => {
      if (!wsReady()) { rej(new Error('ws down')); return; }
      const msgId = ++id; pending.set(msgId, { res, rej });
      const inner = JSON.stringify({ id: msgId, method: 'Runtime.evaluate', params: { expression, returnByValue: true } });
      try { ws.send(JSON.stringify({ id: ++id, method: 'Target.sendMessageToTarget', params: { targetId, message: inner } })); }
      catch (e) { pending.delete(msgId); rej(e); return; }
      setTimeout(() => { if (pending.has(msgId)) { pending.delete(msgId); rej(new Error('timeout')); } }, 2000);
    });
  }
  async function evalJS(expression, retries = 8) {
    for (let i = 0; i <= retries; i++) {
      if (!targetId || !wsReady()) await Promise.race([waitForTarget(), sleep(2000)]);
      if (!targetId || !wsReady()) { sendSetReady(); await sleep(500); continue; }
      try { return await rawEval(expression); }
      catch {
        // A stale half-open socket won't fire 'close', so reconnect never triggers and
        // every eval times out. Force-recycle it after a couple failures.
        if (i >= 2) { try { ws.terminate(); } catch {} }
        sendSetReady(); await sleep(500);
      }
    }
    throw new Error('evalJS failed');
  }
  connect();
  return { evalJS, opened, waitReady: waitForTarget, close: () => { closed = true; try { ws.close(); } catch {} } };
}

// ---- in-page UI ----
function mountUIExpr(q, status) {
  return `(function(){
    var old=document.getElementById('__app'); if(old) old.remove();
    var app=document.createElement('div'); app.id='__app';
    app.style.cssText='position:fixed;inset:0;z-index:2147483647;background:#0b0b0f;color:#fff;font:16px -apple-system,system-ui,sans-serif;display:flex;flex-direction:column';
    app.innerHTML=
      '<div style="padding:14px 14px 10px;display:flex;gap:8px">'
      +'<input id="__q" placeholder="what do you want to see?" value="'+${JSON.stringify(q)}.replace(/"/g,"&quot;")+'" autocapitalize=off autocorrect=off '
      +'style="flex:1;background:#16161c;border:1px solid #2a2a35;border-radius:12px;color:#fff;padding:13px 14px;font-size:16px;outline:none">'
      +'<button id="__gobtn" style="background:#3b82f6;border:0;border-radius:12px;color:#fff;padding:0 20px;font-size:16px;font-weight:600">Go</button>'
      +'</div>'
      +'<div id="__status" style="padding:0 16px 8px;color:#7a7a88;font-size:13px;min-height:16px">'+${JSON.stringify(status)}+'</div>'
      +'<div id="__grid" style="flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:8px 10px 24px;display:grid;grid-template-columns:1fr 1fr;gap:10px;align-content:start"></div>';
    document.body.appendChild(app);
    window.__go=false; window.__qval='';
    function submit(){var v=document.getElementById('__q').value.trim(); if(!v) return; window.__qval=v; window.__go=true;
      document.getElementById('__status').textContent='thinking…'; document.getElementById('__q').blur();}
    document.getElementById('__gobtn').onclick=submit;
    document.getElementById('__q').addEventListener('keydown',function(e){if(e.key==='Enter')submit();});
    return 'mounted';
  })()`;
}
const statusExpr = (t) => `(function(){var s=document.getElementById('__status'); if(s)s.textContent=${JSON.stringify(t)}; return !!s;})()`;
// Keep the inspector connection/target warm during long LLM steps (seeding/curation),
// otherwise the idle WS goes stale and the next eval fails.
async function withHeartbeat(c, fn) {
  const hb = setInterval(() => { c.evalJS('1').catch(() => {}); }, 4000);
  try { return await fn(); } finally { clearInterval(hb); }
}
// General harvest: any decoded image of reasonable size, from any origin.
const harvestExpr = () => `JSON.stringify([...new Set([...document.images]
  .filter(i=>i.naturalWidth>=120 && i.naturalHeight>=90 && /^https?:/.test(i.currentSrc||i.src) && !/\\.svg(\\?|$)/i.test(i.currentSrc||i.src))
  .map(i=>JSON.stringify({src:i.currentSrc||i.src, alt:(i.alt||'').slice(0,140)})))].map(s=>JSON.parse(s)))`;
function revealExpr(items) {
  return `(function(){
    var items=${JSON.stringify(items)};
    var grid=document.getElementById('__grid'); if(!grid) return 'nogrid';
    grid.innerHTML='';
    items.forEach(function(it,i){
      var im=document.createElement('img'); im.referrerPolicy='no-referrer'; im.src=it.src; im.title=it.title||'';
      im.style.cssText='width:100%;border-radius:12px;display:block;background:#16161c;opacity:0;transform:translateY(8px) scale(.98);transition:opacity .55s ease,transform .55s ease';
      grid.appendChild(im);
      setTimeout(function(){im.style.opacity=1; im.style.transform='none';}, 140*i+120);
    });
    var s=document.getElementById('__status'); if(s) s.textContent=items.length+' results';
    return 'revealed '+items.length;
  })()`;
}

async function main() {
  const db = store.load();
  // Try each candidate tab (foreground-first) until the UI actually mounts.
  let c, mountedWs;
  for (;;) {
    const candidates = process.env.WS ? [process.env.WS] : await listCandidates();
    for (const wsUrl of candidates) {
      let cc;
      try {
        cc = makeClient(wsUrl);
        await cc.opened;
        await Promise.race([cc.waitReady(), sleep(3000)]);
        await cc.evalJS("location.href='about:blank'"); await sleep(900);
        await cc.evalJS(mountUIExpr('', 'type something and tap Go'));
        const ok = await cc.evalJS("!!document.getElementById('__app')");
        if (ok) { c = cc; mountedWs = wsUrl; console.log('UI ready on', wsUrl, '— waiting for prompts…'); break; }
        cc.close();
      } catch { try { cc?.close(); } catch {} }
    }
    if (c) break;
    console.log('no mountable tab yet — retrying (keep one Safari tab in front)…');
    await sleep(2500);
  }
  // The long LLM steps leave the socket stale; reconnect fresh on demand (proven reliable).
  const freshen = async () => { try { c.close(); } catch {} c = makeClient(mountedWs); await c.opened; await Promise.race([c.waitReady(), sleep(2500)]); };

  while (true) {
    let q = null;
    for (;;) {
      try { q = await c.evalJS("(window.__go===true)?(window.__go=false,window.__qval):null"); } catch {}
      if (q) break;
      // also accept a prompt written to data/prompt.txt (for headless driving/testing)
      try { const f = fs.readFileSync('./data/prompt.txt', 'utf8').trim(); if (f) { fs.writeFileSync('./data/prompt.txt', ''); q = f; break; } } catch {}
      await sleep(700);
    }
    console.log('\nprompt:', q);
    try {

    // 1) pick pages to browse — R1 proposes (reusing the learned store), host-checked
    await c.evalJS(statusExpr('DeepSeek is finding forums (takes a moment)…')).catch(() => {});
    let seeds = [];
    const setStatus = (t) => c.evalJS(statusExpr(t)).catch(() => {});
    try { seeds = await withHeartbeat(c, () => getSeeds(db, q, setStatus)); } catch (e) { console.log('seed error', e.message); }
    console.log('seeds:', seeds.map((s) => s.title).join(' | ') || '(none)');
    if (!seeds.length) { await c.evalJS(statusExpr('no live pages found, try another prompt')); continue; }

    // 2) browse each page (hidden behind our UI), scrape into our index.
    //    Each seed is time-boxed so a slow/login-walled site can't freeze the run.
    const index = [];
    const SEED_BUDGET_MS = 8000;
    for (let s = 0; s < seeds.length; s++) {
      const seed = seeds[s];
      const tipBit = seed.tip ? ` (${seed.tip.slice(0, 40)})` : '';
      let got = [];
      // Browse one seed; HARD-capped by Promise.race so a hung page can never stall us.
      const browseOne = async () => {
        await c.evalJS("location.href=" + JSON.stringify(seed.url)).catch(() => {});
        for (let i = 0; i < 5; i++) { // re-cover ASAP so the user keeps seeing our UI
          await sleep(300);
          try { if (!(await c.evalJS("!!document.getElementById('__app')")))
            await c.evalJS(mountUIExpr(q, `browsing ${s + 1}/${seeds.length}: ${seed.title}${tipBit}…`)); } catch {}
        }
        let rounds = 0;
        while (got.length < 8) { // scroll + harvest; bail fast on weak pages
          try { await c.evalJS("window.scrollTo(0,document.body.scrollHeight)"); } catch {}
          await sleep(700);
          try { got = JSON.parse(await c.evalJS(harvestExpr()) || '[]'); } catch {}
          if (got.length < 3 && ++rounds >= 2) break; // bail fast on weak pages
        }
      };
      try {
        await Promise.race([browseOne(), new Promise((_, rej) => setTimeout(() => rej(new Error('budget')), SEED_BUDGET_MS))]);
      } catch { console.log(`  ${seed.title}: budget hit, moving on`); }
      got.forEach((g) => index.push({ ...g, title: seed.title }));
      // SCORE from the real phone browse; also persist R1's "how to find best content" tip
      store.record(db, q, seed.url, got.length, seed.status || 200, seed.tip);
      console.log(`  ${seed.title}: +${got.length} images${seed.tip ? '  tip="' + seed.tip + '"' : ''}`);
    }
    store.save(db);

    // 3) rank our own index against the prompt — DeepSeek-R1
    await c.evalJS(statusExpr('DeepSeek is curating ' + index.length + ' images…')).catch(() => {});
    const top = await withHeartbeat(c, () => rankIndex(index, q));
    console.log('surfacing', top.length, 'of', index.length, 'indexed images');

    // 4) reveal on a clean blank canvas (images already cached by the visits).
    //    Reconnect fresh first — the socket is stale after the long curation step.
    await freshen();
    await c.evalJS("location.href='about:blank'").catch(() => {});
    await sleep(900);
    await c.evalJS(mountUIExpr(q, top.length ? '' : 'no images found — try another prompt'));
    if (top.length) await c.evalJS(revealExpr(top));

    } catch (e) {
      console.error('prompt failed:', e.message);
      try { await c.evalJS("location.href='about:blank'"); await sleep(800); await c.evalJS(mountUIExpr(q, 'something went wrong — try again')); } catch {}
    }
  }
}

main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
