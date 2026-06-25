import * as S from './store.mjs';
import { runQuery } from './seeds.mjs';

const queries = process.argv.slice(2);
const plan = queries.length ? queries : ['chicken', 'chicken', 'farm animals'];

const store = S.load();
for (const q of plan) {
  console.log(`\n================ QUERY: "${q}" ================`);
  const res = await runQuery(store, q);
  console.log('crawled (images found host-side):');
  res.slice(0, 14).forEach((r) =>
    console.log(`  ${r.images ? '✅' : '❌'} imgs=${String(r.images).padStart(3)} [${String(r.status).padStart(3)}${r.err ? ' ' + r.err : ''}] ${r.url}`));
  console.log(`-- learned ranking for "${q}" (top, by score) --`);
  S.rankedFor(store, q, 8).forEach((k) =>
    console.log(`  score=${k.score.toFixed(1)} tries=${k.tries} imgs=${k.images} q=[${k.queries.join(',')}] ${k.url}`));
}
console.log('\nstore saved to data/seed-store.json');
