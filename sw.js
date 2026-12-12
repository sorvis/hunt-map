// Offline support.
// - App files: network-first with a short timeout (weak signal shouldn't hang
//   the app), falling back to the cached copy.
// - Map tiles: saved-area cache (never trimmed) → browse cache → network with
//   timeout → if all fail, crop + upscale a cached lower-zoom tile so you see
//   blurry imagery instead of grey squares.
const SHELL = "shell-v3";
const TILES = "tiles-v1";       // tiles you happened to look at; trimmed
const SAVED = "tiles-saved-v1"; // "Save this area" tiles; only removed by deleting the area
const MAX_TILES = 15000;
const SHELL_TIMEOUT = 3500;
const TILE_TIMEOUT = 9000;
const SHELL_FILES = [
  "./", "index.html", "app.css", "manifest.webmanifest",
  "js/app.js", "js/db.js", "js/geo.js", "js/parcels.js", "js/io.js",
  "parcel_sources.json", "counties.geojson",
  "vendor/leaflet/leaflet.js", "vendor/leaflet/leaflet.css",
  "vendor/leaflet/images/marker-icon.png", "vendor/leaflet/images/layers.png",
  "icons/icon-192.png", "icons/icon-512.png", "icons/maskable-192.png", "icons/maskable-512.png", "icons/apple-touch-icon.png",
];
const TILE_HOSTS = ["server.arcgisonline.com", "basemap.nationalmap.gov", "tile.openstreetmap.org"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  const keep = [SHELL, TILES, SAVED];
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => !keep.includes(k)).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

function fetchTimeout(req, ms, init) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  return fetch(req, { ...init, signal: ctl.signal }).finally(() => clearTimeout(t));
}

let trimTimer;
async function trimTiles() {
  const c = await caches.open(TILES);
  const keys = await c.keys();
  if (keys.length > MAX_TILES) await Promise.all(keys.slice(0, keys.length - MAX_TILES).map((k) => c.delete(k)));
}

// z/x/y out of the URL schemes we use, plus a builder for another tile.
function parseTile(url) {
  let m = url.match(/^(.*\/tile\/)(\d+)\/(\d+)\/(\d+)(.*)$/); // ArcGIS: /tile/z/y/x
  if (m) return { z: +m[2], y: +m[3], x: +m[4], make: (z, x, y) => `${m[1]}${z}/${y}/${x}${m[5]}` };
  m = url.match(/^(.*\/)(\d+)\/(\d+)\/(\d+)(\.png.*)$/); // OSM: /z/x/y.png
  if (m) return { z: +m[2], x: +m[3], y: +m[4], make: (z, x, y) => `${m[1]}${z}/${x}/${y}${m[5]}` };
  return null;
}

async function cached(url) {
  return (await (await caches.open(SAVED)).match(url)) || (await (await caches.open(TILES)).match(url));
}

async function overzoom(url) {
  const t = parseTile(url);
  if (!t || typeof OffscreenCanvas === "undefined") return null;
  for (let dz = 1; dz <= 6 && t.z - dz >= 0; dz++) {
    const px = t.x >> dz, py = t.y >> dz;
    const hit = await cached(t.make(t.z - dz, px, py));
    if (!hit) continue;
    try {
      const blob = await hit.blob();
      const bmp = await createImageBitmap(blob);
      const size = bmp.width >> dz;
      const sx = (t.x - (px << dz)) * size, sy = (t.y - (py << dz)) * size;
      const cv = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = cv.getContext("2d");
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(bmp, sx, sy, size, size, 0, 0, bmp.width, bmp.height);
      const type = /png/.test(blob.type) ? "image/png" : "image/jpeg";
      const out = await cv.convertToBlob({ type, quality: 0.85 });
      return new Response(out, { headers: { "Content-Type": type, "X-Overzoom": String(dz) } });
    } catch (_) { return null; }
  }
  return null;
}

async function tile(url) {
  const hit = await cached(url);
  if (hit) return hit;
  try {
    const r = await fetchTimeout(url, TILE_TIMEOUT, { mode: "cors" });
    if (r.ok) {
      (await caches.open(TILES)).put(url, r.clone());
      clearTimeout(trimTimer);
      trimTimer = setTimeout(trimTiles, 15000);
      return r;
    }
    if (r.status === 404) return r; // genuinely no tile there
  } catch (_) { /* offline / timed out */ }
  return (await overzoom(url)) || new Response("", { status: 504 });
}

async function shell(req) {
  const cache = await caches.open(SHELL);
  const fromNet = fetch(req).then((r) => { if (r.ok) cache.put(req, r.clone()); return r; });
  const fallback = () => cache.match(req, { ignoreSearch: true }).then((m) => m || cache.match("index.html"));
  // Weak signal: don't make the user stare at a white screen — use the cached
  // copy after a few seconds (the network copy still refreshes the cache).
  const timed = new Promise((resolve) => setTimeout(async () => { const m = await fallback(); if (m) resolve(m); }, SHELL_TIMEOUT));
  try {
    return await Promise.race([fromNet, timed]);
  } catch (_) {
    return (await fallback()) || new Response("Offline", { status: 503 });
  }
}

self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  const url = new URL(e.request.url);
  if (TILE_HOSTS.includes(url.hostname)) return e.respondWith(tile(e.request.url));
  if (url.origin === self.location.origin) return e.respondWith(shell(e.request));
});

// The page asks us to download a saved area's tiles (keeps going if the
// sheet is closed) and reports progress back.
self.addEventListener("message", (e) => {
  const msg = e.data || {};
  if (msg.type === "save-tiles") e.waitUntil(saveTiles(msg, e.source));
  if (msg.type === "delete-tiles") e.waitUntil(deleteTiles(msg.urls));
});

async function saveTiles({ id, urls }, client) {
  const cache = await caches.open(SAVED);
  const browse = await caches.open(TILES);
  const work = urls.slice();
  let done = 0, failed = 0;
  const post = (final) => client && client.postMessage({ type: "save-progress", id, done, failed, total: urls.length, final });
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (work.length) {
      const u = work.shift();
      try {
        if (!(await cache.match(u))) {
          const b = await browse.match(u);
          if (b) await cache.put(u, b);
          else {
            const r = await fetchTimeout(u, 20000, { mode: "cors" });
            if (r.ok) await cache.put(u, r); else if (r.status !== 404) failed++;
          }
        }
      } catch (_) { failed++; }
      done++;
      if (done % 15 === 0) post(false);
    }
  }));
  post(true);
}

async function deleteTiles(urls) {
  const cache = await caches.open(SAVED);
  await Promise.all(urls.map((u) => cache.delete(u)));
}
