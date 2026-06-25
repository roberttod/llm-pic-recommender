// Persistent learned index: query -> url -> score (images actually yielded).
// Repeat queries promote proven pages; related queries reuse history via R1.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data', 'seed-store.json');

export function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { return { urls: {} }; }
}
export function save(store) {
  fs.writeFileSync(FILE, JSON.stringify(store, null, 2));
}

// Record a browse outcome for (query, url): yield + http status + an optional
// "tip" on how to surface the best content there (kept as accumulated know-how).
export function record(store, query, url, images, status, tip) {
  const u = (store.urls[url] ||= { url, tries: 0, images: 0, status: 0, dead: false, tip: '', byQuery: {} });
  u.tries++; u.images += images; u.status = status;
  u.dead = status === 404 || status === 0 || status === 410;   // ENOTFOUND/404/gone -> blacklist
  if (tip && tip.trim()) u.tip = tip.trim();
  const q = (u.byQuery[query] ||= { tries: 0, images: 0 });
  q.tries++; q.images += images;
  return u;
}

// Score a URL for a query. Exact-query history dominates; global avg is the base.
export function scoreFor(store, url, query) {
  const u = store.urls[url]; if (!u || u.dead) return -1;
  const globalAvg = u.images / Math.max(1, u.tries);
  const q = u.byQuery[query];
  const exact = q ? (q.images / Math.max(1, q.tries)) * 3 : 0;   // strong boost for proven on this query
  const blockedBonus = (u.status === 401 || u.status === 403) ? 1 : 0; // phone may still load it
  return globalAvg + exact + blockedBonus;
}

// All known, non-dead URLs ranked for a query (best first).
export function rankedFor(store, query, limit = 30) {
  return Object.values(store.urls)
    .filter((u) => !u.dead)
    .map((u) => ({ url: u.url, score: scoreFor(store, u.url, query), tries: u.tries, images: u.images, tip: u.tip || '', queries: Object.keys(u.byQuery) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
