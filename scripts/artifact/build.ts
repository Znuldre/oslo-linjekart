/**
 * Bygger artefaktutgaven av linjekartet til artifact/dist/:
 *   index.html (CSS og JS innebygd), data/{lines,stations,pois}.json, img/ (bilder med kreditering) og fonts/.
 * Kjør: node scripts/artifact/build.ts [--no-images]
 *
 * Artefakten kan ikke hente noe fra andre verter, så alt den viser må ligge i disse filene:
 * skjematisk og geografisk geometri regnes ut her, og bilder av severdigheter lastes ned fra
 * Wikimedia Commons med opphavsperson og lisens (bare fritt lisensierte filer tas med).
 */
import { mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import type { Line, Station, SchematicLayout, GeometryCollection, Poi, LineFeature } from "../../src/lib/types.ts";
import { buildSegments, linePathD, nodeRadius } from "../../src/components/map/geometry.ts";
import { readJson, data, content, ROOT, listJson } from "../pipeline/lib/io.ts";
import { fetchJson, Limiter, USER_AGENT, sleep } from "../pipeline/lib/http.ts";

const SRC = join(ROOT, "artifact", "src");
const DIST = join(ROOT, "artifact", "dist");
const IMG_CACHE = join(ROOT, ".cache", "artifact-img");
const NO_IMAGES = process.argv.includes("--no-images");
const THUMB_WIDTH = 330; // standardbredde hos Wikimedia; andre bredder avvises

type Pt = [number, number];
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

/* ---------- les grunnlaget ---------- */
const lines = readJson<Line[]>(data("lines.json"));
const layout = readJson<SchematicLayout>(content("layout", "oslo.json"));
const geometry = readJson<GeometryCollection>(data("geometry.geojson"));
const stations = listJson(data("stations"))
  .map((f) => readJson<Station>(data("stations", f)))
  .sort((a, b) => a.slug.localeCompare(b.slug));
const idx = new Map(stations.map((s, i) => [s.id, i]));
const nodeOf = new Map(layout.nodes.flatMap((n) => n.stationIds.map((id) => [id, n] as const)));

/* ---------- geografisk projeksjon ---------- */
const lat0 = stations.reduce((a, s) => a + s.lat, 0) / stations.length;
const kx = Math.cos((lat0 * Math.PI) / 180);
const GEO_W = layout.viewBox[0];
const GEO_MARGIN = 110;
const xs = stations.map((s) => s.lon * kx);
const ys = stations.map((s) => -s.lat);
const minX = Math.min(...xs);
const minY = Math.min(...ys);
const geoScale = (GEO_W - 2 * GEO_MARGIN) / (Math.max(...xs) - minX);
const GEO_H = Math.round((Math.max(...ys) - minY) * geoScale + 2 * GEO_MARGIN);
const project = (lon: number, lat: number): Pt => [GEO_MARGIN + (lon * kx - minX) * geoScale, GEO_MARGIN + (-lat - minY) * geoScale];

/** Douglas–Peucker uten rekursjon. */
function simplify(points: Pt[], eps: number): Pt[] {
  if (points.length < 3) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: [number, number][] = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const [ax, ay] = points[a];
    const [bx, by] = points[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy) || 1;
    let worst = -1;
    let worstD = eps;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * (points[i][0] - ax) - dx * (points[i][1] - ay)) / len;
      if (d > worstD) {
        worstD = d;
        worst = i;
      }
    }
    if (worst > 0) {
      keep[worst] = 1;
      stack.push([a, worst], [worst, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

const toPath = (pts: Pt[]) => pts.map((p, i) => `${i ? "L" : "M"}${r1(p[0])} ${r1(p[1])}`).join("");

const geoByLine = new Map<string, string[]>();
for (const f of geometry.features) {
  if (f.properties.kind !== "line") continue;
  const lf = f as LineFeature;
  const pts = simplify(lf.geometry.coordinates.map(([lon, lat]) => project(lon, lat)), 0.9);
  const list = geoByLine.get(lf.properties.lineCode) ?? [];
  list.push(toPath(pts));
  geoByLine.set(lf.properties.lineCode, list);
}

/* ---------- linjer ---------- */
const segs = buildSegments(layout);
const outLines = lines.map((l) => {
  // Én sekvens per retning (den lengste), slik linjesiden i nettutgaven viser dem
  const dirs = new Map<string, Line["stopSequences"][number]>();
  for (const s of l.stopSequences) {
    const cur = dirs.get(s.directionType);
    if (!cur || s.stationIds.length > cur.stationIds.length) dirs.set(s.directionType, s);
  }
  return {
    code: l.publicCode,
    id: l.id,
    mode: l.mode,
    colour: l.colour,
    text: l.textOnColour,
    termini: l.termini,
    stopCount: new Set(l.stopSequences.flatMap((s) => s.stationIds)).size,
    dirs: [...dirs.values()].map((s) => ({
      towards: stations[idx.get(s.stationIds[s.stationIds.length - 1])!].name,
      stops: s.stationIds.map((id) => idx.get(id)!),
    })),
    path: linePathD(l.publicCode, segs),
    geo: (geoByLine.get(l.publicCode) ?? []).join(""),
  };
});

/* ---------- severdigheter ---------- */
const poiIndex = new Map<string, number>();
const pois: Poi[] = [];
for (const s of stations) {
  for (const p of s.pois) {
    if (!poiIndex.has(p.id)) {
      poiIndex.set(p.id, pois.length);
      pois.push(p);
    }
  }
}

interface ImageInfo {
  file: string; // filnavn i img/
  by: string;
  lic: string;
  url: string; // filside på Commons
}

function commonsFile(url: string): string | null {
  try {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    let m = path.match(/\/wikipedia\/commons\/thumb\/[0-9a-f]\/[0-9a-f]{2}\/([^/]+)\//);
    if (m) return m[1];
    m = path.match(/\/wikipedia\/commons\/[0-9a-f]\/[0-9a-f]{2}\/([^/]+)$/);
    if (m) return m[1];
    m = path.match(/\/wiki\/Special:FilePath\/(.+)$/);
    if (m && u.hostname === "commons.wikimedia.org") return m[1];
  } catch {
    /* ugyldig adresse */
  }
  return null;
}

const FREE_LICENCE = /^(cc[ -]|cc0|public domain|pd[ -]|gfdl|fal\b|attribution|no restrictions|kopimi|ogl|nlod)/i;

function plainText(html: string): string {
  return html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

async function collectImages(): Promise<Map<string, ImageInfo>> {
  const out = new Map<string, ImageInfo>(); // POI-id → bilde
  if (NO_IMAGES) return out;
  mkdirSync(IMG_CACHE, { recursive: true });
  const manifestPath = join(IMG_CACHE, "manifest.json");
  const manifest: Record<string, ImageInfo | { skip: string }> = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : {};

  const wanted = new Map<string, string[]>(); // Commons-fil → POI-id-er
  for (const p of pois) {
    const file = p.image ? commonsFile(p.image.url) : null;
    // Logoer er varemerker, ikke bilder av stedet: da vises heller plassholderen
    if (file && !/logo/i.test(file)) wanted.set(file, [...(wanted.get(file) ?? []), p.id]);
  }

  const missing = [...wanted.keys()].filter((f) => {
    const m = manifest[f];
    return !m || ("file" in m && !existsSync(join(IMG_CACHE, m.file)));
  });
  const limiter = new Limiter(1, 300);
  for (let i = 0; i < missing.length; i += 40) {
    const batch = missing.slice(i, i + 40);
    const params = new URLSearchParams({
      action: "query",
      titles: batch.map((f) => `File:${f}`).join("|"),
      prop: "imageinfo",
      iiprop: "url|extmetadata",
      iiurlwidth: String(THUMB_WIDTH),
      iiextmetadatafilter: "Artist|LicenseShortName",
      format: "json",
      formatversion: "2",
    });
    const res = await fetchJson<{
      query?: {
        normalized?: { from: string; to: string }[];
        pages?: { title: string; missing?: boolean; imageinfo?: { thumburl?: string; descriptionurl?: string; extmetadata?: Record<string, { value: string }> }[] }[];
      };
    }>(`https://commons.wikimedia.org/w/api.php?${params}`, { ttl: 30 * 24 * 3600 * 1000, limiter, retries: 3, label: `commons ${i}` });
    const byTitle = new Map((res.query?.pages ?? []).map((p) => [p.title, p]));
    const norm = new Map((res.query?.normalized ?? []).map((n) => [n.from, n.to]));
    for (const file of batch) {
      const title = norm.get(`File:${file}`) ?? `File:${file}`.replace(/_/g, " ");
      const info = byTitle.get(title)?.imageinfo?.[0];
      const lic = info?.extmetadata?.LicenseShortName?.value ?? "";
      if (!info?.thumburl || !info.descriptionurl) {
        manifest[file] = { skip: "ikke funnet på Commons" };
        continue;
      }
      if (!FREE_LICENCE.test(lic)) {
        manifest[file] = { skip: `lisens ikke gjenkjent som fri: ${lic || "ukjent"}` };
        continue;
      }
      let by = plainText(info.extmetadata?.Artist?.value ?? "");
      if (!by) by = "Wikimedia Commons";
      if (by.length > 70) by = by.slice(0, 67).trimEnd() + "…";
      try {
        await sleep(250);
        const resp = await fetch(info.thumburl, { headers: { "User-Agent": USER_AGENT } });
        if (!resp.ok) throw new Error(String(resp.status));
        const ext = EXT[(resp.headers.get("content-type") ?? "").split(";")[0]];
        if (!ext) throw new Error(`uventet type ${resp.headers.get("content-type")}`);
        const name = `${createHash("sha1").update(file).digest("hex").slice(0, 12)}.${ext}`;
        writeFileSync(join(IMG_CACHE, name), Buffer.from(await resp.arrayBuffer()));
        manifest[file] = { file: name, by, lic, url: info.descriptionurl };
      } catch (e) {
        console.warn(`  bilde hoppet over (${file}): ${(e as Error).message}`);
      }
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 1));
    console.log(`[bilder] ${Math.min(i + 40, missing.length)}/${missing.length} nye hentet`);
  }

  let skipped = 0;
  for (const [file, ids] of wanted) {
    const m = manifest[file];
    if (m && "file" in m && existsSync(join(IMG_CACHE, m.file))) for (const id of ids) out.set(id, m);
    else skipped++;
  }
  console.log(`[bilder] ${new Set([...out.values()].map((v) => v.file)).size} bilder med kreditering, ${skipped} uten fri lisens eller utilgjengelige`);
  return out;
}

const images = await collectImages();

/* ---------- skriv dist ---------- */
rmSync(DIST, { recursive: true, force: true });
for (const d of ["data", "img", "fonts"]) mkdirSync(join(DIST, d), { recursive: true });

const outPois = pois.map((p, i) => {
  const img = images.get(p.id);
  return {
    i,
    id: p.id,
    name: p.name,
    cat: p.category,
    sum: p.summary && (p.summary.nb || p.summary.en) ? p.summary : undefined,
    wiki: p.wikipedia && (p.wikipedia.nb || p.wikipedia.en) ? p.wikipedia : undefined,
    web: p.website && /^https:\/\//.test(p.website) ? p.website : undefined,
    img: img ? `img/${img.file}` : undefined,
    credit: img ? { by: img.by, lic: img.lic, url: img.url } : undefined,
  };
});
for (const file of new Set([...images.values()].map((v) => v.file))) copyFileSync(join(IMG_CACHE, file), join(DIST, "img", file));

const unknown = (v: string) => v === "UNKNOWN";
// Bare linjenes egentlige endestasjoner regnes som endestasjon; vendepunkt for kortkjøringer (Bjørvika, Korsgata) gjør det ikke
const terminusNames = new Set(lines.flatMap((l) => l.termini));
const outStations = stations.map((s, i) => {
  const node = nodeOf.get(s.id);
  if (!node) throw new Error(`Stasjon ${s.slug} mangler i layouten`);
  const [gx, gy] = project(s.lon, s.lat);
  const kind = terminusNames.has(s.name) ? "terminus" : s.lineCodes.length > 1 ? "interchange" : "stop";
  const a = s.accessibility;
  const noAcc = unknown(a.wheelchairAccess) && unknown(a.stepFreeAccess) && unknown(a.liftFreeAccess) && unknown(a.escalatorFreeAccess);
  const next: Record<string, { to: string; p: number | null; n: number | null }[]> = {};
  for (const [code, list] of Object.entries(s.neighbours)) {
    next[code] = list.map((n) => ({ to: n.towards, p: n.prev ? idx.get(n.prev) ?? null : null, n: n.next ? idx.get(n.next) ?? null : null }));
  }
  return {
    i,
    id: s.id,
    slug: s.slug,
    name: s.name,
    lat: s.lat,
    lon: s.lon,
    modes: s.modes,
    lines: s.lineCodes,
    x: node.x,
    y: node.y,
    r: nodeRadius({ ...node, kind }, s.lineCodes.length),
    kind,
    label: { a: node.label.anchor, dx: r2(node.label.dx / 11.5), dy: r2(node.label.dy / 11.5) },
    gx: r1(gx),
    gy: r1(gy),
    hub: s.hubMinutes,
    next,
    transfers: s.transfers.map((t) => ({ mode: t.mode, name: t.name, dist: t.distanceM, lines: t.lines.map((l) => l.publicCode) })),
    pois: s.pois.map((p) => [poiIndex.get(p.id)!, p.walk.distanceM, p.walk.durationS]),
    linked: s.linked.map((l) => [idx.get(l.stationId)!, l.distanceM]).filter((l) => l[0] !== undefined),
    acc: noAcc ? null : { wheelchair: a.wheelchairAccess, stepFree: a.stepFreeAccess, lift: a.liftFreeAccess, escalator: a.escalatorFreeAccess },
  };
});

/** Én post per linje, så filen er lesbar og gir små diffs. */
const writeRecords = (name: string, records: unknown[]) =>
  writeFileSync(join(DIST, "data", name), "[\n" + records.map((r) => JSON.stringify(r)).join(",\n") + "\n]\n");
writeRecords("lines.json", outLines);
writeRecords("stations.json", outStations);
writeRecords("pois.json", outPois);

for (const f of ["TIDUI-Regular.woff2", "TIDUI-Medium.woff2"]) copyFileSync(join(ROOT, "public", "fonts", f), join(DIST, "fonts", f));

const extra = readJson<{ nb: Record<string, string>; en: Record<string, string> }>(join(SRC, "strings.json"));
const build = {
  i18n: {
    nb: { ...readJson<Record<string, string>>(content("i18n", "nb.json")), ...extra.nb },
    en: { ...readJson<Record<string, string>>(content("i18n", "en.json")), ...extra.en },
  },
  meta: { schematic: layout.viewBox, geo: [GEO_W, GEO_H], built: new Date().toISOString().slice(0, 10) },
};
const html = readFileSync(join(SRC, "index.template.html"), "utf8")
  .replace("/*__CSS__*/", () => readFileSync(join(SRC, "app.css"), "utf8"))
  .replace('"__BUILD__"', () => JSON.stringify(build).replace(/</g, "\\u003c"))
  .replace("/*__JS__*/", () => readFileSync(join(SRC, "app.js"), "utf8"));
writeFileSync(join(DIST, "index.html"), html);

const size = (p: string) => Math.round(readFileSync(p).length / 1024);
const imgFiles = readdirSync(join(DIST, "img"));
console.log(
  `[artefakt] index.html ${size(join(DIST, "index.html"))} kB, lines ${size(join(DIST, "data", "lines.json"))} kB, stations ${size(join(DIST, "data", "stations.json"))} kB, pois ${size(join(DIST, "data", "pois.json"))} kB, ${imgFiles.length} bilder (${Math.round(imgFiles.reduce((a, f) => a + readFileSync(join(DIST, "img", f)).length, 0) / 1024)} kB)`,
);
console.log(`[artefakt] ${stations.length} stopp, ${outLines.length} linjer, ${pois.length} severdigheter, geo ${GEO_W}×${GEO_H} → ${DIST}`);
