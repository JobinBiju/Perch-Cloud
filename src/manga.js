// Manga, through MangaDex (https://api.mangadex.org): the series a home follows, and what the portal and the devices
// need to find and read them. MangaDex answers only its own site's pages (no CORS), wants an honest User-Agent, and
// its page images are progressive JPEGs a small device cannot decode, so all of it goes through here.
//   GET /v1/manga                    the series followed: {items: [{id, title, t, cv?} | {id, del: 1, t}]}, cv when an imported series' cover was last set
//   PUT /v1/manga/<id>  {title}      follow; DELETE unfollows (a tombstone; the newer t wins, as with notes)
//   GET /v1/manga/search?q=          {items: [{id, title, status, latest, cover}]}, for the portal
//   GET /v1/manga/cover/<id>         the series' cover, for the device
//   GET /v1/manga/<id>/chapters      the newest 20 English chapters that have pages: {items: [{c, n, title, pages, t}]}
//   GET /v1/manga/page/<c>/<i>       page i (from 1) of chapter c, for the device
//   PUT /v1/manga/import/...         the owner's own files as a series: see "imported series" below
//   POST /v1/manga/<id>/session      what a device read in one sitting; GET /v1/manga/sessions and /v1/manga/progress show it
const API = "https://api.mangadex.org";
let UA = "PerchSync/1";   // MangaDex asks for an honest User-Agent; set MANGA_UA in wrangler.toml [vars] to add a contact address of your own
const CORS = {"access-control-allow-origin": "*", "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS", "access-control-allow-headers": "authorization, content-type"};
const json = (body, status = 200, cache = "no-store") => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json", "cache-control": cache, ...CORS}});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_FOLLOWS = 64, TOMB_DAYS = 180, CHAPTERS = 20;

// The devices' fonts are Latin, so a title keeps only what they can draw
const latin = (v, n) => String(v || "").normalize("NFKC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/[^ -~ -ɏ]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
const person = v => latin(latin(v, 80).replace(/[(\[][\s,.-]*[)\]]/g, ""), 60);   // "Oda Eiichirou (尾田 栄一郎)" loses its brackets with what was in them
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

// A series' author, status and English chapter count, from MangaDex. They ride in the follow's metadata beside the
// title; t is left alone when they change, since nothing a device keeps depends on them.
async function facts(id) {
  const j = await dex("/manga/" + id + "?includes%5B%5D=author"), a = j.data?.attributes || {};
  const author = latin([...new Set((j.data?.relationships || []).filter(r => r.type === "author").map(r => person(r.attributes?.name)).filter(Boolean))].join(", "), 80);
  const status = ["ongoing", "completed", "hiatus", "cancelled"].includes(a.status) ? a.status : "";
  let total = 0;
  try { const g = await dex("/manga/" + id + "/aggregate?translatedLanguage%5B%5D=en"); const seen = new Set(); for (const v of Object.values(g.volumes || {})) for (const c of Object.keys(v.chapters || {})) seen.add(c); total = seen.size; } catch (e) {}
  return {author, status, total};
}
// asked again about once a day a series. The mark that it was asked is kept at the edge, so a day's check costs no
// KV write unless something did change. At most a few series a request, so a long list never floods MangaDex.
async function refresh(env, ctx, home, items) {
  let asked = 0;
  for (const it of items) {
    if (it.del || it.src === "file" || asked >= 3) continue;
    const mark = new Request("https://perch.cache/facts/" + it.id), fresh = it.status !== undefined && await caches.default.match(mark).catch(() => null);
    if (fresh) continue;
    asked++;
    const job = (async () => { try {
      const f = await facts(it.id);
      await caches.default.put(mark, new Response("1", {headers: {"cache-control": "public, max-age=86400"}})).catch(() => {});
      if (f.author === it.author && f.status === it.status && f.total === it.total) return;
      const cur = (await env.PERCH.getWithMetadata(home + ":manga:" + it.id)).metadata;
      if (cur && !cur.del && !cur.src) await env.PERCH.put(home + ":manga:" + it.id, "", {metadata: {...cur, ...f}});
      Object.assign(it, f);
    } catch (e) {} })();
    if (it.status === undefined) await job; else ctx.waitUntil(job);   // a series never asked about is filled in before the answer; a day-old one after it
  }
}
const shown = it => it.del ? it : {id: it.id, title: it.title, t: it.t, author: it.author || "", status: it.status || "", total: it.total || 0, ...(it.src ? {src: it.src} : {}), ...(it.cv ? {cv: it.cv} : {})};   // cv: when the series' own cover last changed   // flat, and in this order: a device finds the keys by name

async function follows(req, env, home, id, file, ctx) {
  const prefix = home + ":manga:", now = Math.floor(Date.now() / 1000);
  const list = async () => { const out = []; let cursor; do { const l = await env.PERCH.list({prefix, cursor}); out.push(...l.keys); cursor = l.list_complete ? null : l.cursor; } while (cursor); return out; };
  if (!id) {
    if (req.method !== "GET") return json({error: "method"}, 405);
    const items = (await list()).filter(k => k.metadata).map(k => ({id: k.name.slice(prefix.length), ...k.metadata})).sort((a, b) => a.id < b.id ? -1 : 1);
    if (ctx) await refresh(env, ctx, home, items);
    return json({items: items.map(shown)});
  }
  if (req.method !== "PUT" && req.method !== "DELETE") return json({error: "method"}, 405);
  const cur = (await env.PERCH.getWithMetadata(prefix + id)).metadata, t = Math.max(now, cur ? cur.t + 1 : 0);   // t only grows, so every device sees the change
  if (req.method === "DELETE") {   // the tombstone first: the devices let go of a series at once, whatever is still being cleared here
    if (cur && !cur.del) await env.PERCH.put(prefix + id, "", {metadata: cur.src ? {del: 1, t, src: cur.src} : {del: 1, t}, expirationTtl: TOMB_DAYS * 86400});
    if (cur && cur.src === "file") await clearImport(env, home, id);
    return json({removed: true});
  }
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  const title = latin(b?.title, 120);
  if (!title) return json({error: "a title in Latin letters is required"}, 400);
  const src = file ? "file" : cur && !cur.del && cur.src || "";   // an imported series stays one, however it is renamed
  if (file && cur && !cur.del && !cur.src) return json({error: "that id is a series followed on MangaDex"}, 409);
  if (cur && !cur.del && cur.title === title) return json({stored: true, ...shown({id, ...cur})});
  if ((!cur || cur.del) && (await list()).filter(k => k.metadata && !k.metadata.del).length >= MAX_FOLLOWS) return json({error: "too many series"}, 409);
  let meta = src ? {title, t, src, ...(cur && !cur.del && cur.cv ? {cv: cur.cv} : {})} : {title, t};
  if (!src) { if (cur && !cur.del && cur.status !== undefined) meta = {...meta, author: cur.author, status: cur.status, total: cur.total}; else try { meta = {...meta, ...await facts(id)}; } catch (e) {} }   // MangaDex not answering does not stop a follow: the list fills these in later
  await env.PERCH.put(prefix + id, "", {metadata: meta});
  return json({stored: true, ...shown({id, ...meta})});
}

// ---- imported series: the owner's own files (the portal unzips a CBZ and sends each page as a baseline JPEG the
// device reads as it is). A series is a follow with src "file"; a chapter is <home>:mi:<series>:<chapter>, its facts in
// the metadata; a page is <home>:mip:<chapter>:<i>, and the cover <home>:mic:<series>. A chapter is listed only once
// every page is here ("done"), so a device never takes half of one.
const MAX_PAGE = 2 << 20, MAX_PAGES = 500, MAX_IMPORT_CHAPTERS = 400;
const keysOf = async (env, prefix) => { const out = []; let cursor; do { const l = await env.PERCH.list({prefix, cursor}); out.push(...l.keys); cursor = l.list_complete ? null : l.cursor; } while (cursor); return out; };
const seriesOf = async (env, home, id) => (await env.PERCH.getWithMetadata(home + ":manga:" + id)).metadata;
const isJpeg = b => { const d = new Uint8Array(b, 0, Math.min(2, b.byteLength)); return d[0] === 0xff && d[1] === 0xd8; };
async function store(env, key, value, options) {   // KV's free plan allows 1,000 writes a day; past that the answer says so
  try { await env.PERCH.put(key, value, options); }
  catch (e) { if (/limit|quota|exceeded|429/i.test(String(e && e.message))) { const x = new Error("the service's storage writes for today are used up; try again after midnight UTC"); x.status = 429; x.retry = 3600; throw x; } throw e; }
}
async function remove(env, key) {
  try { await env.PERCH.delete(key); }
  catch (e) { if (/limit|quota|exceeded|429/i.test(String(e && e.message))) { const x = new Error("the service's storage writes for today are used up; delete it again after midnight UTC to finish"); x.status = 429; x.retry = 3600; throw x; } throw e; }
}
async function clearChapter(env, home, series, c) {
  for (const k of await keysOf(env, home + ":mip:" + c + ":")) await remove(env, k.name);
  await remove(env, home + ":mi:" + series + ":" + c);
}
async function clearImport(env, home, series) {
  for (const k of await keysOf(env, home + ":mi:" + series + ":")) await clearChapter(env, home, series, k.name.slice(k.name.lastIndexOf(":") + 1));
  await remove(env, home + ":mic:" + series);
  await remove(env, home + ":mio:" + series);
}
// whether every page 1..pages of a chapter is stored; the chapter's "done" follows it
async function settle(env, home, series, c, meta) {
  const have = new Set((await keysOf(env, home + ":mip:" + c + ":")).map(k => +k.name.slice(k.name.lastIndexOf(":") + 1)));
  let done = 1; for (let i = 1; i <= meta.pages; i++) if (!have.has(i)) { done = 0; break; }
  if ((meta.done || 0) !== done) { if (done) meta.done = 1; else delete meta.done; await store(env, home + ":mi:" + series + ":" + c, "", {metadata: meta}); }
  return meta;
}
// The reading order of a series' chapters: {chapter: number}, one small value a series, so that sorting a whole series
// costs one write. A chapter without a number here is placed by its chapter number.
const orderOf = async (env, home, series) => { try { const v = JSON.parse((await env.PERCH.get(home + ":mio:" + series)) || "{}"); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch (e) { return {}; } };
// PUT /v1/manga/import/<series>/order {"chapters": ["<c>", ...]}: the whole order at once, the first to be read first
async function importOrder(req, env, home, series) {
  if (req.method !== "PUT") return json({error: "method"}, 405);
  const s = await seriesOf(env, home, series);
  if (!s || s.del || s.src !== "file") return json({error: "no such imported series"}, 404);
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  const list = b && b.chapters;
  if (!Array.isArray(list) || list.length > MAX_IMPORT_CHAPTERS || list.some(c => !UUID.test(String(c))) || new Set(list).size !== list.length) return json({error: "chapters is a list of chapter ids, each once"}, 400);
  const map = {}; list.forEach((c, i) => { map[c] = i + 1; });
  await store(env, home + ":mio:" + series, JSON.stringify(map));
  return json({stored: true, chapters: list.length});
}
async function importChapter(req, env, home, series, c) {
  const key = home + ":mi:" + series + ":" + c, cur = (await env.PERCH.getWithMetadata(key)).metadata;
  if (req.method === "DELETE") { await clearChapter(env, home, series, c); return json({removed: true}); }
  if (req.method !== "PUT") return json({error: "method"}, 405);
  const s = await seriesOf(env, home, series);
  if (!s || s.del || s.src !== "file") return json({error: "no such imported series"}, 404);
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  let order;   // its place in the reading order: a whole number, or null to go back to the chapter number
  if (b && b.order !== undefined) {
    if (b.order !== null && !num(b.order, 0, 1000000)) return json({error: "order is a whole number from 0 to 1000000, or null"}, 400);
    const map = await orderOf(env, home, series), was = map[c];
    if (b.order === null) delete map[c]; else map[c] = b.order;
    if (was !== map[c] && (cur || b.pages !== undefined)) await store(env, home + ":mio:" + series, JSON.stringify(map));
    order = map[c];
    if (b.pages === undefined) {   // the order alone: nothing else about the chapter changes
      if (!cur) return json({error: "no such chapter"}, 404);
      return json({stored: true, c, n: cur.n, title: cur.title, pages: cur.pages, t: cur.t, done: cur.done ? 1 : 0, ...(order !== undefined ? {order} : {})});
    }
  } else order = (await orderOf(env, home, series))[c];
  if (!b || !num(b.pages, 1, MAX_PAGES)) return json({error: "pages is 1 to " + MAX_PAGES}, 400);
  if (!cur && (await keysOf(env, home + ":mi:" + series + ":")).length >= MAX_IMPORT_CHAPTERS) return json({error: "too many chapters"}, 409);
  const meta = {n: latin(b.n, 12), title: latin(b.title, 80), pages: b.pages, t: cur ? cur.t : Math.floor(Date.now() / 1000)};
  if (cur && cur.done) meta.done = 1;
  if (!cur || cur.n !== meta.n || cur.title !== meta.title || cur.pages !== meta.pages) await store(env, key, "", {metadata: meta});
  const now = await settle(env, home, series, c, meta);   // sent again after the last page, this is what makes a chapter show
  return json({stored: true, c, n: now.n, title: now.title, pages: now.pages, t: now.t, done: now.done ? 1 : 0, ...(order !== undefined ? {order} : {})});
}
async function importPage(req, env, home, series, c, i) {
  if (req.method !== "PUT") return json({error: "method"}, 405);
  const meta = (await env.PERCH.getWithMetadata(home + ":mi:" + series + ":" + c)).metadata;
  if (!meta) return json({error: "send the chapter first"}, 404);
  if (i < 1 || i > meta.pages) return json({error: "no such page"}, 400);
  if (+req.headers.get("content-length") > MAX_PAGE) return json({error: "a page is at most 2 MB"}, 413);
  const body = await req.arrayBuffer();
  if (body.byteLength > MAX_PAGE) return json({error: "a page is at most 2 MB"}, 413);
  if (body.byteLength < 4 || !isJpeg(body)) return json({error: "a page is a JPEG"}, 400);
  await store(env, home + ":mip:" + c + ":" + i, body, {metadata: {size: body.byteLength}});
  const now = i === meta.pages || meta.done ? await settle(env, home, series, c, meta) : meta;   // the last page in is the usual moment a chapter is whole
  return json({stored: true, i, size: body.byteLength, done: now.done ? 1 : 0});
}
async function importCover(req, env, home, series) {
  if (req.method !== "PUT" && req.method !== "DELETE") return json({error: "method"}, 405);
  const s = await seriesOf(env, home, series);
  if (req.method === "DELETE") { await remove(env, home + ":mic:" + series); if (s && !s.del && s.src === "file") await coverChanged(env, home, series, s); return json({removed: true}); }
  if (!s || s.del || s.src !== "file") return json({error: "no such imported series"}, 404);
  const body = await req.arrayBuffer();
  if (body.byteLength > MAX_PAGE) return json({error: "a cover is at most 2 MB"}, 413);
  if (body.byteLength < 4 || !isJpeg(body)) return json({error: "a cover is a JPEG"}, 400);
  await store(env, home + ":mic:" + series, body, {metadata: {size: body.byteLength}});
  await coverChanged(env, home, series, s);
  return json({stored: true, size: body.byteLength});
}
// A device keeps the cover it fetched; the series' cv, in the list, tells it the cover is no longer the one it has.
async function coverChanged(env, home, series, s) {
  const now = Math.floor(Date.now() / 1000);
  await store(env, home + ":manga:" + series, "", {metadata: {...s, cv: Math.max(now, (s.cv || 0) + 1)}});
}
const own = bytes => new Response(bytes, {headers: {"content-type": "image/jpeg", "content-length": String(bytes.byteLength), "cache-control": "private, max-age=86400", ...CORS}});
// The whole chapters of an imported series, the LAST to be read first, as MangaDex's lists are (newest chapter on top).
// A chapter's place is its order number when it has one, else its chapter number read as a number ("2" before "10",
// "12.5" between 12 and 13); chapters with neither come after those, newest import first.
async function importedChapters(env, home, series) {
  const [keys, map] = await Promise.all([keysOf(env, home + ":mi:" + series + ":"), orderOf(env, home, series)]);
  const place = x => x.order !== undefined ? x.order : /^\d+(\.\d+)?$/.test(x.n) ? parseFloat(x.n) : null;
  return keys.filter(k => k.metadata && k.metadata.done).map(k => { const c = k.name.slice(k.name.lastIndexOf(":") + 1), o = map[c]; return {c, n: k.metadata.n, title: k.metadata.title, pages: k.metadata.pages, t: k.metadata.t, ...(o !== undefined ? {order: o} : {})}; })
    .sort((a, b) => { const x = place(a), y = place(b); return x !== null && y !== null ? y - x || b.t - a.t || (a.c < b.c ? -1 : 1) : x !== null ? -1 : y !== null ? 1 : b.t - a.t || (a.c < b.c ? -1 : 1); });
}
async function importedCover(env, home, series) {   // the cover sent, else the first page of the newest chapter
  let v = await env.PERCH.get(home + ":mic:" + series, "arrayBuffer");
  if (!v) { const ch = (await importedChapters(env, home, series))[0]; if (ch) v = await env.PERCH.get(home + ":mip:" + ch.c + ":1", "arrayBuffer"); }
  return v ? own(v) : json({error: "no cover"}, 404);
}

async function search(url, ctx) {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
  if (q.length < 2) return json({items: []});
  return cached(ctx, "search2/" + encodeURIComponent(q.toLowerCase()), 600, async () => {
    const j = await dex("/manga?title=" + encodeURIComponent(q) + "&availableTranslatedLanguage%5B%5D=en&includes%5B%5D=cover_art&includes%5B%5D=author&limit=20&order%5Brelevance%5D=desc");
    const items = (j.data || []).map(m => {
      const a = m.attributes || {}, title = titleOf(a);
      const author = latin([...new Set((m.relationships || []).filter(r => r.type === "author").map(r => person(r.attributes?.name)).filter(Boolean))].join(", "), 80);
      return title ? {id: m.id, title, author, status: a.status || "", latest: latin(a.lastChapter, 12), cover: (m.relationships || []).some(r => r.type === "cover_art") ? "/v1/manga/cover/" + m.id : ""} : null;
    }).filter(Boolean);
    return json({items});
  });
}

async function chapters(id, ctx) {
  return cached(ctx, "chapters2/" + id, 600, async () => {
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
    // reading order, the last to read first: a chapter uploaded late ("447.5" after 459 was out) goes to its place by number
    const at = x => /^\d+(\.\d+)?$/.test(x.n) ? parseFloat(x.n) : null;
    items.sort((a, b) => { const x = at(a), y = at(b); return x !== null && y !== null && x !== y ? y - x : b.t - a.t; });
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
    if (p === "/v1/manga") return await follows(req, env, home, "", false, ctx);
    if (p === "/v1/manga/search") return req.method === "GET" ? await search(url, ctx) : json({error: "method"}, 405);
    if (p === "/v1/manga/sessions") return req.method === "GET" ? await sessions(env, home, url) : json({error: "method"}, 405);
    if (p === "/v1/manga/progress") return req.method === "GET" ? await progress(env, home) : json({error: "method"}, 405);
    let m = /^\/v1\/manga\/([0-9a-f-]{36})\/session$/.exec(p);
    if (m) return UUID.test(m[1]) ? await session(req, env, home, m[1]) : json({error: "bad id"}, 400);
    m = /^\/v1\/manga\/import\/([0-9a-f-]{36})(?:\/(cover|order|[0-9a-f-]{36})(?:\/(\d{1,3}))?)?$/.exec(p);
    if (m) {
      const word = m[2] === "cover" || m[2] === "order";
      if (!UUID.test(m[1]) || m[2] && !word && !UUID.test(m[2]) || word && m[3]) return json({error: "bad id"}, 400);
      if (!m[2]) return await follows(req, env, home, m[1], true);
      if (m[2] === "cover") return await importCover(req, env, home, m[1]);
      if (m[2] === "order") return await importOrder(req, env, home, m[1]);
      return m[3] ? await importPage(req, env, home, m[1], m[2], +m[3]) : await importChapter(req, env, home, m[1], m[2]);
    }
    m = /^\/v1\/manga\/([0-9a-f-]{36})\/chapters$/.exec(p);
    if (m) {
      if (!UUID.test(m[1])) return json({error: "bad id"}, 400); if (req.method !== "GET") return json({error: "method"}, 405);
      const s = await seriesOf(env, home, m[1]);
      return s && s.src === "file" ? json({items: s.del ? [] : await importedChapters(env, home, m[1])}) : await chapters(m[1], ctx);
    }
    m = /^\/v1\/manga\/cover\/([0-9a-f-]{36})$/.exec(p);
    if (m) {
      if (!UUID.test(m[1])) return json({error: "bad id"}, 400); if (req.method !== "GET") return json({error: "method"}, 405);
      const s = await seriesOf(env, home, m[1]);
      return s && s.src === "file" ? await importedCover(env, home, m[1]) : await cover(env, m[1], url, ctx);
    }
    m = /^\/v1\/manga\/page\/([0-9a-f-]{36})\/(\d{1,3})$/.exec(p);
    if (m) {
      if (!UUID.test(m[1]) || +m[2] < 1) return json({error: "bad page"}, 400); if (req.method !== "GET") return json({error: "method"}, 405);
      const mine = await env.PERCH.get(home + ":mip:" + m[1] + ":" + +m[2], "arrayBuffer");   // one of the owner's own pages: as it was sent, and never into the cache every home shares
      return mine ? own(mine) : await page(env, m[1], +m[2], url, ctx);
    }
    m = /^\/v1\/manga\/([0-9a-f-]{36})$/.exec(p);
    if (m) return UUID.test(m[1]) ? await follows(req, env, home, m[1]) : json({error: "bad id"}, 400);
    return json({error: "not found"}, 404);
  } catch (e) {
    return new Response(JSON.stringify({error: e.message || "failed"}), {status: e.status || 502, headers: {"content-type": "application/json", "cache-control": "no-store", ...(e.retry ? {"retry-after": String(e.retry)} : {}), ...CORS}});
  }
}
