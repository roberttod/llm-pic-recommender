// Ask DeepSeek-R1 for N URLs from its own memory for a topic, then check which resolve.
const OLLAMA = 'http://localhost:11434';
const MODEL = 'deepseek-r1:8b';
const TOPIC = process.argv[2] || 'chicken';
const N = Number(process.argv[3] || 30);
const UA = { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' };

async function r1(user, system) {
  const r = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, stream: false, options: { temperature: 0.6 },
      messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: user }] }),
  });
  const j = await r.json();
  return (j.message?.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}
function extractJSON(txt) { const m = txt.match(/\[[\s\S]*\]/); if (!m) throw new Error('no JSON array'); return JSON.parse(m[0]); }

async function check(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    // GET (many hosts reject HEAD); follow redirects.
    const r = await fetch(url, { headers: UA, redirect: 'follow', signal: ctrl.signal });
    return { url, ok: r.status < 400, status: r.status, final: r.url !== url ? r.url : '' };
  } catch (e) {
    return { url, ok: false, status: 0, err: e.cause?.code || e.name || e.message };
  } finally { clearTimeout(t); }
}

(async () => {
  console.log(`Asking R1 for ${N} URLs for "${TOPIC}"…`);
  const out = await r1(
    `List ${N} real, specific URLs where one can find many high-quality photos of "${TOPIC}" — image forums, photo-sharing galleries, hobbyist/breed communities, subreddits, stock photo sites, wikis. Prefer deep section/gallery URLs over bare homepages. Return ONLY a JSON array of ${N} URL strings.`,
    'You recall real websites from memory. Output only plausible real URLs you are fairly confident exist.'
  );
  let urls;
  try { urls = extractJSON(out); } catch (e) { console.log('PARSE FAIL. Raw:\n', out.slice(0, 800)); process.exit(1); }
  urls = [...new Set(urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)))];
  console.log(`R1 returned ${urls.length} unique URLs. Checking reachability…\n`);

  const results = await Promise.all(urls.map(check));
  const real = results.filter((r) => r.ok);
  for (const r of results.sort((a, b) => Number(b.ok) - Number(a.ok))) {
    const tag = r.ok ? `OK  ${r.status}` : `DEAD ${r.status || ''}${r.err ? '(' + r.err + ')' : ''}`;
    console.log(`${r.ok ? '✅' : '❌'} [${tag.padEnd(16)}] ${r.url}${r.final ? '  -> ' + r.final : ''}`);
  }
  console.log(`\n=== ${real.length}/${results.length} resolved (${Math.round(100 * real.length / results.length)}%) ===`);
})();
