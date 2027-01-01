/* Offline copy of the reading site.
 *
 * Every edition of both series, and the photographs on it, is kept in this
 * browser's Cache Storage so the site opens and reads without a connection --
 * from the home-screen app or from a bookmark. Newest editions win: the copy is
 * filled newest-first until BUDGET is reached, and whatever does not fit (the
 * oldest days) is evicted. Sizes are measured from the bytes actually stored,
 * not guessed, and the ledger of what is stored lives beside the copy itself.
 *
 * Nothing here talks to anything but this site and the art host the pages
 * already load from. Bookmarks are untouched: they are in localStorage.
 *
 * Bump SHELL_VERSION when a file in SHELL_FILES changes shape in a way a stale
 * copy would break; edition pages and art survive the bump.
 */
"use strict";

const SHELL_VERSION = "v1";
const SHELL_CACHE = `newsmorning-shell-${SHELL_VERSION}`;
const PAGE_CACHE = "newsmorning-pages";
const ART_CACHE = "newsmorning-art";
const META_CACHE = "newsmorning-meta";

// Hard ceiling for everything this worker stores. The brief was "under
// 500 MB"; 450 leaves headroom for the browser's own bookkeeping. On a device
// whose quota is smaller, 80% of the quota is used instead.
const BUDGET_BYTES = 450 * 1024 * 1024;
const SYNC_EVERY_MS = 30 * 60 * 1000;
const SERIES_DIRS = ["", "data-science/"];

const ROOT = self.registration.scope; // always ends in "/"
const LEDGER_URL = ROOT + "__offline-ledger.json";

const SHELL_FILES = [
  "", "archive.html", "bookmarks.html", "manifest.webmanifest",
  "data-science/", "data-science/archive.html",
  "assets/edition.css", "assets/bookmarks.js", "assets/progress.js",
  "assets/globe.js", "assets/globe-land.js", "assets/offline.js",
  "assets/TwemojiCountryFlags.woff2",
  "favicon.ico", "icon-192.png", "apple-touch-icon.png",
].map((path) => ROOT + path);

const MANIFEST_FILES = SERIES_DIRS.map((dir) => ROOT + dir + "editions.json");

// ---------------------------------------------------------------- lifecycle

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // One by one rather than addAll, so a single missing file cannot stop the
    // worker from installing at all.
    await Promise.all(SHELL_FILES.map(async (url) => {
      try {
        const response = await fetch(url, { cache: "no-cache" });
        if (response.ok) await cache.put(url, response);
      } catch (_) { /* offline during install: filled in on the next sync */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE, PAGE_CACHE, ART_CACHE, META_CACHE]);
    for (const name of await caches.keys()) {
      if (name.startsWith("newsmorning-") && !keep.has(name)) await caches.delete(name);
    }
    await self.clients.claim();
    await sync(false);
  })());
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "sync") event.waitUntil(sync(Boolean(data.force)));
  if (data.type === "status") {
    event.waitUntil(readLedger().then((ledger) => {
      if (event.source) event.source.postMessage({ type: "offline-status", ...summary(ledger) });
    }));
  }
});

// -------------------------------------------------------------------- fetch

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);

  if (url.href.startsWith(ROOT)) {
    if (request.mode === "navigate" || url.pathname.endsWith(".html") || url.pathname.endsWith("/")) {
      event.respondWith(networkFirstPage(request));
    } else if (url.pathname.endsWith("editions.json")) {
      event.respondWith(networkFirst(request, SHELL_CACHE));
    } else {
      event.respondWith(staleWhileRevalidate(request));
    }
    return;
  }

  // Photographs and portraits live on another host. Serve the stored copy when
  // there is one; otherwise let the browser fetch as usual.
  if (request.destination === "image") {
    event.respondWith((async () => {
      const hit = await caches.match(request.url, { cacheName: ART_CACHE });
      return hit || fetch(request);
    })());
  }
});

async function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); });
  try { return await Promise.race([promise, timeout]); } finally { clearTimeout(timer); }
}

// Pages: the network when it answers (so a new edition shows up at once), the
// stored copy when it does not. A flaky connection gets four seconds before
// the stored copy is used instead.
async function networkFirstPage(request) {
  try {
    const response = await withTimeout(fetch(request), 4000);
    if (response.ok) refreshIfStored(request.url, response.clone());
    return response;
  } catch (_) {
    const stored = await findStoredPage(request.url);
    if (stored) return stored;
    const front = await caches.match(ROOT, { cacheName: SHELL_CACHE });
    return front || new Response("You are offline and this page has not been saved yet.",
      { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
}

async function findStoredPage(href) {
  const url = new URL(href);
  url.search = "";
  url.hash = "";
  const candidates = [url.href];
  // Hosts that serve pretty URLs drop the extension, and "/" means index.html.
  if (url.pathname.endsWith("/")) candidates.push(url.href + "index.html");
  else if (!url.pathname.endsWith(".html")) candidates.push(url.href + ".html", url.href + "/");
  else if (url.pathname.endsWith("/index.html")) candidates.push(url.href.slice(0, -"index.html".length));
  for (const candidate of candidates) {
    const hit = await caches.match(candidate, { ignoreSearch: true });
    if (hit) return hit;
  }
  return null;
}

async function refreshIfStored(href, response) {
  for (const name of [SHELL_CACHE, PAGE_CACHE]) {
    const cache = await caches.open(name);
    if (await cache.match(href)) { await cache.put(href, response); return; }
  }
}

async function networkFirst(request, cacheName) {
  try {
    const response = await withTimeout(fetch(request, { cache: "no-cache" }), 4000);
    if (response.ok) (await caches.open(cacheName)).put(request.url, response.clone());
    return response;
  } catch (_) {
    const hit = await caches.match(request.url);
    if (hit) return hit;
    throw _;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(request, { ignoreSearch: true });
  const update = fetch(request).then((response) => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  }).catch(() => hit);
  return hit || update;
}

// --------------------------------------------------------------------- sync

let running = null;

function sync(force) {
  if (!running) running = runSync(force).finally(() => { running = null; });
  return running;
}

async function readLedger() {
  const meta = await caches.open(META_CACHE);
  const hit = await meta.match(LEDGER_URL);
  const empty = { pages: {}, art: {}, lastSync: 0, budget: BUDGET_BYTES };
  if (!hit) return empty;
  try { return { ...empty, ...(await hit.json()) }; } catch (_) { return empty; }
}

async function writeLedger(ledger) {
  const meta = await caches.open(META_CACHE);
  await meta.put(LEDGER_URL, new Response(JSON.stringify(ledger), {
    headers: { "Content-Type": "application/json" },
  }));
}

function summary(ledger) {
  const pages = Object.values(ledger.pages);
  const bytes = pages.reduce((sum, page) => sum + page.bytes, 0)
    + Object.values(ledger.art).reduce((sum, size) => sum + size, 0)
    + (ledger.shell || 0);
  return {
    editions: pages.length,
    bytes,
    budget: ledger.budget,
    oldest: pages.map((page) => page.date).sort()[0] || null,
    lastSync: ledger.lastSync,
  };
}

async function budgetBytes() {
  try {
    const { quota } = await navigator.storage.estimate();
    if (quota) return Math.min(BUDGET_BYTES, Math.floor(quota * 0.8));
  } catch (_) { /* no estimate: use the fixed ceiling */ }
  return BUDGET_BYTES;
}

// Image URLs an edition page loads. Only absolute ones: everything relative is
// the shared shell, which is stored separately.
function artUrls(html) {
  const urls = new Set();
  const pattern = /<img\b[^>]*?\ssrc="(https:\/\/[^"]+)"/gi;
  let match;
  while ((match = pattern.exec(html))) urls.add(match[1].replace(/&amp;/g, "&"));
  return [...urls];
}

async function fetchBytes(url, cors) {
  const response = await fetch(url, cors ? { mode: "cors", credentials: "omit" } : { cache: "no-cache" });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  const blob = await response.blob();
  return { blob, type: response.headers.get("Content-Type") || blob.type };
}

async function runSync(force) {
  const ledger = await readLedger();
  if (!force && Date.now() - ledger.lastSync < SYNC_EVERY_MS) return;

  // Every edition of both series, newest first; same-day editions of the two
  // series sit side by side so neither series is starved when space runs out.
  let editions = [];
  for (const manifestUrl of MANIFEST_FILES) {
    try {
      const response = await fetch(manifestUrl, { cache: "no-cache" });
      if (!response.ok) continue;
      (await caches.open(SHELL_CACHE)).put(manifestUrl, response.clone());
      const base = manifestUrl.slice(0, -"editions.json".length);
      for (const row of await response.json()) {
        if (row && row.path && row.date) editions.push({ url: base + row.path, date: row.date });
      }
    } catch (_) { /* offline: keep what is stored */ }
  }
  if (!editions.length) return;
  editions.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  const budget = await budgetBytes();
  const pageCache = await caches.open(PAGE_CACHE);
  const artCache = await caches.open(ART_CACHE);

  // The shell counts against the budget too.
  let used = 0;
  const shellCache = await caches.open(SHELL_CACHE);
  for (const request of await shellCache.keys()) {
    const hit = await shellCache.match(request);
    if (hit) used += (await hit.clone().blob()).size;
  }
  const shellBytes = used;

  const keepPages = {};
  const keepArt = {};
  for (const edition of editions) {
    let page = ledger.pages[edition.url];
    if (page && !(await pageCache.match(edition.url))) page = null; // evicted behind our back

    let html = null;
    if (!page) {
      try {
        const { blob, type } = await fetchBytes(edition.url, false);
        html = await blob.text();
        page = { date: edition.date, bytes: blob.size, art: artUrls(html), type, pending: blob };
      } catch (_) { continue; } // skip this day, try the next
    }

    // Art shared with a newer edition is already paid for.
    const newArt = page.art.filter((url) => !(url in keepArt));
    const artSizes = {};
    let artBytes = 0;
    const artBlobs = {};
    for (const url of newArt) {
      if (url in ledger.art && (await artCache.match(url))) {
        artSizes[url] = ledger.art[url];
      } else {
        try {
          const { blob, type } = await fetchBytes(url, true);
          artSizes[url] = blob.size;
          artBlobs[url] = { blob, type };
        } catch (_) { continue; } // the page still reads without it
      }
      artBytes += artSizes[url];
    }

    if (used + page.bytes + artBytes > budget) break; // this day and everything older is dropped

    if (page.pending) {
      await pageCache.put(edition.url, new Response(page.pending, { headers: { "Content-Type": page.type } }));
      delete page.pending;
      delete page.type;
    }
    for (const [url, { blob, type }] of Object.entries(artBlobs)) {
      await artCache.put(url, new Response(blob, { headers: { "Content-Type": type } }));
    }
    used += page.bytes + artBytes;
    keepPages[edition.url] = page;
    Object.assign(keepArt, artSizes);
  }

  // Evict whatever did not make the cut: the oldest days, and art no kept page
  // still shows.
  for (const request of await pageCache.keys()) {
    if (!(request.url in keepPages)) await pageCache.delete(request);
  }
  for (const request of await artCache.keys()) {
    if (!(request.url in keepArt)) await artCache.delete(request);
  }

  const next = { pages: keepPages, art: keepArt, shell: shellBytes, lastSync: Date.now(), budget };
  await writeLedger(next);
  const status = { type: "offline-status", ...summary(next) };
  for (const client of await self.clients.matchAll()) client.postMessage(status);
}
