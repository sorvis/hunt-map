// Property lines + State Game Lands, loaded per grid cell from ArcGIS REST
// services and cached in IndexedDB so they still show with no signal.
import { db } from "./db.js";
import { geomBBox, geomContains, bboxHit, acres } from "./geo.js";

const CACHE_DAYS = 120;
const PAGE = 1000;
const MAX_PAGES = 8;

export const SGL = {
  key: "SGL",
  url: "https://services1.arcgis.com/k8yxvICm95iIFicb/arcgis/rest/services/State_Game_Lands_Boundaries/FeatureServer/300",
  cell: 0.1,
  minZoom: 10,
  outFields: "sgl,sgl_name,gis_area_ac",
  simplify: 0.00002,
};
const PARCEL_CELL = 0.01;
const PARCEL_MIN_ZOOM = 14;

let counties = []; // {name, bbox, geom}
let catalog = {};  // county -> source
const index = new Map(); // featureKey -> {key, bbox, feature, source}
const pending = new Map(); // cacheKey -> promise
let active = 0;
const queue = [];
const cellState = new Map(); // cacheKey -> "ok" | "fail"
let listeners = { change: () => {}, status: () => {}, net: () => {} };
const FETCH_TIMEOUT = 12000;
// After a network failure, don't send every queued request into the void for
// another timeout each — fail them fast for a bit, then try again.
const BACKOFF = 25000;
let netDownUntil = 0;

// fetch() with a timeout: one bar of signal shouldn't wedge the queue forever.
async function fetchT(url, ms = FETCH_TIMEOUT) {
  if (Date.now() < netDownUntil) {
    const err = new Error("no signal");
    err.net = true;
    throw err;
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    netDownUntil = 0;
    listeners.net(true);
    return r;
  } catch (e) {
    netDownUntil = Date.now() + BACKOFF;
    listeners.net(false);
    const err = new Error(e.name === "AbortError" ? "timed out (weak signal)" : "no connection");
    err.net = true;
    throw err;
  } finally {
    clearTimeout(t);
  }
}

export async function init(on) {
  listeners = { ...listeners, ...on };
  const [cat, cty] = await Promise.all([
    fetch("parcel_sources.json").then((r) => r.json()),
    fetch("counties.geojson").then((r) => r.json()),
  ]);
  catalog = cat;
  counties = cty.features.map((f) => ({ name: f.properties.name, geom: f.geometry, bbox: geomBBox(f.geometry) }));
  const custom = (await db.get("kv", "customSources")) || {};
  for (const [name, src] of Object.entries(custom)) catalog[name] = src;
}

export function countyAt(lat, lng) {
  const c = counties.find((c) => bboxHit(c.bbox, [lng, lat, lng, lat]) && geomContains(c.geom, lng, lat));
  return c ? c.name : null;
}

export const hasParcels = (county) => !!catalog[county];
export const coverage = () => Object.keys(catalog).sort();
export const allCounties = () => counties.map((c) => c.name).sort();

export async function setCustomSource(county, url) {
  const custom = (await db.get("kv", "customSources")) || {};
  if (url) custom[county] = { url: url.replace(/\/+$/, ""), layer: "custom", maxRecords: 1000 };
  else delete custom[county];
  await db.put("kv", custom, "customSources");
  if (url) catalog[county] = custom[county];
}

function parcelSourcesFor(cellBox) {
  return counties
    .filter((c) => catalog[c.name] && bboxHit(c.bbox, cellBox))
    .map((c) => ({ key: c.name, county: c.name, ...catalog[c.name], cell: PARCEL_CELL }));
}

function cellsFor(bounds, size, cap) {
  const out = [];
  const i0 = Math.floor(bounds.getWest() / size), i1 = Math.floor(bounds.getEast() / size);
  const j0 = Math.floor(bounds.getSouth() / size), j1 = Math.floor(bounds.getNorth() / size);
  // Center-out so the bit you're looking at loads first.
  const ci = (i0 + i1) / 2, cj = (j0 + j1) / 2;
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) out.push([i, j]);
  out.sort((a, b) => Math.hypot(a[0] - ci, a[1] - cj) - Math.hypot(b[0] - ci, b[1] - cj));
  return out.slice(0, cap).map(([i, j]) => ({ i, j, box: [i * size, j * size, (i + 1) * size, (j + 1) * size] }));
}

function runQueued(fn) {
  return new Promise((resolve, reject) => {
    queue.push(() => fn().then(resolve, reject));
    pump();
  });
}
function pump() {
  while (active < 3 && queue.length) {
    const job = queue.shift();
    active++;
    listeners.status(active + queue.length);
    job().finally(() => { active--; listeners.status(active + queue.length); pump(); });
  }
}

async function query(source, box) {
  const feats = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const p = new URLSearchParams({
      where: "1=1",
      geometry: box.join(","),
      geometryType: "esriGeometryEnvelope",
      inSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
      outFields: source.outFields || "*",
      returnGeometry: "true",
      outSR: "4326",
      geometryPrecision: "6",
      resultOffset: String(page * PAGE),
      resultRecordCount: String(PAGE),
      f: "geojson",
    });
    if (source.simplify) p.set("maxAllowableOffset", String(source.simplify));
    const r = await fetchT(`${source.url}/query?${p}`);
    if (!r.ok) throw new Error(`${source.key}: HTTP ${r.status}`);
    const gj = await r.json();
    if (gj.error) throw new Error(`${source.key}: ${gj.error.message || "query error"}`);
    feats.push(...(gj.features || []));
    const more = gj.exceededTransferLimit || (gj.properties && gj.properties.exceededTransferLimit);
    if (!more) break;
  }
  return feats;
}

async function loadCell(source, cell, { force = false } = {}) {
  const ck = `${source.key}|${source.cell}|${cell.i}|${cell.j}`;
  if (pending.has(ck)) return pending.get(ck);
  const p = (async () => {
    let hit = force ? null : await db.get("cache", ck);
    const fresh = hit && Date.now() - hit.t < CACHE_DAYS * 864e5 && hit.url === source.url;
    if (!fresh) {
      try {
        const features = await runQueued(() => query(source, cell.box));
        hit = { t: Date.now(), url: source.url, features };
        await db.put("cache", hit, ck);
      } catch (e) {
        if (!hit) { cellState.set(ck, "fail"); throw e; } // stale cache beats nothing when offline
      }
    }
    cellState.set(ck, "ok");
    addFeatures(source, hit.features);
    return hit.features.length;
  })();
  pending.set(ck, p);
  p.finally(() => pending.delete(ck)).catch(() => {});
  return p;
}

function featureKey(source, f) {
  const id = f.id ?? f.properties?.OBJECTID ?? f.properties?.objectid ?? JSON.stringify(f.geometry).length;
  return `${source.key}:${id}`;
}

function addFeatures(source, features) {
  const added = [];
  for (const f of features) {
    if (!f.geometry || !/Polygon/.test(f.geometry.type)) continue;
    const k = featureKey(source, f);
    if (index.has(k)) continue;
    const kind = source.key === "SGL" ? "sgl" : "parcel";
    f.properties = { ...f.properties, _kind: kind, _county: source.county || null, _key: k };
    index.set(k, { key: k, kind, bbox: geomBBox(f.geometry), feature: f, source });
    added.push(f);
  }
  if (added.length) listeners.change(added);
}

// Load whatever the current view needs. Returns a summary for status display.
export async function loadView(map) {
  const z = map.getZoom();
  const b = map.getBounds();
  const jobs = [];
  if (z >= SGL.minZoom) for (const c of cellsFor(b, SGL.cell, 9)) jobs.push(loadCell(SGL, c));
  let noCoverage = null;
  if (z >= PARCEL_MIN_ZOOM) {
    for (const c of cellsFor(b, PARCEL_CELL, 30)) {
      for (const s of parcelSourcesFor(c.box)) jobs.push(loadCell(s, c));
    }
    const ctr = map.getCenter();
    const county = countyAt(ctr.lat, ctr.lng);
    if (county && !catalog[county]) noCoverage = county;
  }
  const res = await Promise.allSettled(jobs);
  const errors = res.filter((r) => r.status === "rejected").map((r) => r.reason.message);
  return { zoomTooLow: z < PARCEL_MIN_ZOOM, noCoverage, errors };
}

// Make sure the lines right around a point are loaded (and cached for later,
// so walking out of signal keeps them). ring=1 → 3x3 blocks ≈ 2.5 x 3 km.
export function resetBackoff() { netDownUntil = 0; }

export async function loadAround(lat, lng, ring = 1) {
  const jobs = [];
  const i0 = Math.floor(lng / PARCEL_CELL), j0 = Math.floor(lat / PARCEL_CELL);
  for (let di = -ring; di <= ring; di++) for (let dj = -ring; dj <= ring; dj++) {
    const i = i0 + di, j = j0 + dj;
    const cell = { i, j, box: [i * PARCEL_CELL, j * PARCEL_CELL, (i + 1) * PARCEL_CELL, (j + 1) * PARCEL_CELL] };
    for (const s of parcelSourcesFor(cell.box)) jobs.push(loadCell(s, cell));
  }
  const si = Math.floor(lng / SGL.cell), sj = Math.floor(lat / SGL.cell);
  jobs.push(loadCell(SGL, { i: si, j: sj, box: [si * SGL.cell, sj * SGL.cell, (si + 1) * SGL.cell, (sj + 1) * SGL.cell] }));
  const res = await Promise.allSettled(jobs);
  return res.filter((r) => r.status === "rejected").length;
}

// "ok" if the parcel block under this point is loaded, "fail" if it couldn't
// be fetched and isn't saved, "none" if not tried yet / no coverage.
export function stateAt(lat, lng) {
  const i = Math.floor(lng / PARCEL_CELL), j = Math.floor(lat / PARCEL_CELL);
  const county = countyAt(lat, lng);
  if (!county || !catalog[county]) return "none";
  return cellState.get(`${county}|${PARCEL_CELL}|${i}|${j}`) || "none";
}

// Pre-fetch everything in a bounds (for "save area offline").
export async function prefetch(bounds, onProgress) {
  const cells = cellsFor(bounds, PARCEL_CELL, 400);
  const jobs = [];
  for (const c of cellsFor(bounds, SGL.cell, 50)) jobs.push([SGL, c]);
  for (const c of cells) for (const s of parcelSourcesFor(c.box)) jobs.push([s, c]);
  let done = 0, failed = 0;
  await Promise.all(jobs.map(([s, c]) => loadCell(s, c).catch(() => failed++).finally(() => onProgress(++done, jobs.length))));
  return { total: jobs.length, failed };
}

export function featuresAt(lat, lng) {
  const pt = [lng, lat, lng, lat];
  const out = [];
  for (const e of index.values()) if (bboxHit(e.bbox, pt) && geomContains(e.feature.geometry, lng, lat)) out.push(e);
  return out;
}

export function describe(entry) {
  const p = entry.feature.properties;
  if (entry.kind === "sgl") {
    return {
      title: `State Game Land ${p.sgl ?? ""}`.trim(),
      sub: p.sgl_name || "",
      acres: p.gis_area_ac ? Math.round(p.gis_area_ac) : null,
    };
  }
  const s = entry.source;
  const clean = (v) => (v === null || v === undefined ? null : String(v).replace(/\s*-\s*/g, "-").replace(/\s+/g, " ").trim() || null);
  const id = s.id ? clean(p[s.id]) : null;
  const owner = s.owner ? clean(p[s.owner]) : null;
  let ac = s.acres ? Number(p[s.acres]) : NaN;
  if (!(ac > 0)) ac = acres(entry.feature.geometry);
  return {
    title: owner ? String(owner).trim() : `Parcel ${id ? String(id).trim() : ""}`.trim(),
    sub: [id && owner ? String(id).trim() : null, `${p._county} Co.`].filter(Boolean).join(" · "),
    acres: ac >= 10 ? Math.round(ac) : Math.round(ac * 10) / 10,
  };
}

export function clearMemory() {
  index.clear();
}

export async function clearCache() {
  await db.clear("cache");
  index.clear();
}

export function loadedCount() {
  return index.size;
}

// Wildlife Management Unit at a point (one small query, cached by ~1 km cell).
const WMU_URL = "https://pgcmaps.pa.gov/arcgis/rest/services/PGC/WildlifeManagementUnits/MapServer/0";
export async function wmuAt(lat, lng) {
  const ck = `WMU|${Math.round(lat * 100)}|${Math.round(lng * 100)}`;
  const hit = await db.get("cache", ck);
  if (hit) return hit.v;
  const p = new URLSearchParams({
    geometry: `${lng},${lat}`, geometryType: "esriGeometryPoint", inSR: "4326",
    spatialRel: "esriSpatialRelIntersects", outFields: "*", returnGeometry: "false", f: "json",
  });
  const r = await fetchT(`${WMU_URL}/query?${p}`, 12000);
  const j = await r.json();
  const a = j.features && j.features[0] && j.features[0].attributes;
  if (!a) return null;
  const key = Object.keys(a).find((k) => /^(WMU|WMU_ID|UNIT|NAME|LABEL)$/i.test(k)) || Object.keys(a).find((k) => /wmu/i.test(k));
  const v = key ? String(a[key]) : null;
  await db.put("cache", { t: Date.now(), v }, ck);
  return v;
}
