// GPX export, and import of backups / GPX / KML / GeoJSON.
import { uid } from "./db.js";
import { distance } from "./geo.js";

const x = (s) => String(s ?? "").replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" }[c]));

export function toGPX(notes, tracks) {
  const wpts = notes.map((n) => `  <wpt lat="${n.lat}" lon="${n.lng}">
    <time>${new Date(n.created).toISOString()}</time>
    <name>${x(n.title || n.type)}</name>
    ${n.text ? `<desc>${x(n.text)}</desc>` : ""}
    <type>${x(n.type)}</type>
  </wpt>`).join("\n");
  const trks = tracks.map((t) => `  <trk><name>${x(t.name)}</name><trkseg>
${t.points.map((p) => `    <trkpt lat="${p[0]}" lon="${p[1]}"><time>${new Date(p[2]).toISOString()}</time></trkpt>`).join("\n")}
  </trkseg></trk>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Hunt Map" xmlns="http://www.topografix.com/GPX/1/1">
${wpts}
${trks}
</gpx>
`;
}

export async function downloadFile(name, content, type) {
  const blob = new Blob([content], { type });
  const file = new File([blob], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === "AbortError") return; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

function trackFrom(name, pts) {
  let dist = 0;
  for (let i = 1; i < pts.length; i++) dist += distance(pts[i - 1], pts[i]);
  const t0 = pts[0]?.[2] || Date.now();
  return { id: uid(), name, start: t0, end: pts[pts.length - 1]?.[2] || t0, points: pts, dist, active: false };
}

function parseGPX(doc) {
  const notes = [...doc.getElementsByTagName("wpt")].map((w) => ({
    id: uid(),
    lat: +w.getAttribute("lat"), lng: +w.getAttribute("lon"),
    title: w.getElementsByTagName("name")[0]?.textContent || "",
    text: w.getElementsByTagName("desc")[0]?.textContent || w.getElementsByTagName("cmt")[0]?.textContent || "",
    type: w.getElementsByTagName("type")[0]?.textContent || "other",
    created: Date.parse(w.getElementsByTagName("time")[0]?.textContent) || Date.now(),
  }));
  const tracks = [...doc.getElementsByTagName("trk")].map((t) => {
    const pts = [...t.getElementsByTagName("trkpt")].map((p) => [+p.getAttribute("lat"), +p.getAttribute("lon"), Date.parse(p.getElementsByTagName("time")[0]?.textContent) || 0, 0]);
    return trackFrom(t.getElementsByTagName("name")[0]?.textContent || "Imported track", pts);
  }).filter((t) => t.points.length > 1);
  return { notes, tracks };
}

const kmlCoords = (s) => s.trim().split(/\s+/).map((c) => c.split(",").map(Number)).filter((c) => c.length >= 2 && !isNaN(c[0]));

function parseKML(doc, fileName) {
  const features = [];
  const notes = [];
  for (const pm of doc.getElementsByTagName("Placemark")) {
    const name = pm.getElementsByTagName("name")[0]?.textContent || "";
    const desc = pm.getElementsByTagName("description")[0]?.textContent || "";
    for (const poly of pm.getElementsByTagName("Polygon")) {
      const outer = poly.getElementsByTagName("outerBoundaryIs")[0]?.getElementsByTagName("coordinates")[0];
      if (!outer) continue;
      const rings = [kmlCoords(outer.textContent).map((c) => [c[0], c[1]])];
      for (const inner of poly.getElementsByTagName("innerBoundaryIs")) {
        const c = inner.getElementsByTagName("coordinates")[0];
        if (c) rings.push(kmlCoords(c.textContent).map((q) => [q[0], q[1]]));
      }
      features.push({ type: "Feature", properties: { name }, geometry: { type: "Polygon", coordinates: rings } });
    }
    for (const ls of pm.getElementsByTagName("LineString")) {
      const c = ls.getElementsByTagName("coordinates")[0];
      if (c) features.push({ type: "Feature", properties: { name }, geometry: { type: "LineString", coordinates: kmlCoords(c.textContent).map((q) => [q[0], q[1]]) } });
    }
    const pt = pm.getElementsByTagName("Point")[0];
    if (pt) {
      const [lng, lat] = kmlCoords(pt.getElementsByTagName("coordinates")[0].textContent)[0];
      notes.push({ id: uid(), lat, lng, title: name, text: desc.replace(/<[^>]+>/g, " ").trim(), type: "other", created: Date.now() });
    }
  }
  return { notes, tracks: [], boundaries: features.length ? { name: fileName, data: { type: "FeatureCollection", features } } : null };
}

export async function parseImport(file) {
  const text = await file.text();
  const name = file.name.replace(/\.[^.]+$/, "");
  const head = text.slice(0, 400).trim();
  if (head.startsWith("{")) {
    const j = JSON.parse(text);
    if (j.app === "hunt-map") return { notes: j.notes || [], tracks: (j.tracks || []).map((t) => ({ ...t, active: false })), boundaries: null, extraBoundaries: j.imported };
    if (j.type === "FeatureCollection" || j.type === "Feature") {
      const fc = j.type === "Feature" ? { type: "FeatureCollection", features: [j] } : j;
      const notes = fc.features.filter((f) => f.geometry?.type === "Point").map((f) => ({
        id: uid(), lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1],
        title: f.properties?.name || f.properties?.title || "", text: f.properties?.description || "", type: "other", created: Date.now(),
      }));
      const shapes = fc.features.filter((f) => f.geometry && f.geometry.type !== "Point");
      return { notes, tracks: [], boundaries: shapes.length ? { name, data: { type: "FeatureCollection", features: shapes } } : null };
    }
    throw new Error("Unrecognized JSON");
  }
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("Not valid XML");
  if (doc.getElementsByTagName("gpx").length) return { ...parseGPX(doc), boundaries: null };
  if (doc.getElementsByTagName("kml").length || doc.getElementsByTagName("Placemark").length) return parseKML(doc, name);
  throw new Error("Unsupported file (use a backup .json, .gpx, .kml or .geojson)");
}
