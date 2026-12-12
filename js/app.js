import { db, uid, persist } from "./db.js";
import { distance, bearing, compass, fmtDist, fmtDuration } from "./geo.js";
import * as P from "./parcels.js";
import { toGPX, parseImport, downloadFile } from "./io.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export const NOTE_TYPES = [
  { k: "stand", e: "🪜", n: "Stand" },
  { k: "blind", e: "⛺", n: "Blind" },
  { k: "camera", e: "📷", n: "Trail cam" },
  { k: "rub", e: "🌲", n: "Rub" },
  { k: "scrape", e: "🦶", n: "Scrape" },
  { k: "sighting", e: "🦌", n: "Deer seen" },
  { k: "harvest", e: "🎯", n: "Harvest" },
  { k: "blood", e: "🩸", n: "Blood" },
  { k: "bed", e: "🛏️", n: "Bedding" },
  { k: "food", e: "🌽", n: "Food" },
  { k: "water", e: "💧", n: "Water" },
  { k: "turkey", e: "🦃", n: "Turkey" },
  { k: "parking", e: "🚙", n: "Parking" },
  { k: "boundary", e: "🚧", n: "Line / posted" },
  { k: "other", e: "📍", n: "Other" },
];
const typeOf = (k) => NOTE_TYPES.find((t) => t.k === k) || NOTE_TYPES[NOTE_TYPES.length - 1];

// ---------------------------------------------------------------- settings
const DEFAULTS = { base: "imagery", parcels: true, sgl: true, notes: true, tracks: true, labels: true, keepAwake: true, autoSave: true };
let S = { ...DEFAULTS };
async function saveSettings() { await db.put("kv", S, "settings"); }

// ---------------------------------------------------------------- map
const map = L.map("map", { zoomControl: false, attributionControl: true, preferCanvas: true, maxZoom: 20, tap: false });
L.control.scale({ imperial: true, metric: false, position: "bottomleft" }).addTo(map);
const esriAttr = "Esri, Maxar, Earthstar Geographics, USGS";
const BASES = {
  imagery: { name: "Satellite", layer: L.layerGroup([
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19, attribution: esriAttr }),
  ]), labels: true },
  topo: { name: "USGS Topo", layer: L.tileLayer("https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 16, attribution: "USGS The National Map" }) },
  hybridTopo: { name: "Esri Topo", layer: L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19, attribution: "Esri, USGS, NOAA" }) },
  osm: { name: "Street map", savable: false, layer: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 20, maxNativeZoom: 19, attribution: "© OpenStreetMap contributors" }) },
};
const labelsLayer = L.layerGroup([
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19, opacity: 0.7 }),
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 20, maxNativeZoom: 19 }),
]);
let currentBase = null;
function setBase(k) {
  if (!BASES[k]) k = "imagery";
  if (currentBase) map.removeLayer(BASES[currentBase].layer);
  BASES[k].layer.addTo(map).bringToBack?.();
  currentBase = k;
  S.base = k;
  if (BASES[k].labels && S.labels) labelsLayer.addTo(map); else map.removeLayer(labelsLayer);
}

const renderer = L.canvas({ padding: 0.3, tolerance: 6 });
const parcelLayer = L.geoJSON(null, {
  renderer,
  style: () => ({ color: "#ffd400", weight: 1.6, opacity: 0.95, fill: true, fillOpacity: 0 }),
  onEachFeature: (f, l) => l.on("click", (e) => showFeaturePopup(e.latlng)),
});
const sglLayer = L.geoJSON(null, {
  renderer,
  style: () => ({ color: "#2fae3c", weight: 2.5, opacity: 0.95, fillColor: "#3fae49", fillOpacity: 0.18 }),
  onEachFeature: (f, l) => l.on("click", (e) => showFeaturePopup(e.latlng)),
});
const importLayer = L.geoJSON(null, {
  renderer,
  style: () => ({ color: "#ff4fd8", weight: 2.5, opacity: 1, fillOpacity: 0.05 }),
  onEachFeature: (f, l) => l.on("click", (e) => showFeaturePopup(e.latlng)),
});
const notesLayer = L.layerGroup();
const tracksLayer = L.layerGroup();
const liveTrackLine = L.polyline([], { color: "#ff3b30", weight: 4, opacity: 0.9 });
const navLine = L.polyline([], { color: "#ffd400", weight: 3, dashArray: "8 8" });
sglLayer.addTo(map);
importLayer.addTo(map);
parcelLayer.addTo(map);
tracksLayer.addTo(map);
liveTrackLine.addTo(map);
navLine.addTo(map);
notesLayer.addTo(map);

function applyLayerToggles() {
  for (const [on, layer] of [[S.parcels, parcelLayer], [S.sgl, sglLayer], [S.notes, notesLayer], [S.tracks, tracksLayer]]) {
    if (on) layer.addTo(map); else map.removeLayer(layer);
  }
  setBase(S.base);
}

// ---------------------------------------------------------------- parcels
let loadTimer;
function scheduleLoad() {
  clearTimeout(loadTimer);
  loadTimer = setTimeout(async () => {
    if (!S.parcels && !S.sgl) return;
    const r = await P.loadView(map);
    const hint = $("hint");
    if (S.parcels && r.zoomTooLow && map.getZoom() >= 11) { hint.textContent = "Zoom in to see property lines"; hint.classList.remove("hidden"); }
    else if (S.parcels && r.noCoverage) { hint.textContent = `No parcel data for ${r.noCoverage} County yet (More ▸ Parcel coverage)`; hint.classList.remove("hidden"); }
    else if (r.errors.length) { hint.textContent = netOk ? "Some lines failed to load — will retry" : "No signal — lines here weren't saved yet"; hint.classList.remove("hidden"); }
    else hint.classList.add("hidden");
    updateBanner();
  }, 350);
}
map.on("moveend", () => {
  scheduleLoad();
  const c = map.getCenter();
  db.put("kv", { lat: c.lat, lng: c.lng, z: map.getZoom() }, "view");
});

function showFeaturePopup(latlng) {
  const hits = P.featuresAt(latlng.lat, latlng.lng);
  const imp = importHits(latlng);
  if (!hits.length && !imp.length) return;
  let html = "";
  for (const h of hits.sort((a, b) => (a.kind === "parcel" ? -1 : 1))) {
    const d = P.describe(h);
    html += `<div class="pop-title">${esc(d.title)}</div><div class="pop-sub">${esc(d.sub)}${d.acres ? ` · ${d.acres} ac` : ""}</div>`;
    if (h.kind === "parcel") {
      const rows = Object.entries(h.feature.properties)
        .filter(([k, v]) => !k.startsWith("_") && !/^(OBJECTID|FID|Shape|SHAPE|GlobalID)/i.test(k) && v !== null && v !== "" && v !== " ")
        .slice(0, 30).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join("");
      html += `<details><summary class="pop-sub">All fields</summary><table class="kv">${rows}</table></details>`;
    }
    html += `<hr style="border:0;border-top:1px solid #fff2">`;
  }
  for (const f of imp) html += `<div class="pop-title">${esc(f.properties?.name || "Imported boundary")}</div><hr style="border:0;border-top:1px solid #fff2">`;
  html += `<button class="link" data-addnote="${latlng.lat},${latlng.lng}">📍 Add note here</button>`;
  L.popup({ maxWidth: 300 }).setLatLng(latlng).setContent(html).openOn(map);
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-addnote]");
  if (b) { const [lat, lng] = b.dataset.addnote.split(",").map(Number); map.closePopup(); openNoteEditor(null, { lat, lng }); }
});

// ---------------------------------------------------------------- imported boundaries
let imported = [];
function importHits(latlng) {
  const out = [];
  importLayer.eachLayer((l) => {
    if (l.getBounds && l.getBounds().contains(latlng) && l.feature) out.push(l.feature);
  });
  return out.filter((f) => /Polygon/.test(f.geometry.type)).slice(0, 3);
}
async function loadImported() {
  imported = (await db.get("kv", "imported")) || [];
  importLayer.clearLayers();
  for (const fc of imported) importLayer.addData(fc.data);
}

// ---------------------------------------------------------------- GPS
let me = null; // {lat,lng,acc,heading,speed,t}
let follow = false;
let watchId = null;
let compassHeading = null;
const meIcon = L.divIcon({ className: "", iconSize: [18, 18], iconAnchor: [9, 9],
  html: `<svg class="me-head" viewBox="0 0 40 40"><path id="me-cone" d="M20 20 L12 1 A20 20 0 0 1 28 1 Z" fill="#2d8cff" opacity=".45" style="display:none"/></svg><div class="me-dot"></div>` });
const meMarker = L.marker([0, 0], { icon: meIcon, interactive: false, zIndexOffset: 1000 });
const accCircle = L.circle([0, 0], { radius: 1, color: "#2d8cff", weight: 1, fillOpacity: 0.12, interactive: false });

function startGPS() {
  if (watchId !== null || !navigator.geolocation) return;
  watchId = navigator.geolocation.watchPosition(onPos, onPosErr, { enableHighAccuracy: true, maximumAge: 2000, timeout: 30000 });
  startCompass();
}
function onPos(p) {
  const first = !me;
  me = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, heading: p.coords.heading, speed: p.coords.speed, t: p.timestamp };
  const ll = [me.lat, me.lng];
  meMarker.setLatLng(ll).addTo(map);
  accCircle.setLatLng(ll).setRadius(me.acc).addTo(map);
  updateHeading();
  if (first) { map.setView(ll, Math.max(map.getZoom(), 16)); setFollow(true); }
  else if (follow) map.panTo(ll, { animate: true });
  onTrackPos(me);
  aroundMe(me);
  updateBanner();
  updateNav();
}
function onPosErr(e) {
  if (e.code === 1) toast("Location permission denied. Enable it in your browser settings for this site.", 6000);
  else if (!me) toast("Waiting for GPS…");
}
function setFollow(on) {
  follow = on;
  $("btn-locate").classList.toggle("follow", on);
}
map.on("dragstart", () => setFollow(false));
$("btn-locate").onclick = async () => {
  await askCompass();
  startGPS();
  if (me) { map.setView([me.lat, me.lng], Math.max(map.getZoom(), 16)); setFollow(true); }
};

function startCompass() {
  const handler = (ev) => {
    let h = null;
    if (typeof ev.webkitCompassHeading === "number") h = ev.webkitCompassHeading;
    else if (ev.absolute && typeof ev.alpha === "number") h = (360 - ev.alpha) % 360;
    if (h !== null) { compassHeading = h + (screen.orientation?.angle || 0); updateHeading(); }
  };
  if ("ondeviceorientationabsolute" in window) window.addEventListener("deviceorientationabsolute", handler);
  else window.addEventListener("deviceorientation", handler);
}
async function askCompass() {
  try {
    if (typeof DeviceOrientationEvent !== "undefined" && DeviceOrientationEvent.requestPermission) await DeviceOrientationEvent.requestPermission();
  } catch (_) { /* user said no */ }
}
let headRaf = 0;
function updateHeading() {
  cancelAnimationFrame(headRaf);
  headRaf = requestAnimationFrame(() => {
    const cone = document.getElementById("me-cone");
    if (!cone) return;
    const h = compassHeading ?? (me && me.speed > 0.7 ? me.heading : null);
    if (h === null || h === undefined || Number.isNaN(h)) { cone.style.display = "none"; return; }
    cone.style.display = "";
    cone.setAttribute("transform", `rotate(${h} 20 20)`);
  });
}

// ---------------------------------------------------------------- signal / offline
let netOk = true;
let netRetry = null;
function setNet(ok) {
  if (ok === netOk) return;
  netOk = ok;
  $("netpill").classList.toggle("hidden", ok);
  clearInterval(netRetry);
  if (ok) {
    // Signal is back: fill in whatever failed while we were out.
    scheduleLoad();
    lastWmu.at = null;
    lastAround = null;
    if (me) aroundMe(me);
    updateBanner();
  } else {
    // Navigator.onLine lies on weak signal, so probe now and then.
    netRetry = setInterval(() => {
      if (!navigator.onLine) return;
      scheduleLoad();
      if (me) { lastAround = null; aroundMe(me); }
    }, 30000);
  }
}
window.addEventListener("online", () => { P.resetBackoff(); setNet(true); });
window.addEventListener("offline", () => setNet(false));

// While there's signal, quietly keep the area around you cached so walking
// into a dead zone doesn't lose the lines or the map.
let lastAround = null;
let lastTileSave = null;
function aroundMe(p) {
  if (p.acc > 150) return;
  const here = [p.lat, p.lng];
  if (!lastAround || distance(lastAround, here) > 300) {
    lastAround = here;
    P.loadAround(p.lat, p.lng).then((failed) => { if (failed) lastAround = null; updateBanner(); });
  }
  if (S.autoSave && netOk && sw() && BASES[S.base].savable !== false && (!lastTileSave || distance(lastTileSave, here) > 700)) {
    lastTileSave = here;
    const d = 0.009; // ~1 km each way
    const b = L.latLngBounds([p.lat - d, p.lng - d * 1.3], [p.lat + d, p.lng + d * 1.3]);
    sw().postMessage({ type: "save-tiles", id: "auto", urls: tileUrlsFor(b, 12, 17) });
  }
}
const sw = () => navigator.serviceWorker && navigator.serviceWorker.controller;

// ---------------------------------------------------------------- banner
let lastWmu = { at: null, v: null };
async function updateBanner() {
  if (!me) return;
  const hits = P.featuresAt(me.lat, me.lng);
  const parcel = hits.find((h) => h.kind === "parcel");
  const sgl = hits.find((h) => h.kind === "sgl");
  const banner = $("banner");
  banner.classList.remove("hidden", "sgl", "parcel");
  const county = P.countyAt(me.lat, me.lng);
  let title, sub = [];
  if (sgl) {
    const d = P.describe(sgl);
    title = `🟩 ${d.title}`; banner.classList.add("sgl");
    if (parcel) sub.push(P.describe(parcel).title);
  } else if (parcel) {
    const d = P.describe(parcel);
    title = d.title; banner.classList.add("parcel");
    sub.push(`${d.acres} ac${d.sub ? " · " + d.sub : ""}`);
  } else {
    const st = P.stateAt(me.lat, me.lng);
    if (!county) title = "Outside PA parcel coverage";
    else if (!P.hasParcels(county)) title = `${county} County · no parcel data`;
    else if (st === "ok") title = "No parcel here (road / water?)";
    else if (st === "fail") title = "📵 Property lines not saved here";
    else title = "Loading property…";
  }
  if (!lastWmu.at || distance(lastWmu.at, [me.lat, me.lng]) > 800) {
    lastWmu.at = [me.lat, me.lng];
    // On failure (no signal) drop the old unit rather than show the last place's.
    P.wmuAt(me.lat, me.lng).then((v) => { lastWmu.v = v; updateBanner(); })
      .catch(() => { lastWmu = { at: null, v: null }; });
  }
  if (lastWmu.v) sub.push(`WMU ${lastWmu.v}`);
  sub.push(`±${Math.round(me.acc * 1.094)} yd`);
  $("b-title").textContent = title;
  $("b-sub").textContent = sub.join(" · ");
}
$("banner").onclick = () => me && showFeaturePopup(L.latLng(me.lat, me.lng));

P.init({
  change: (features) => {
    for (const f of features) (f.properties._kind === "sgl" ? sglLayer : parcelLayer).addData(f);
    if (P.loadedCount() > 15000) { parcelLayer.clearLayers(); sglLayer.clearLayers(); P.clearMemory(); scheduleLoad(); }
    updateBanner();
  },
  status: (n) => $("loading").classList.toggle("hidden", n === 0),
  net: (ok) => setNet(ok),
}).then(scheduleLoad).catch((e) => toast("Couldn't load parcel catalog: " + e.message));

// ---------------------------------------------------------------- tracking
let rec = null; // active track {id,name,start,points:[[lat,lng,t,acc]]}
let wakeLock = null;
async function startTrack() {
  startGPS();
  rec = { id: uid(), name: `Track ${new Date().toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`, start: Date.now(), points: [], dist: 0, active: true };
  await db.put("tracks", rec);
  liveTrackLine.setLatLngs([]);
  $("btn-track").classList.add("rec");
  $("btn-track").querySelector("span:last-child").textContent = "Stop";
  $("trackbar").classList.remove("hidden");
  if (S.keepAwake) acquireWake();
  if (me) onTrackPos(me);
  tickTrack();
  toast("Recording track. Keep this screen open — phones pause web GPS when the screen locks.", 5000);
}
async function stopTrack() {
  if (!rec) return;
  rec.active = false;
  rec.end = Date.now();
  await db.put("tracks", rec);
  const done = rec;
  rec = null;
  liveTrackLine.setLatLngs([]);
  $("btn-track").classList.remove("rec");
  $("btn-track").querySelector("span:last-child").textContent = "Track";
  $("trackbar").classList.add("hidden");
  releaseWake();
  await renderTracks();
  toast(`Saved ${done.name} · ${fmtDist(done.dist)}`);
}
let lastSave = 0;
function onTrackPos(p) {
  if (!rec) return;
  if (p.acc > 40) { $("tb-acc").textContent = `weak GPS ±${Math.round(p.acc)}m`; return; }
  $("tb-acc").textContent = "";
  const last = rec.points[rec.points.length - 1];
  const d = last ? distance([last[0], last[1]], [p.lat, p.lng]) : Infinity;
  if (last && d < Math.max(4, p.acc / 3)) return;
  if (last) rec.dist += d;
  rec.points.push([+p.lat.toFixed(6), +p.lng.toFixed(6), p.t, Math.round(p.acc)]);
  liveTrackLine.addLatLng([p.lat, p.lng]);
  if (Date.now() - lastSave > 5000) { lastSave = Date.now(); db.put("tracks", rec); }
}
function tickTrack() {
  if (!rec) return;
  $("tb-time").textContent = fmtDuration(Date.now() - rec.start);
  $("tb-dist").textContent = fmtDist(rec.dist);
  setTimeout(tickTrack, 1000);
}
async function acquireWake() {
  try { if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen"); } catch (_) { /* ignore */ }
}
function releaseWake() { try { wakeLock && wakeLock.release(); } catch (_) { /* ignore */ } wakeLock = null; }
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && rec && S.keepAwake) acquireWake();
  if (document.visibilityState === "hidden" && rec) db.put("tracks", rec);
});
$("btn-track").onclick = () => (rec ? confirmStop() : startTrack());
function confirmStop() {
  openSheet(`<h2>Stop recording?</h2><p class="muted">${esc(rec.name)} · ${fmtDuration(Date.now() - rec.start)} · ${fmtDist(rec.dist)}</p>
    <div class="row"><button class="btn" data-close>Keep going</button><button class="btn primary" id="do-stop">Stop &amp; save</button></div>`);
  $("do-stop").onclick = () => { closeSheet(); stopTrack(); };
}

const TRACK_COLORS = ["#ff9f0a", "#64d2ff", "#bf5af2", "#ff375f", "#30d158", "#ffd60a"];
let tracks = [];
async function renderTracks() {
  tracks = (await db.all("tracks")).sort((a, b) => b.start - a.start);
  tracksLayer.clearLayers();
  tracks.forEach((t, i) => {
    if (t.active || t.hidden || t.points.length < 2) return;
    L.polyline(t.points.map((p) => [p[0], p[1]]), { color: t.color || TRACK_COLORS[i % TRACK_COLORS.length], weight: 3.5, opacity: 0.85 })
      .bindPopup(`<div class="pop-title">${esc(t.name)}</div><div class="pop-sub">${fmtDist(t.dist)} · ${fmtDuration((t.end || t.start) - t.start)}</div>`)
      .addTo(tracksLayer);
  });
}

// ---------------------------------------------------------------- notes
let notes = [];
const photoUrls = new Map();
function photoUrl(n) {
  if (!n.photo) return null;
  if (!photoUrls.has(n.id)) photoUrls.set(n.id, URL.createObjectURL(n.photo));
  return photoUrls.get(n.id);
}
async function renderNotes() {
  notes = (await db.all("notes")).sort((a, b) => b.created - a.created);
  notesLayer.clearLayers();
  for (const n of notes) {
    const t = typeOf(n.type);
    L.marker([n.lat, n.lng], {
      icon: L.divIcon({ className: "note-pin", html: t.e, iconSize: [30, 30], iconAnchor: [15, 26] }),
      title: n.title || t.n,
    }).on("click", () => openNoteView(n.id)).addTo(notesLayer);
  }
}

$("btn-note").onclick = () => {
  if (me && me.acc < 100) {
    openSheet(`<h2>Add a note</h2><div class="stack">
      <button class="btn primary" id="n-here">📍 At my location <small class="muted">(±${Math.round(me.acc * 1.094)} yd)</small></button>
      <button class="btn" id="n-pick">✛ Pick a spot on the map</button></div>`);
    $("n-here").onclick = () => openNoteEditor(null, { lat: me.lat, lng: me.lng });
    $("n-pick").onclick = pickSpot;
  } else pickSpot();
};
function pickSpot() {
  closeSheet();
  setFollow(false);
  $("crosshair").classList.remove("hidden");
  openSheet(`<div class="row"><span>Move the map to put the cross on the spot.</span></div><div class="row" style="margin-top:10px">
    <button class="btn" data-close>Cancel</button><button class="btn primary" id="pick-ok">Use this spot</button></div>`, { modal: false });
  $("pick-ok").onclick = () => { const c = map.getCenter(); $("crosshair").classList.add("hidden"); openNoteEditor(null, { lat: c.lat, lng: c.lng }); };
}
// Long-press on the map also drops a note.
map.on("contextmenu", (e) => openNoteEditor(null, { lat: e.latlng.lat, lng: e.latlng.lng }));

let pendingPhoto;
async function openNoteEditor(id, at) {
  $("crosshair").classList.add("hidden");
  const n = id ? notes.find((x) => x.id === id) : { id: uid(), type: "stand", title: "", text: "", lat: at.lat, lng: at.lng, created: Date.now() };
  pendingPhoto = n.photo || null;
  let type = n.type;
  const chips = NOTE_TYPES.map((t) => `<button class="chip ${t.k === type ? "sel" : ""}" data-type="${t.k}">${t.e} ${t.n}</button>`).join("");
  openSheet(`<h2>${id ? "Edit note" : "New note"}</h2><div class="stack">
    <div class="chips" id="n-types">${chips}</div>
    <label class="f">Title<input type="text" id="n-title" value="${esc(n.title)}" placeholder="e.g. Ridge ladder stand"></label>
    <label class="f">Notes<textarea id="n-text" placeholder="Wind, sign, what you saw…">${esc(n.text)}</textarea></label>
    <div id="n-photo-wrap">${pendingPhoto ? `<img class="photo" src="${URL.createObjectURL(pendingPhoto)}">` : ""}</div>
    <div class="row"><button class="btn" id="n-photo">📷 ${pendingPhoto ? "Replace photo" : "Add photo"}</button>${pendingPhoto ? `<button class="btn small" id="n-photo-rm">Remove</button>` : ""}</div>
    <small class="muted">${n.lat.toFixed(5)}, ${n.lng.toFixed(5)}</small>
    <div class="row"><button class="btn" data-close>Cancel</button><button class="btn primary" id="n-save">Save</button></div>
  </div>`);
  $("n-types").onclick = (e) => {
    const b = e.target.closest("[data-type]"); if (!b) return;
    type = b.dataset.type;
    $("n-types").querySelectorAll(".chip").forEach((c) => c.classList.toggle("sel", c === b));
  };
  $("n-photo").onclick = () => $("photo-input").click();
  if ($("n-photo-rm")) $("n-photo-rm").onclick = () => { pendingPhoto = null; $("n-photo-wrap").innerHTML = ""; };
  $("photo-input").onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f) return;
    pendingPhoto = await shrinkImage(f);
    $("n-photo-wrap").innerHTML = `<img class="photo" src="${URL.createObjectURL(pendingPhoto)}">`;
  };
  $("n-save").onclick = async () => {
    n.type = type;
    n.title = $("n-title").value.trim();
    n.text = $("n-text").value.trim();
    n.photo = pendingPhoto || null;
    n.updated = Date.now();
    photoUrls.delete(n.id);
    await db.put("notes", n);
    await renderNotes();
    closeSheet();
    toast("Note saved");
  };
}
async function shrinkImage(file, max = 1600) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise((r) => c.toBlob(r, "image/jpeg", 0.82));
  } catch (_) { return file; }
}

function openNoteView(id) {
  const n = notes.find((x) => x.id === id);
  if (!n) return;
  const t = typeOf(n.type);
  const away = me ? `${fmtDist(distance([me.lat, me.lng], [n.lat, n.lng]))} ${compass(bearing([me.lat, me.lng], [n.lat, n.lng]))}` : "";
  openSheet(`<h2>${t.e} ${esc(n.title || t.n)}</h2><div class="stack">
    ${n.photo ? `<img class="photo" src="${photoUrl(n)}">` : ""}
    ${n.text ? `<div style="white-space:pre-wrap">${esc(n.text)}</div>` : ""}
    <small class="muted">${t.n} · ${new Date(n.created).toLocaleString()}${away ? " · " + away + " from you" : ""}</small>
    <div class="row"><button class="btn primary" id="v-nav">🧭 Guide me</button><button class="btn" id="v-go">Show</button></div>
    <div class="row"><button class="btn" id="v-edit">Edit</button><button class="btn" id="v-move">Move here</button><button class="btn danger" id="v-del">Delete</button></div>
  </div>`);
  $("v-go").onclick = () => { closeSheet(); setFollow(false); map.setView([n.lat, n.lng], Math.max(map.getZoom(), 17)); };
  $("v-nav").onclick = () => { closeSheet(); startNav(n); };
  $("v-edit").onclick = () => openNoteEditor(n.id);
  $("v-move").onclick = async () => {
    if (!me) return toast("No GPS fix yet");
    n.lat = me.lat; n.lng = me.lng; await db.put("notes", n); await renderNotes(); closeSheet(); toast("Moved to your location");
  };
  $("v-del").onclick = async () => {
    if (!confirm("Delete this note?")) return;
    await db.del("notes", n.id); await renderNotes(); closeSheet();
  };
}

// ---------------------------------------------------------------- navigate to a note
let navTarget = null;
function startNav(n) {
  navTarget = n;
  startGPS();
  $("navbar").classList.remove("hidden");
  $("nav-name").textContent = `${typeOf(n.type).e} ${n.title || typeOf(n.type).n}`;
  updateNav();
  if (me) map.fitBounds(L.latLngBounds([[me.lat, me.lng], [n.lat, n.lng]]).pad(0.3));
}
function updateNav() {
  if (!navTarget) return;
  if (!me) { $("nav-info").textContent = "Waiting for GPS…"; return; }
  const a = [me.lat, me.lng], b = [navTarget.lat, navTarget.lng];
  const brg = bearing(a, b);
  $("nav-info").textContent = `${fmtDist(distance(a, b))} · ${Math.round(brg)}° ${compass(brg)}`;
  navLine.setLatLngs([a, b]);
}
$("nav-stop").onclick = () => { navTarget = null; navLine.setLatLngs([]); $("navbar").classList.add("hidden"); };

// ---------------------------------------------------------------- sheets
function openSheet(html, { modal = true } = {}) {
  $("sheet-body").innerHTML = html;
  $("sheet").classList.remove("hidden");
  $("sheet-bg").classList.toggle("hidden", !modal);
  $("sheet").scrollTop = 0;
}
function closeSheet() {
  $("sheet").classList.add("hidden");
  $("sheet-bg").classList.add("hidden");
  $("crosshair").classList.add("hidden");
  map.removeLayer(areasLayer);
}
$("sheet-bg").onclick = closeSheet;
$("sheet").addEventListener("click", (e) => { if (e.target.closest("[data-close]")) closeSheet(); });

// Layers
$("btn-layers").onclick = () => {
  const radios = Object.entries(BASES).map(([k, b]) => `<label class="opt">${b.name}<input type="radio" name="base" value="${k}" ${S.base === k ? "checked" : ""}></label>`).join("");
  const cb = (k, name) => `<label class="opt">${name}<input type="checkbox" data-s="${k}" ${S[k] ? "checked" : ""}></label>`;
  openSheet(`<h2>Map layers</h2><h3>Base map</h3>${radios}${cb("labels", "Road &amp; place labels (satellite)")}
    <h3>Overlays</h3>${cb("parcels", "<span style='color:var(--accent2)'>▬</span> Property lines")}${cb("sgl", "<span style='color:var(--sgl)'>▬</span> State Game Lands")}
    ${cb("notes", "📍 Notes")}${cb("tracks", "〰 Saved tracks")}
    ${imported.length ? `<h3>Imported boundaries</h3>${imported.map((f, i) => `<div class="opt">${esc(f.name)}<button class="btn small" data-rmimp="${i}">Remove</button></div>`).join("")}` : ""}`);
  $("sheet-body").onchange = async (e) => {
    if (e.target.name === "base") S.base = e.target.value;
    if (e.target.dataset.s) S[e.target.dataset.s] = e.target.checked;
    applyLayerToggles(); scheduleLoad(); await saveSettings();
  };
  $("sheet-body").onclick = async (e) => {
    const b = e.target.closest("[data-rmimp]"); if (!b) return;
    imported.splice(+b.dataset.rmimp, 1); await db.put("kv", imported, "imported"); await loadImported(); $("btn-layers").onclick();
  };
};

// Saved list
let listTab = "notes";
$("btn-list").onclick = () => renderList();
function renderList() {
  const tabs = `<div class="tabs"><button data-tab="notes" class="${listTab === "notes" ? "sel" : ""}">Notes (${notes.length})</button><button data-tab="tracks" class="${listTab === "tracks" ? "sel" : ""}">Tracks (${tracks.filter((t) => !t.active).length})</button></div>`;
  let body = "";
  if (listTab === "notes") {
    const from = me ? [me.lat, me.lng] : null;
    const sorted = [...notes].sort((a, b) => (from ? distance(from, [a.lat, a.lng]) - distance(from, [b.lat, b.lng]) : b.created - a.created));
    body = sorted.map((n) => {
      const t = typeOf(n.type);
      const away = from ? `${fmtDist(distance(from, [n.lat, n.lng]))} ${compass(bearing(from, [n.lat, n.lng]))} · ` : "";
      return `<div class="item" data-note="${n.id}"><span class="em">${t.e}</span><div class="tx"><b>${esc(n.title || t.n)}</b><small>${away}${new Date(n.created).toLocaleDateString()}${n.text ? " · " + esc(n.text.slice(0, 50)) : ""}</small></div>${n.photo ? `<img src="${photoUrl(n)}">` : ""}</div>`;
    }).join("") || `<p class="muted">No notes yet. Tap 📍 Note, or long-press the map.</p>`;
  } else {
    body = tracks.filter((t) => !t.active).map((t) => `<div class="item"><span class="em">〰</span><div class="tx"><b>${esc(t.name)}</b><small>${new Date(t.start).toLocaleDateString()} · ${fmtDist(t.dist)} · ${fmtDuration((t.end || t.start) - t.start)}</small></div>
      <button class="btn small" data-tshow="${t.id}">Show</button><button class="btn small" data-tmenu="${t.id}">⋯</button></div>`).join("") || `<p class="muted">No saved tracks. Tap ⏺ Track to record your walk.</p>`;
  }
  openSheet(`<h2>Saved</h2>${tabs}${body}`);
  $("sheet-body").onclick = async (e) => {
    const tab = e.target.closest("[data-tab]"); if (tab) { listTab = tab.dataset.tab; return renderList(); }
    const nn = e.target.closest("[data-note]"); if (nn) return openNoteView(nn.dataset.note);
    const ts = e.target.closest("[data-tshow]");
    if (ts) {
      const t = tracks.find((x) => x.id === ts.dataset.tshow);
      if (t.hidden) { t.hidden = false; await db.put("tracks", t); await renderTracks(); }
      if (t.points.length > 1) { closeSheet(); setFollow(false); map.fitBounds(L.latLngBounds(t.points.map((p) => [p[0], p[1]])).pad(0.15)); }
      return;
    }
    const tm = e.target.closest("[data-tmenu]"); if (tm) trackMenu(tm.dataset.tmenu);
  };
}
function trackMenu(id) {
  const t = tracks.find((x) => x.id === id);
  openSheet(`<h2>${esc(t.name)}</h2><div class="stack">
    <label class="f">Name<input type="text" id="t-name" value="${esc(t.name)}"></label>
    <label class="opt">Show on map<input type="checkbox" id="t-vis" ${t.hidden ? "" : "checked"}></label>
    <div class="row"><button class="btn" id="t-gpx">Export GPX</button><button class="btn danger" id="t-del">Delete</button></div>
    <div class="row"><button class="btn" id="t-back">Back</button><button class="btn primary" id="t-save">Save</button></div></div>`);
  $("t-back").onclick = () => { listTab = "tracks"; renderList(); };
  $("t-save").onclick = async () => { t.name = $("t-name").value.trim() || t.name; t.hidden = !$("t-vis").checked; await db.put("tracks", t); await renderTracks(); listTab = "tracks"; renderList(); };
  $("t-gpx").onclick = () => downloadFile(`${t.name.replace(/[^\w-]+/g, "_")}.gpx`, toGPX([], [t]), "application/gpx+xml");
  $("t-del").onclick = async () => { if (!confirm("Delete this track?")) return; await db.del("tracks", t.id); await renderTracks(); listTab = "tracks"; renderList(); };
}

// More menu
$("btn-menu").onclick = async () => {
  const est = navigator.storage?.estimate ? await navigator.storage.estimate() : null;
  const used = est ? `${(est.usage / 1048576).toFixed(0)} MB used on this phone` : "";
  openSheet(`<h2>More</h2><div class="stack">
    ${standalone() ? "" : `<button class="btn primary" id="m-home">📲 Put it on your home screen</button>`}
    <h3>Offline</h3>
    <button class="btn primary" id="m-offline">⬇ Save this area for offline</button>
    <small class="muted">Downloads the map and property lines for what's on screen so they work with no signal. Do it at home on Wi-Fi before a trip.</small>
    <button class="btn" id="m-areas">Saved areas</button>
    <label class="opt">Auto-save around me while I have signal<input type="checkbox" id="m-auto" ${S.autoSave ? "checked" : ""}></label>
    <h3>Backup &amp; share</h3>
    <div class="row"><button class="btn" id="m-backup">Backup (all)</button><button class="btn" id="m-gpx">Export GPX</button></div>
    <button class="btn" id="m-import">Import file (backup, GPX, KML, GeoJSON)</button>
    <small class="muted">KML/GeoJSON polygons show as pink boundaries — handy for a lease map or your own surveyed lines.</small>
    <h3>Property data</h3>
    <button class="btn" id="m-cover">Parcel coverage by county</button>
    <label class="opt">Keep screen on while tracking<input type="checkbox" id="m-wake" ${S.keepAwake ? "checked" : ""}></label>
    <button class="btn" id="m-clear">Clear cached property lines</button>
    <small class="muted">${used}. Notes, photos and tracks stay on this phone only — back them up now and then.<br>
    Property lines are county GIS data (via PASDA) and can be off by several yards. They are not a survey; when in doubt, trust posted signs.</small>
  </div>`);
  $("m-offline").onclick = () => saveOffline();
  $("m-areas").onclick = areasSheet;
  $("m-auto").onchange = async (e) => { S.autoSave = e.target.checked; await saveSettings(); };
  if ($("m-home")) $("m-home").onclick = () => installSheet();
  $("m-backup").onclick = backupAll;
  $("m-gpx").onclick = () => downloadFile(`hunt-map-${new Date().toISOString().slice(0, 10)}.gpx`, toGPX(notes, tracks.filter((t) => !t.active)), "application/gpx+xml");
  $("m-import").onclick = () => $("import-input").click();
  $("m-cover").onclick = coverageSheet;
  $("m-wake").onchange = async (e) => { S.keepAwake = e.target.checked; await saveSettings(); };
  $("m-clear").onclick = async () => { await P.clearCache(); parcelLayer.clearLayers(); sglLayer.clearLayers(); scheduleLoad(); toast("Cleared"); closeSheet(); };
};

function coverageSheet() {
  const have = new Set(P.coverage());
  const rows = P.allCounties().map((c) => `<div class="opt"><span>${have.has(c) ? "✅" : "⬜"} ${c}</span>${have.has(c) ? "" : `<button class="btn small" data-cust="${c}">Add source</button>`}</div>`).join("");
  openSheet(`<h2>Parcel coverage</h2><p class="muted">${have.size} of 67 PA counties have free property-line data wired in. For a missing county, paste an ArcGIS parcel layer URL (…/FeatureServer/0 or …/MapServer/N) from that county's GIS site, or import a KML of your lines.</p>${rows}`);
  $("sheet-body").onclick = (e) => {
    const b = e.target.closest("[data-cust]"); if (!b) return;
    const c = b.dataset.cust;
    openSheet(`<h2>${c} County parcels</h2><div class="stack"><label class="f">ArcGIS layer URL<input type="url" id="c-url" placeholder="https://…/FeatureServer/0"></label>
      <div class="row"><button class="btn" id="c-back">Back</button><button class="btn primary" id="c-save">Test &amp; save</button></div></div>`);
    $("c-back").onclick = coverageSheet;
    $("c-save").onclick = async () => {
      const url = $("c-url").value.trim();
      try {
        const j = await (await fetch(url.replace(/\/+$/, "") + "?f=json")).json();
        if (j.geometryType !== "esriGeometryPolygon") throw new Error("That layer isn't polygons");
        await P.setCustomSource(c, url); toast(`Added ${c} County`); closeSheet(); scheduleLoad();
      } catch (err) { toast("Couldn't use that URL: " + err.message, 5000); }
    };
  };
}

// ---------------------------------------------------------------- offline area
function tileUrlsFor(bounds, zMin, zMax, base = S.base, labels = !!(BASES[S.base].labels && S.labels)) {
  const urls = [];
  const layers = [BASES[base].layer, ...(labels ? [labelsLayer] : [])];
  const tls = [];
  for (const l of layers) (l.eachLayer ? l.getLayers() : [l]).forEach((t) => tls.push(t));
  for (let z = zMin; z <= zMax; z++) {
    const nw = map.project(bounds.getNorthWest(), z).divideBy(256).floor();
    const se = map.project(bounds.getSouthEast(), z).divideBy(256).floor();
    for (let x = nw.x; x <= se.x; x++) for (let y = nw.y; y <= se.y; y++) {
      for (const t of tls) {
        if (z > (t.options.maxNativeZoom ?? 19)) continue;
        urls.push(L.Util.template(t._url, { s: "a", x, y, z, r: "" }));
      }
    }
  }
  return urls;
}
function areaUrls(a) {
  const b = L.latLngBounds([a.b[0], a.b[1]], [a.b[2], a.b[3]]);
  return tileUrlsFor(b, a.zMin, a.z, a.base, a.labels);
}
async function saveOffline(existing) {
  if (BASES[S.base].savable === false && !existing) return toast("Street map can't be saved offline — switch to Satellite or a Topo map first.", 5000);
  let area = existing;
  if (!area) {
    const b = map.getBounds();
    const zMin = Math.max(10, Math.floor(map.getZoom()) - 3);
    let zMax = 17;
    const mk = () => ({ id: uid(), t: Date.now(), b: [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()], zMin, z: zMax, base: S.base, labels: !!(BASES[S.base].labels && S.labels) });
    area = mk();
    while (areaUrls(area).length > 4000 && zMax > 14) { zMax--; area = mk(); }
    if (areaUrls(area).length > 4000) return toast("Area too big — zoom in a bit first", 4000);
    area.name = await placeName(b.getCenter());
  }
  const urls = areaUrls(area);
  openSheet(`<h2>Saving ${esc(area.name || "area")}…</h2><div class="stack"><div class="progress"><div id="p-bar"></div></div><small class="muted" id="p-txt">Starting…</small>
    <button class="btn" data-close>Hide (keeps going while the app is open)</button></div>`);
  const prog = (t, frac) => { const el = $("p-bar"); if (el) el.style.width = `${Math.round(frac * 100)}%`; const tx = $("p-txt"); if (tx) tx.textContent = t; };
  const tiles = await downloadTiles(area.id, urls, (d, f, n) => prog(`Map ${d}/${n}${f ? ` (${f} failed)` : ""}`, (0.8 * d) / n));
  const bounds = L.latLngBounds([area.b[0], area.b[1]], [area.b[2], area.b[3]]);
  const pr = await P.prefetch(bounds, (d, n) => prog(`Property lines ${d}/${n}`, 0.8 + (0.2 * d) / n));
  area.failed = tiles.failed + pr.failed;
  area.tiles = urls.length;
  const list = (await db.get("kv", "offlineAreas")) || [];
  const i = list.findIndex((x) => x.id === area.id);
  if (i >= 0) list[i] = area; else list.push(area);
  await db.put("kv", list, "offlineAreas");
  renderAreas();
  closeSheet();
  toast(area.failed ? `Saved, but ${area.failed} pieces failed — open Saved areas and tap Retry when you have signal.` : `Saved "${area.name}" for offline (zoom to ${area.z}).`, 6000);
}
// Prefer the service worker (survives closing the sheet); fall back to in-page.
function downloadTiles(id, urls, onProg) {
  if (sw()) {
    return new Promise((resolve) => {
      const h = (e) => {
        const m = e.data;
        if (m.type !== "save-progress" || m.id !== id) return;
        onProg(m.done, m.failed, m.total);
        if (m.final) { navigator.serviceWorker.removeEventListener("message", h); resolve({ failed: m.failed }); }
      };
      navigator.serviceWorker.addEventListener("message", h);
      sw().postMessage({ type: "save-tiles", id, urls });
    });
  }
  return (async () => {
    const cache = await caches.open("tiles-saved-v1");
    const work = urls.slice();
    let done = 0, failed = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (work.length) {
        const u = work.shift();
        try { if (!(await cache.match(u))) { const r = await fetch(u, { mode: "cors" }); if (r.ok) await cache.put(u, r); else failed++; } } catch (_) { failed++; }
        done++; if (done % 10 === 0) onProg(done, failed, urls.length);
      }
    }));
    onProg(done, failed, urls.length);
    return { failed };
  })();
}
async function placeName(ll) {
  const county = P.countyAt(ll.lat, ll.lng);
  const sgl = P.featuresAt(ll.lat, ll.lng).find((h) => h.kind === "sgl");
  const d = new Date().toLocaleDateString([], { month: "short", day: "numeric" });
  return sgl ? `${P.describe(sgl).title} (${d})` : county ? `${county} Co. area (${d})` : `Area (${d})`;
}

const areasLayer = L.layerGroup();
async function renderAreas() {
  const list = (await db.get("kv", "offlineAreas")) || [];
  areasLayer.clearLayers();
  for (const a of list) L.rectangle([[a.b[0], a.b[1]], [a.b[2], a.b[3]]], { color: "#64d2ff", weight: 1.5, dashArray: "6 6", fill: false, interactive: false }).addTo(areasLayer);
  return list;
}
async function areasSheet() {
  const list = await renderAreas();
  areasLayer.addTo(map);
  const rows = list.map((a) => `<div class="item"><span class="em">🗺️</span><div class="tx"><b>${esc(a.name || "Area")}</b>
    <small>${new Date(a.t).toLocaleDateString()} · ${BASES[a.base]?.name || a.base} to zoom ${a.z}${a.failed ? ` · <span style="color:var(--danger)">${a.failed} missing</span>` : ""}</small></div>
    <button class="btn small" data-ashow="${a.id}">Show</button>${a.failed ? `<button class="btn small" data-aretry="${a.id}">Retry</button>` : ""}<button class="btn small" data-adel="${a.id}">✕</button></div>`).join("");
  openSheet(`<h2>Saved areas</h2><p class="muted">Outlined in blue on the map while this is open. Places you walk with signal are also kept automatically.</p>
    ${rows || `<p class="muted">None yet. Frame an area on the map, then More ▸ Save this area.</p>`}`);
  $("sheet-body").onclick = async (e) => {
    const sh = e.target.closest("[data-ashow]"), rt = e.target.closest("[data-aretry]"), dl = e.target.closest("[data-adel]");
    const id = sh?.dataset.ashow || rt?.dataset.aretry || dl?.dataset.adel;
    const a = list.find((x) => x.id === id);
    if (!a) return;
    if (sh) { closeSheet(); setFollow(false); map.fitBounds([[a.b[0], a.b[1]], [a.b[2], a.b[3]]]); flashArea(a); }
    if (rt) saveOffline(a);
    if (dl) {
      if (!confirm(`Delete saved map for "${a.name}"?`)) return;
      const rest = list.filter((x) => x.id !== a.id);
      const keep = new Set(rest.flatMap(areaUrls));
      const urls = areaUrls(a).filter((u) => !keep.has(u));
      if (sw()) sw().postMessage({ type: "delete-tiles", urls });
      else { const c = await caches.open("tiles-saved-v1"); await Promise.all(urls.map((u) => c.delete(u))); }
      await db.put("kv", rest, "offlineAreas");
      areasSheet();
    }
  };
}
function flashArea(a) {
  areasLayer.addTo(map);
  setTimeout(() => map.removeLayer(areasLayer), 5000);
}

// ---------------------------------------------------------------- home-screen install
// The app installs as a home-screen icon (a PWA) — no app store. On iPhone this
// also protects the data: Safari can clear a plain website's storage after ~7
// days unused, but not an app added to the Home Screen.
let installEvt = null;
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; });
window.addEventListener("appinstalled", () => { installEvt = null; toast("Installed — open Hunt Map from your home screen", 5000); });
const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const UA = navigator.userAgent;
const isIOS = /iPad|iPhone|iPod/.test(UA) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const isAndroid = /Android/.test(UA);
const inAppBrowser = /FBAN|FBAV|FB_IAB|Instagram|Line\/|Snapchat|Twitter|; wv\)|GSA\//.test(UA);

function platform() {
  if (inAppBrowser) return "inapp";
  if (isIOS) return /CriOS|FxiOS|EdgiOS/.test(UA) ? "ios-other" : "ios-safari";
  if (isAndroid) return /SamsungBrowser/.test(UA) ? "samsung" : /Firefox/.test(UA) ? "android-firefox" : "android-chrome";
  return "desktop";
}
const step = (n, html) => `<div class="step"><span class="num">${n}</span><div>${html}</div></div>`;
const key = (t) => `<span class="key">${t}</span>`;
const SHARE_IOS = `<svg class="ikon" viewBox="0 0 24 24"><path d="M12 3 8 7h3v8h2V7h3l-4-4zM5 10v10h14V10h-3v2h1v6H7v-6h1v-2H5z"/></svg>`;

function installSteps(pf) {
  switch (pf) {
    case "inapp":
      return `<p>You opened this inside another app's browser, which can't add it to your home screen.</p>
        ${step(1, `Tap ${key("⋯")} or ${key("⋮")} in the corner and pick <b>Open in browser</b> (Chrome or Safari).`)}
        ${step(2, `Then come back to <b>More ▸ Put it on your home screen</b>.`)}
        <button class="btn" id="i-copy">Copy link</button>`;
    case "ios-safari":
      return `${step(1, `Tap the <b>Share</b> button ${key(SHARE_IOS)} at the bottom of Safari (top right on iPad).`)}
        ${step(2, `Scroll down and tap ${key("Add to Home Screen ⊞")}. If you don't see it, tap <b>Edit Actions</b> and add it.`)}
        ${step(3, `Tap ${key("Add")} (top right). Leave “Open as Web App” on.`)}
        ${step(4, `Close Safari and open <b>Hunt Map</b> from your home screen. Allow location when it asks.`)}
        <div class="tip">⚠️ On iPhone the home-screen app keeps <b>its own</b> notes, separate from Safari. Install it before you start saving notes — or use More ▸ Backup here, then Import in the app.</div>`;
    case "ios-other":
      return `${step(1, `Tap the <b>Share</b> button ${key(SHARE_IOS)} (in Chrome it's in the address bar or the ${key("⋯")} menu).`)}
        ${step(2, `Tap ${key("Add to Home Screen")}. Not there? Open this page in <b>Safari</b> and do it from there (older iPhones only allow Safari).`)}
        ${step(3, `Open <b>Hunt Map</b> from your home screen and allow location.`)}
        <div class="tip">⚠️ The home-screen app keeps its own notes, separate from this browser. Install before saving notes, or Backup ▸ Import to move them.</div>`;
    case "samsung":
      return `${step(1, `Tap the menu ${key("≡")} at the bottom right.`)}
        ${step(2, `Tap ${key("Add page to")} → ${key("Home screen")} (or ${key("Install")} if offered).`)}
        ${step(3, `Open <b>Hunt Map</b> from your home screen.`)}`;
    case "android-firefox":
      return `${step(1, `Tap the menu ${key("⋮")}.`)}
        ${step(2, `Tap ${key("Install")} or ${key("Add to Home screen")}.`)}
        ${step(3, `Open <b>Hunt Map</b> from your home screen.`)}`;
    case "android-chrome":
      return `${step(1, `Tap the menu ${key("⋮")} at the top right of Chrome.`)}
        ${step(2, `Tap ${key("Add to Home screen")} or ${key("Install app")}, then ${key("Install")}.`)}
        ${step(3, `Open <b>Hunt Map</b> from your home screen. Your notes and saved maps come with it.`)}`;
    default:
      return `<p>Open this page on your phone, then:</p>
        <h3>iPhone (Safari)</h3>${step(1, `Share ${key(SHARE_IOS)} → ${key("Add to Home Screen")} → ${key("Add")}`)}
        <h3>Android (Chrome)</h3>${step(1, `Menu ${key("⋮")} → ${key("Add to Home screen")} / ${key("Install app")}`)}
        <button class="btn" id="i-copy">Copy link to text yourself</button>`;
  }
}

function installSheet({ firstRun = false } = {}) {
  if (standalone()) {
    openSheet(`<h2>📲 Installed</h2><p>You're running Hunt Map from your home screen. Nothing else to do.</p><button class="btn primary" data-close>OK</button>`);
    return;
  }
  const pf = platform();
  openSheet(`<h2>📲 Put Hunt Map on your home screen</h2><div class="stack">
    <p class="muted" style="margin:0">It opens full-screen like a regular app, works with no signal, and keeps your notes safe. No app store needed.</p>
    ${installEvt ? `<button class="btn primary" id="i-install">Install now (one tap)</button><p class="muted" style="margin:0">Or do it by hand:</p>` : ""}
    ${installSteps(pf)}
    ${firstRun ? `<div class="tip">Before a trip, save the areas you'll hunt while you have Wi-Fi: frame the map, then More ▸ Save this area.</div>` : ""}
    <button class="btn ${installEvt ? "" : "primary"}" data-close>${firstRun ? "Later" : "Close"}</button></div>`);
  if ($("i-install")) $("i-install").onclick = async () => {
    installEvt.prompt();
    const r = await installEvt.userChoice.catch(() => null);
    installEvt = null;
    closeSheet();
    if (r && r.outcome === "accepted") toast("Installing… then open Hunt Map from your home screen", 5000);
  };
  if ($("i-copy")) $("i-copy").onclick = async () => {
    try { await navigator.clipboard.writeText(location.href); toast("Link copied"); }
    catch (_) { prompt("Copy this link:", location.href); }
  };
}

// ---------------------------------------------------------------- backup / import
async function blobToDataURL(b) { return new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); }); }
async function backupAll() {
  const out = { app: "hunt-map", version: 1, exported: new Date().toISOString(), notes: [], tracks: tracks.filter((t) => !t.active), imported, settings: S };
  for (const n of notes) out.notes.push({ ...n, photo: n.photo ? await blobToDataURL(n.photo) : null });
  downloadFile(`hunt-map-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(out), "application/json");
}
$("import-input").onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f) return;
  try {
    const r = await parseImport(f);
    let msg = [];
    for (const n of r.notes) {
      if (typeof n.photo === "string") n.photo = await (await fetch(n.photo)).blob();
      if (!notes.some((x) => x.id === n.id)) await db.put("notes", n);
    }
    for (const t of r.tracks) await db.put("tracks", t);
    for (const b of r.extraBoundaries || []) if (!imported.some((x) => x.name === b.name)) imported.push(b);
    if (r.extraBoundaries?.length) { await db.put("kv", imported, "imported"); await loadImported(); }
    if (r.boundaries) { imported.push(r.boundaries); await db.put("kv", imported, "imported"); await loadImported(); }
    if (r.notes.length) msg.push(`${r.notes.length} notes`);
    if (r.tracks.length) msg.push(`${r.tracks.length} tracks`);
    if (r.boundaries) msg.push(`boundaries "${r.boundaries.name}"`);
    await renderNotes(); await renderTracks();
    closeSheet();
    toast(msg.length ? `Imported ${msg.join(", ")}` : "Nothing found to import", 4000);
    if (r.boundaries) { const bb = importLayer.getBounds(); if (bb.isValid()) map.fitBounds(bb); }
  } catch (err) { toast("Import failed: " + err.message, 5000); }
};

// ---------------------------------------------------------------- toast
let toastT;
function toast(msg, ms = 2500) {
  const t = $("toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.add("hidden"), ms);
}

// ---------------------------------------------------------------- boot
(async function boot() {
  S = { ...DEFAULTS, ...((await db.get("kv", "settings")) || {}) };
  applyLayerToggles();
  const v = await db.get("kv", "view");
  if (v) map.setView([v.lat, v.lng], v.z); else map.setView([40.95, -77.75], 8); // PA
  await Promise.all([renderNotes(), renderTracks(), loadImported()]);
  // Resume a track that was in progress when the page was closed.
  const open = tracks.find((t) => t.active);
  if (open) {
    rec = open;
    liveTrackLine.setLatLngs(rec.points.map((p) => [p[0], p[1]]));
    $("btn-track").classList.add("rec");
    $("btn-track").querySelector("span:last-child").textContent = "Stop";
    $("trackbar").classList.remove("hidden");
    tickTrack();
    if (S.keepAwake) acquireWake();
    toast("Resumed recording " + rec.name);
  }
  try {
    const perm = await navigator.permissions?.query({ name: "geolocation" });
    if (perm?.state === "granted" || open) startGPS();
    else toast("Tap ◎ to show your location", 4000);
  } catch (_) { startGPS(); }
  persist();
  if (!navigator.onLine) setNet(false);
  // First visit on a phone (not yet installed): show how to install.
  if ((isIOS || isAndroid) && !standalone() && !(await db.get("kv", "installTipShown"))) {
    await db.put("kv", true, "installTipShown");
    setTimeout(() => installSheet({ firstRun: true }), 1500); // give Chrome a moment to offer one-tap install
  }
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("sw.js");
})();

window.huntmap = { map, P }; // for debugging from the console
