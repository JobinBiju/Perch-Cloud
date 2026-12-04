// Manga, through MangaDex (https://api.mangadex.org): the series a home follows, and what the portal and the devices
// need to find and read them. MangaDex answers only its own site's pages (no CORS), wants an honest User-Agent, and
// its page images are progressive JPEGs a small device cannot decode, so all of it goes through here.
//   GET /v1/manga                    the series followed: {items: [{id, title, t} | {id, del: 1, t}]}
//   PUT /v1/manga/<id>  {title}      follow; DELETE unfollows (a tombstone; the newer t wins, as with notes)
//   GET /v1/manga/search?q=          {items: [{id, title, status, latest, cover}]}, for the portal
//   GET /v1/manga/cover/<id>         the series' cover, for the device
//   GET /v1/manga/<id>/chapters      the newest 20 English chapters that have pages: {items: [{c, n, title, pages, t}]}
//   GET /v1/manga/page/<c>/<i>       page i (from 1) of chapter c, for the device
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

export async function manga(req, env, home, url, ctx) {
  const p = url.pathname; if (env.MANGA_UA) UA = String(env.MANGA_UA).slice(0, 120);
  try {
    if (p === "/v1/manga") return follows(req, env, home, "");
    if (p === "/v1/manga/search") return req.method === "GET" ? search(url, ctx) : json({error: "method"}, 405);
    let m = /^\/v1\/manga\/([0-9a-f-]{36})\/chapters$/.exec(p);
    if (m) return !UUID.test(m[1]) ? json({error: "bad id"}, 400) : req.method === "GET" ? chapters(m[1], ctx) : json({error: "method"}, 405);
    m = /^\/v1\/manga\/([0-9a-f-]{36})$/.exec(p);
    if (m) return UUID.test(m[1]) ? follows(req, env, home, m[1]) : json({error: "bad id"}, 400);
    return json({error: "not found"}, 404);
  } catch (e) {
    return new Response(JSON.stringify({error: e.message || "failed"}), {status: e.status || 502, headers: {"content-type": "application/json", "cache-control": "no-store", ...(e.retry ? {"retry-after": String(e.retry)} : {}), ...CORS}});
  }
}
