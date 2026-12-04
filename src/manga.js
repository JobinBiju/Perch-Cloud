// Manga, through MangaDex (https://api.mangadex.org): the series a home follows, and what the portal and the devices
// need to find and read them. MangaDex answers only its own site's pages (no CORS), wants an honest User-Agent, and
// its page images are progressive JPEGs a small device cannot decode, so all of it goes through here.
//   GET /v1/manga                    the series followed: {items: [{id, title, t} | {id, del: 1, t}]}
//   PUT /v1/manga/<id>  {title}      follow; DELETE unfollows (a tombstone; the newer t wins, as with notes)
//   GET /v1/manga/search?q=          {items: [{id, title, status, latest, cover}]}, for the portal
//   GET /v1/manga/cover/<id>         the series' cover, for the device
//   GET /v1/manga/<id>/chapters      the newest 20 English chapters that have pages: {items: [{c, n, title, pages, t}]}
//   GET /v1/manga/page/<c>/<i>       page i (from 1) of chapter c, for the device
//   POST /v1/manga/<id>/session      what a device read in one sitting; GET /v1/manga/sessions and /v1/manga/progress show it
const API = "https://api.mangadex.org";
let UA = "PerchSync/1";   // MangaDex asks for an honest User-Agent; set MANGA_UA in wrangler.toml [vars] to add a contact address of your own
const CORS = {"access-control-allow-origin": "*", "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS", "access-control-allow-headers": "authorization, content-type"};
const json = (body, status = 200, cache = "no-store") => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json", "cache-control": cache, ...CORS}});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_FOLLOWS = 64, TOMB_DAYS = 180, CHAPTERS = 20;

// The devices' fonts are Latin, so a title keeps only what they can draw
const latin = (v, n) => String(v || "").normalize("NFKC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/[^ -~ -ɏ]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
function titleOf(a) {   // English, else the romanised Japanese, else any alternative title in either
  const alt = k => (a.altTitles || []).map(t => t[k]).find(Boolean);
  for (const t of [a.title?.en, a.title?.["ja-ro"], alt("en"), alt("ja-ro"), ...Object.values(a.title || {})]) { const s = latin(t, 120); if (s) return s; }
  return "";
}
// one request to MangaDex. A 429 is passed on with its wait, so the caller backs off instead of trying again at once
async function dex(path) {
  const r = await fetch(API + path, {headers: {"user-agent": UA, accept: "application/json"}});
  if (r.status === 429) { const e = new Error("MangaDex is busy"); e.status = 429; e.retry = r.headers.get("retry-after") || r.headers.get("x-ratelimit-retry-after") || "60"; throw e; }
  if (!r.ok) { const e = new Error("MangaDex answered " + r.status); e.status = r.status === 404 ? 404 : 502; throw e; }
  return r.json();
}
// answers that many requests share are kept at the edge for a while: no KV write, and MangaDex is asked less
async function cached(ctx, key, seconds, make) {
  const k = new Request("https://perch.cache/" + key), hit = await caches.default.match(k).catch(() => null);
  if (hit) return hit;
  const res = await make();
  if (res.status === 200) { const c = res.clone(); c.headers.set("cache-control", "public, max-age=" + seconds); ctx.waitUntil(caches.default.put(k, c).catch(() => {})); }
  return res;
}

async function follows(req, env, home, id) {
  const prefix = home + ":manga:", now = Math.floor(Date.now() / 1000);
  const list = async () => { const out = []; let cursor; do { const l = await env.PERCH.list({prefix, cursor}); out.push(...l.keys); cursor = l.list_complete ? null : l.cursor; } while (cursor); return out; };
  if (!id) {
    if (req.method !== "GET") return json({error: "method"}, 405);
    return json({items: (await list()).filter(k => k.metadata).map(k => ({id: k.name.slice(prefix.length), ...k.metadata})).sort((a, b) => a.id < b.id ? -1 : 1)});
  }
  if (req.method !== "PUT" && req.method !== "DELETE") return json({error: "method"}, 405);
  const cur = (await env.PERCH.getWithMetadata(prefix + id)).metadata, t = Math.max(now, cur ? cur.t + 1 : 0);   // t only grows, so every device sees the change
  if (req.method === "DELETE") {
    if (cur && !cur.del) await env.PERCH.put(prefix + id, "", {metadata: {del: 1, t}, expirationTtl: TOMB_DAYS * 86400});
    return json({removed: true});
  }
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  const title = latin(b?.title, 120);
  if (!title) return json({error: "a title in Latin letters is required"}, 400);
  if (cur && !cur.del && cur.title === title) return json({stored: true, id, ...cur});
  if ((!cur || cur.del) && (await list()).filter(k => k.metadata && !k.metadata.del).length >= MAX_FOLLOWS) return json({error: "too many series"}, 409);
  await env.PERCH.put(prefix + id, "", {metadata: {title, t}});
  return json({stored: true, id, title, t});
}

async function search(url, ctx) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
  if (q.length < 2) return json({items: []});
  return cached(ctx, "search/" + encodeURIComponent(q.toLowerCase()), 600, async () => {
    const j = await dex("/manga?title=" + encodeURIComponent(q) + "&availableTranslatedLanguage%5B%5D=en&includes%5B%5D=cover_art&limit=20&order%5Brelevance%5D=desc");
    const items = (j.data || []).map(m => {
      const a = m.attributes || {}, title = titleOf(a);
      return title ? {id: m.id, title, status: a.status || "", latest: latin(a.lastChapter, 12), cover: (m.relationships || []).some(r => r.type === "cover_art") ? "/v1/manga/cover/" + m.id : ""} : null;
    }).filter(Boolean);
    return json({items});
  });
}

async function chapters(id, ctx) {
  return cached(ctx, "chapters/" + id, 600, async () => {
    // more than 20 are asked for: chapters read elsewhere (externalUrl) and second uploads of one chapter are dropped
    const j = await dex("/manga/" + id + "/feed?translatedLanguage%5B%5D=en&order%5BpublishAt%5D=desc&limit=100&includeExternalUrl=0&includeFuturePublishAt=0");
    const seen = new Set(), items = [];
    for (const c of j.data || []) {
      const a = c.attributes || {}, n = String(a.chapter ?? "").slice(0, 12);
      if (a.externalUrl || !(a.pages > 0) || seen.has(n)) continue;   // the newest upload of a chapter number is the one kept
      seen.add(n);
      items.push({c: c.id, n, title: latin(a.title, 80), pages: a.pages, t: Math.floor(Date.parse(a.publishAt) / 1000) || 0});
      if (items.length >= CHAPTERS) break;
    }
    return json({items});
  });
}

// ---- reading: a device says what was read in one sitting, and the app and the portal show it. One value a home, the
// last 200 sittings, newest first; a sitting sent twice (the device tries again after a failure) is kept once.
const MAX_SESSIONS = 200, num = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const sittings = async (env, home) => { try { const v = JSON.parse((await env.PERCH.get(home + ":msessions")) || "[]"); return Array.isArray(v) ? v : []; } catch (e) { return []; } };
async function session(req, env, home, id) {
  if (req.method !== "POST") return json({error: "method"}, 405);
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  if (!b || typeof b !== "object" || !UUID.test(String(b.c || "")) || !num(b.pages, 1, 5000) || !num(b.from, 1, b.pages) || !num(b.to, 1, b.pages)
    || !num(b.start, 1600000000, 4102444800) || !num(b.end, b.start, 4102444800)) return json({error: "bad session"}, 400);
  const it = {id, c: b.c, n: latin(b.n, 12), from: b.from, to: b.to, pages: b.pages, done: b.done ? 1 : 0, start: b.start, end: b.end, dev: String(b.dev || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32)};
  const all = await sittings(env, home);
  if (all.some(x => x.id === id && x.c === it.c && x.start === it.start && x.dev === it.dev)) return json({});
  const f = (await env.PERCH.getWithMetadata(home + ":manga:" + id)).metadata; if (f && f.title) it.title = f.title;   // kept with it, should the series be unfollowed later
  all.push(it); all.sort((x, y) => y.end - x.end);
  await env.PERCH.put(home + ":msessions", JSON.stringify(all.slice(0, MAX_SESSIONS)));
  return json({});
}
async function titles(env, home) {
  const prefix = home + ":manga:", out = {}; let cursor;
  do { const l = await env.PERCH.list({prefix, cursor}); for (const k of l.keys) if (k.metadata && k.metadata.title) out[k.name.slice(prefix.length)] = k.metadata.title; cursor = l.list_complete ? null : l.cursor; } while (cursor);
  return out;
}
async function sessions(env, home, url) {
  const limit = Math.min(MAX_SESSIONS, Math.max(1, parseInt(url.searchParams.get("limit"), 10) || 50)), [all, now] = await Promise.all([sittings(env, home), titles(env, home)]);
  return json({items: all.slice(0, limit).map(x => ({id: x.id, title: now[x.id] || x.title || "", c: x.c, n: x.n, from: x.from, to: x.to, pages: x.pages, done: x.done, start: x.start, end: x.end, dev: x.dev}))});
}
async function progress(env, home) {   // where each series was left: its latest sitting
  const out = {};
  for (const x of await sittings(env, home)) if (!out[x.id]) out[x.id] = {c: x.c, n: x.n, page: x.to, pages: x.pages, done: x.done, t: x.end, dev: x.dev};
  return json(out);
}

// ---- pictures. The Images binding cannot write a baseline JPEG (its JPEGs are progressive, which the device's decoder
// refuses), so a picture goes out as plain grey pixels the device draws as they are: the binding scales it and takes
// the colour out, and its raw bytes are packed here. The answer:
//   "PG", bits (4 or 2), flags (bit 0: the rows are deflated, RFC 1951), width, height (both little-endian, 16 bits),
//   then the rows top to bottom, each a whole number of bytes, the left pixel in the high bits, 0 black.
// ?bits=2 asks for four greys instead of sixteen (rounded, not dithered); ?z=1 for deflated rows.
function jpegSize(d) {   // a JPEG's size, from its frame header
  if (d[0] !== 0xff || d[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < d.length && d[i] === 0xff;) {
    const m = d[i + 1], n = d[i + 2] << 8 | d[i + 3];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return {height: d[i + 5] << 8 | d[i + 6], width: d[i + 7] << 8 | d[i + 8]};
    i += 2 + n;
  }
  return null;
}
async function grey(env, bytes, width, url) {
  const info = jpegSize(new Uint8Array(bytes)) || await env.IMAGES.info(new Blob([bytes]).stream());   // read here where it can be: one conversion a picture, not two
  if (!info.width || !info.height) { const e = new Error("not a picture"); e.status = 502; throw e; }
  const w = Math.min(width, info.width);
  const raw = new Uint8Array(await (await env.IMAGES.input(new Blob([bytes]).stream()).transform({width: w, fit: "scale-down", saturation: 0}).output({format: "rgb"})).response().arrayBuffer());
  let h = Math.round(info.height * w / info.width); for (const d of [0, -1, 1, -2, 2]) if ((h + d) * w * 3 === raw.length) { h += d; break; }
  if (h * w * 3 !== raw.length) { const e = new Error("unexpected picture size"); e.status = 502; throw e; }
  const bits = url.searchParams.get("bits") === "2" ? 2 : 4, per = 8 / bits, row = Math.ceil(w / per), z = url.searchParams.get("z") === "1";
  const px = new Uint8Array(row * h), sh = 8 - bits, add = bits === 2 ? 32 : 8;
  for (let y = 0, i = 0; y < h; y++) { const o = y * row; for (let x = 0; x < w; x++, i += 3) px[o + (x / per | 0)] |= (Math.min(255, raw[i] + add) >> sh) << ((per - 1 - x % per) * bits); }
  const body = z ? new Uint8Array(await new Response(new Blob([px]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer()) : px;
  const out = new Uint8Array(8 + body.length); out.set([0x50, 0x47, bits, z ? 1 : 0, w & 255, w >> 8, h & 255, h >> 8]); out.set(body, 8);
  return out;
}
const picture = (bytes, type) => new Response(bytes, {headers: {"content-type": type, "content-length": String(bytes.byteLength), "cache-control": "public, max-age=2592000, immutable", ...CORS}});
// a picture made once is kept at the edge: the conversion is the costly part, and a page never changes
async function kept(ctx, key, make) {
  const k = new Request("https://perch.cache/" + key), hit = await caches.default.match(k).catch(() => null);
  if (hit) return hit;
  const res = await make();
  if (res.status === 200) ctx.waitUntil(caches.default.put(k, res.clone()).catch(() => {}));
  return res;
}
const opts = url => (url.searchParams.get("bits") === "2" ? "2" : "4") + (url.searchParams.get("z") === "1" ? "z" : "");

// GET /v1/manga/cover/<id>: the cover for a device; ?f=jpg gives MangaDex's own small JPEG, for a browser
async function cover(env, id, url, ctx) {
  const jpg = url.searchParams.get("f") === "jpg";
  return kept(ctx, "cover/" + id + "/" + (jpg ? "jpg" : opts(url)), async () => {
    const j = await dex("/manga/" + id + "?includes%5B%5D=cover_art"), file = ((j.data?.relationships || []).find(r => r.type === "cover_art")?.attributes || {}).fileName;
    if (!file || !/^[A-Za-z0-9._-]+$/.test(file)) return json({error: "no cover"}, 404);
    const r = await fetch("https://uploads.mangadex.org/covers/" + id + "/" + file + ".256.jpg", {headers: {"user-agent": UA}});
    if (!r.ok) return json({error: "cover " + r.status}, 502);
    const bytes = await r.arrayBuffer();
    return jpg ? picture(bytes, "image/jpeg") : picture(await grey(env, bytes, 256, url), "application/octet-stream");
  });
}

// Where a chapter's pages are: MangaDex names a server of its @Home network, good for 15 minutes. Kept for 10.
async function atHome(env, c, fresh) {
  const key = "athome:" + c;
  if (!fresh) { const v = await env.PERCH.get(key, "json").catch(() => null); if (v && v.base && v.until > Date.now()) return v; }
  const j = await dex("/at-home/server/" + c), v = {base: j.baseUrl, hash: j.chapter?.hash, files: j.chapter?.dataSaver || [], until: Date.now() + 600000};
  if (!v.base || !v.hash || !v.files.length) { const e = new Error("no pages"); e.status = 404; throw e; }
  await env.PERCH.put(key, JSON.stringify(v), {expirationTtl: 660});
  return v;
}
// every picture taken from an @Home server is reported, a failure too: the network steers by these
function report(ctx, src, r, bytes, ms) {
  if (/^https:\/\/[^/]*mangadex\.org\//.test(src)) return;   // MangaDex's own servers are not reported
  ctx.waitUntil(fetch("https://api.mangadex.network/report", {method: "POST", headers: {"content-type": "application/json", "user-agent": UA},
    body: JSON.stringify({url: src, success: !!(r && r.ok && bytes), bytes: bytes || 0, duration: ms, cached: !!(r && (r.headers.get("x-cache") || "").startsWith("HIT"))})}).catch(() => {}));
}
// GET /v1/manga/page/<c>/<i>: page i (from 1) of a chapter, data-saver quality, 800 wide at most
async function page(env, c, i, url, ctx) {
  return kept(ctx, "page/" + c + "/" + i + "/" + opts(url), async () => {
    let bytes, last = 502;
    for (const fresh of [false, true]) {   // a server that fails or refuses: ask MangaDex for another, once
      const at = await atHome(env, c, fresh);
      if (i > at.files.length) return json({error: "no such page"}, 404);
      const src = at.base + "/data-saver/" + at.hash + "/" + at.files[i - 1], t0 = Date.now(); let r = null;
      try { r = await fetch(src, {headers: {"user-agent": UA}}); if (r.ok) bytes = await r.arrayBuffer(); else last = r.status; } catch (e) {}
      report(ctx, src, r, bytes ? bytes.byteLength : 0, Date.now() - t0);
      if (bytes) break;
    }
    if (!bytes) return json({error: "page " + last}, 502);
    return picture(await grey(env, bytes, 800, url), "application/octet-stream");
  });
}

export async function manga(req, env, home, url, ctx) {
  const p = url.pathname; if (env.MANGA_UA) UA = String(env.MANGA_UA).slice(0, 120);
  try {
    if (p === "/v1/manga") return await follows(req, env, home, "");
    if (p === "/v1/manga/search") return req.method === "GET" ? await search(url, ctx) : json({error: "method"}, 405);
    if (p === "/v1/manga/sessions") return req.method === "GET" ? await sessions(env, home, url) : json({error: "method"}, 405);
    if (p === "/v1/manga/progress") return req.method === "GET" ? await progress(env, home) : json({error: "method"}, 405);
    let m = /^\/v1\/manga\/([0-9a-f-]{36})\/session$/.exec(p);
    if (m) return UUID.test(m[1]) ? await session(req, env, home, m[1]) : json({error: "bad id"}, 400);
    m = /^\/v1\/manga\/([0-9a-f-]{36})\/chapters$/.exec(p);
    if (m) return !UUID.test(m[1]) ? json({error: "bad id"}, 400) : req.method === "GET" ? await chapters(m[1], ctx) : json({error: "method"}, 405);
    m = /^\/v1\/manga\/cover\/([0-9a-f-]{36})$/.exec(p);
    if (m) return !UUID.test(m[1]) ? json({error: "bad id"}, 400) : req.method === "GET" ? await cover(env, m[1], url, ctx) : json({error: "method"}, 405);
    m = /^\/v1\/manga\/page\/([0-9a-f-]{36})\/(\d{1,3})$/.exec(p);
    if (m) return !UUID.test(m[1]) || +m[2] < 1 ? json({error: "bad page"}, 400) : req.method === "GET" ? await page(env, m[1], +m[2], url, ctx) : json({error: "method"}, 405);
    m = /^\/v1\/manga\/([0-9a-f-]{36})$/.exec(p);
    if (m) return UUID.test(m[1]) ? await follows(req, env, home, m[1]) : json({error: "bad id"}, 400);
    return json({error: "not found"}, 404);
  } catch (e) {
    return new Response(JSON.stringify({error: e.message || "failed"}), {status: e.status || 502, headers: {"content-type": "application/json", "cache-control": "no-store", ...(e.retry ? {"retry-after": String(e.retry)} : {}), ...CORS}});
  }
}
