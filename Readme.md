# LLM Image Recommender v2

Type a prompt on an iPhone; the system browses image-rich web pages in the background,
builds its own searchable index, curates the best images with a **local LLM
(DeepSeek-R1)**, and surfaces a curated few — all rendered on the phone, with **no
server and no app install**. It drives Safari over Apple's Web Inspector protocol via
`ios-webkit-debug-proxy`.

## How it works

```
phone (Safari)  ──Web Inspector WS──  ios_webkit_debug_proxy :9222  ──  Node host (app.mjs)
                                                                          │
   prompt ─▶ seed discovery ─▶ browse pages (warm cache) ─▶ index ─▶ R1 curate ─▶ reveal
```

1. **Prompt** — entered in an injected on-page UI (or `data/prompt.txt` for headless driving).
2. **Seed discovery** (`seeds.mjs`) — DeepSeek-R1 proposes old-school, low-JS forum/gallery
   URLs, merged with a DuckDuckGo web search (HTML endpoint, **POST**) and link-hopping into
   each forum's gallery/`/media/` sections. Candidates are host-checked to drop dead/empty pages.
3. **Browse + index** (`app.mjs`) — the phone navigates to each surviving page. This **warms
   WebKit's shared cache** with the images and we scrape `{src, alt}` into an index. Each page is
   hard-time-boxed so a slow page can't stall the run.
4. **Curate** — DeepSeek-R1 ranks the index against the prompt (capped + timed out, with a
   keyword fallback).
5. **Reveal** — on a fresh `about:blank`, the chosen images are recreated as `<img>` and fade in.
   They render because their URLs are **cache hits** (see findings below).

A persistent **learned index** (`store.mjs` → `data/seed-store.json`) records, per URL:
image yield, the queries it worked for, and an R1 "how to find the best content here" tip.
Proven pages get reused on repeat queries; related queries reuse history via R1.

## Key findings (the constraints this design is built around)

- **iOS Safari only renders images that are part of a page it actually *loaded*.** Images
  inserted via the inspector's `Runtime.evaluate` into a foreign page (or `about:blank`)
  **never decode** (`naturalWidth: 0`) — and top-level `data:` navigation is blocked.
- **WebKit's resource cache survives navigation.** So we *load* pages to cache images, then
  recreate them from cache on a blank page — this is the whole no-server trick.
- **Cross-origin `<img>` render fine** (display doesn't need CORS); URL-only, no re-hosting.
- **The single long-lived inspector WS goes stale during long LLM steps** → reconnect fresh
  before the reveal. The phone must stay **unlocked with Safari foreground**.

## Requirements

- macOS, an iPhone connected & paired (`brew install libimobiledevice ios-webkit-debug-proxy`)
- iPhone: **Settings → Safari → Advanced → Web Inspector = ON**, one Safari tab open, screen unlocked
- [Ollama](https://ollama.com) with `deepseek-r1:8b` pulled (`ollama pull deepseek-r1:8b`)
- Node 20+

## Run

```bash
ios_webkit_debug_proxy -c null:9221,:9222-9322 &   # expose the device
ollama serve &                                     # local LLM
npm install
npm start                                           # mounts UI on the foreground tab
```

Then type a prompt on the phone, or drive headlessly: `echo "ducks" > data/prompt.txt`.

## Files

- `app.mjs` — orchestrator: inspector client (auto-reconnect), UI, browse/index/reveal loop
- `seeds.mjs` — R1 + web-search seed discovery, forum link-hopping, host-side image counting
- `store.mjs` — persistent learned index (query → url → score + tips)
- `scratch-*.mjs`, `combine2.mjs`, `server.mjs` — experiments from building this up
