// Perch sync: reading positions shared between a household's devices.
// There are no accounts. A "home key" (a long random string every device of one owner holds) is the only credential;
// everything is stored under a hash of it, so one home never sees another's data.
//   PUT /v1/pos/<book>   {ch, rel, len, pct, t, dev}   keep it if it is newer than what is stored
//   GET /v1/pos/<book>   the newest position, or {}
//   GET /v1/pos          every book's newest position
//   POST /v1/notes/<book>  {items: [...], dev}   merge this device's bookmarks and highlights into the stored set
//   GET /v1/notes/<book>   the stored set
//   GET /v1/notes          every book's set, tombstones left out: {<book>: [...]}
// A note item is {id, k: "m" bookmark | "h" highlight, ch, rel, end (highlights), len, pct, t, q, n, dev}, or a tombstone
// {id, del: 1, t} for one that was removed. q: the highlighted words or a bookmarked page's first words; n: the reader's
// own note on a highlight ("" when there is none); dev: the device that last changed it. Sets merge by id: the copy with
// the later t wins, a removal beating a tie. A copy that leaves out q or n keeps the stored one, so a device that does
// not know those fields never erases them.
//   GET /v1/shelf           the books waiting for the devices: {items: [{f, size, t, title, author} | {f, del: 1, t}]}
//   PUT /v1/shelf/<file>    the file's bytes (book.txt, or a sidecar book.cov / .cvl / .img); DELETE removes a book
//   GET /v1/shelf/<file>    the bytes
//   PATCH /v1/shelf/<book.txt>  {title, author}: rename a book in place (its first line), same file name, new t
//   GET /v1/fonts/<file>    a font pack the Sticky downloads to set Malayalam books (manjari.v1.pfp ...): the bytes, with
//                           their length; the files are in portal/fonts and never change under one name
//   PUT /v1/dev/<id>        a device's report of itself; GET /v1/dev lists them, for the portal
//   PUT /v1/dev/<id>/name   {name}: rename a device; its next report's answer carries {rename} until it reports that name
//   /v1/manga...            manga, in manga.js;  /v1/articles...  publications and their posts, in articles.js
//   /mcp                    the Model Context Protocol, for an assistant that saves articles to the reading list, in mcp.js;
//                           /oauth/... and /.well-known/oauth-...  how one connects without the home key, in oauth.js
// The portal page itself is served from this Worker as static assets (see wrangler.toml), so it needs no device.
// <book> is the book's file name on the devices. ch = chapter index, rel/len = bytes into the chapter and its length
// (devices scale by len, so differently converted copies still land on the same paragraph), t = epoch seconds.
import { manga } from "./manga.js";
import { articles } from "./articles.js";
import { mcp } from "./mcp.js";
import { oauth, tokenHome, unauthorized, isToken } from "./oauth.js";
const CORS = {"access-control-allow-origin": "*", "access-control-allow-methods": "GET, PUT, POST, PATCH, DELETE, OPTIONS", "access-control-allow-headers": "authorization, content-type"};
const json = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json", "cache-control": "no-store", ...CORS}});
async function homeOf(key) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(d)].slice(0, 16).map(b => b.toString(16).padStart(2, "0")).join("");
}
const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const MAX_NOTES = 400, TOMB_DAYS = 180, MAX_Q = 600, MAX_N = 2000;
const str = (v, n) => typeof v === "string" ? v.slice(0, n) : undefined;
// one item as stored, or null when it is not a valid note or tombstone
function cleanNote(n) {
  if (!n || !int(n.id, 1, 0xFFFFFFFF) || !int(n.t, 0, 4102444800)) return null;
  if (n.del) return {id: n.id, del: 1, t: n.t};
  if ((n.k !== "m" && n.k !== "h") || !int(n.ch, 0, 4096) || !int(n.rel, 0, 1 << 30) || !int(n.len, 0, 1 << 30)) return null;
  const o = {id: n.id, k: n.k, ch: n.ch, rel: n.rel, len: n.len, pct: int(n.pct, 0, 100) ? n.pct : 0, t: n.t};
  if (n.k === "h") { if (!int(n.end, n.rel + 1, 1 << 30)) return null; o.end = n.end; }
  const q = str(n.q, MAX_Q), t = str(n.n, MAX_N), d = str(n.dev, 32);
  if (q !== undefined) o.q = q; if (t !== undefined && n.k === "h") o.n = t; if (d) o.dev = d;
  return o;
}
async function notes(req, env, name) {
  const stored = JSON.parse((await env.PERCH.get(name)) || "[]");
  if (req.method === "GET") return json({items: stored});
  if (req.method !== "POST") return json({error: "method"}, 405);
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  if (!Array.isArray(b.items) || b.items.length > MAX_NOTES) return json({error: "bad items"}, 400);
  const by = new Map(stored.map(n => [n.id, n]));
  const dev = str(b.dev, 32) || "";
  for (const raw of b.items) {
    const n = cleanNote(raw); if (!n) continue;
    const cur = by.get(n.id);
    if (!cur || n.t > cur.t || (n.t === cur.t && n.del && !cur.del)) {
      if (!n.del && cur && !cur.del) { if (n.q === undefined && cur.q !== undefined) n.q = cur.q; if (n.n === undefined && cur.n !== undefined) n.n = cur.n; }
      if (!n.del && !n.dev && dev) n.dev = dev;
      by.set(n.id, n);
    } else if (!n.del && !cur.del && cur.q === undefined && n.q !== undefined) by.set(n.id, {...cur, q: n.q});   // words for a note stored before devices sent them
  }
  const old = Math.floor(Date.now() / 1000) - TOMB_DAYS * 86400;   // a removal is remembered long enough to reach every device
  let merged = [...by.values()].filter(n => !n.del || n.t > old).sort((a, b) => a.id - b.id);
  if (merged.length > MAX_NOTES) merged = merged.sort((a, b) => b.t - a.t).slice(0, MAX_NOTES).sort((a, b) => a.id - b.id);
  const out = JSON.stringify(merged);
  if (out !== JSON.stringify(stored)) await env.PERCH.put(name, out);   // nothing new: no write
  return json({items: merged});
}

// ---- the shelf: book files the portal uploads and every device downloads. One KV value per file, its facts in the
// key's metadata so listing reads no values. Only the first home to upload may use the shelf (see the README).
const SHELF_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,43}\.(txt|cov|cvl|img)$/, EXTS = ["txt", "cov", "cvl", "img"];
const MAX_FILE = 24 << 20, MAX_SHELF = 600 << 20, MAX_DEVS = 16, MAX_DEV_BOOKS = 400;
async function listAll(env, prefix) { const out = []; let cursor; do { const l = await env.PERCH.list({prefix, cursor}); out.push(...l.keys); cursor = l.list_complete ? null : l.cursor; } while (cursor); return out; }
async function shelf(req, env, home, file) {
  const prefix = home + ":shelf:", now = Math.floor(Date.now() / 1000);
  if (!file) {
    if (req.method !== "GET") return json({error: "method"}, 405);
    const owner = await env.PERCH.get("shelf:owner");   // owner: whether this key may write (null while nobody has yet)
    return json({owner: owner ? owner === home : null, items: (await listAll(env, prefix)).filter(k => k.metadata).map(k => ({f: k.name.slice(prefix.length), ...k.metadata}))});
  }
  if (!SHELF_NAME.test(file) || file.includes("..")) return json({error: "bad name"}, 400);
  const name = prefix + file;
  if (req.method === "GET") {
    const cur = await env.PERCH.getWithMetadata(name, "arrayBuffer");
    if (!cur.value || !cur.metadata || cur.metadata.del) return json({error: "not on the shelf"}, 404);
    return new Response(cur.value, {headers: {"content-type": "application/octet-stream", "cache-control": "no-store", ...CORS}});
  }
  if (req.method !== "PUT" && req.method !== "DELETE") return json({error: "method"}, 405);
  const owner = await env.PERCH.get("shelf:owner");   // the shelf holds megabytes, so it is one home's, not anyone's with a key
  if (owner && owner !== home) return json({error: "this shelf belongs to another home"}, 403);
  if (req.method === "DELETE") {   // a book goes with its sidecars; what is left is a note for the devices to delete theirs
    const stem = file.replace(/\.[a-z]+$/, ""), names = file.endsWith(".txt") ? EXTS.map(e => stem + "." + e) : [file];
    const have = await listAll(env, prefix + stem + ".");   // a .txt the shelf never held is noted as removed too: a book only the devices hold
    await Promise.all(names.map(async n => { const k = have.find(k => k.name === prefix + n), m = k && k.metadata || (n === file && n.endsWith(".txt") ? {t: 0} : null); if (m && !m.del) await env.PERCH.put(prefix + n, "", {metadata: {del: 1, t: Math.max(now, m.t + 1)}, expirationTtl: TOMB_DAYS * 86400}); }));
    return json({removed: true});
  }
  if (+req.headers.get("content-length") > MAX_FILE) return json({error: "too large"}, 413);
  const body = await req.arrayBuffer();
  if (!body.byteLength || body.byteLength > MAX_FILE) return json({error: body.byteLength ? "too large" : "empty"}, body.byteLength ? 413 : 400);
  const keys = await listAll(env, prefix), old = keys.find(k => k.name === name);
  const used = keys.reduce((n, k) => n + (k.name !== name && k.metadata && k.metadata.size || 0), 0);
  if (used + body.byteLength > MAX_SHELF) return json({error: "the shelf is full"}, 507);
  const meta = {size: body.byteLength, t: Math.max(now, old && old.metadata ? old.metadata.t + 1 : 0)};   // t only ever grows, so a device sees every change
  if (file.endsWith(".txt")) {   // "\x02Title\nAuthor\n" opens a book
    const head = new TextDecoder().decode(body.slice(0, 400)), m = /^\x02([^\n]*)\n([^\n]*)\n/.exec(head);
    if (m) { meta.title = m[1].slice(0, 120); meta.author = m[2].slice(0, 80); }
  }
  // a folder: named with ?dir= as the file goes up, else the one this file had, else its book's
  const q = new URL(req.url).searchParams, txt = keys.find(k => k.name === prefix + file.replace(/\.[a-z]+$/, ".txt"));
  let dir = old && old.metadata && !old.metadata.del && old.metadata.dir || txt && txt.metadata && !txt.metadata.del && txt.metadata.dir || "";
  if (q.has("dir")) { dir = cleanDir(q.get("dir")); if (dir === null) return json({error: BAD_DIR}, 400); }
  if (dir) meta.dir = dir;
  if (!owner) await env.PERCH.put("shelf:owner", home);
  await env.PERCH.put(name, body, {metadata: meta});
  return json({stored: true, f: file, ...meta});
}
// ---- renaming: a book's title and author are its .txt's first two lines ("\x02Title\nAuthor\n"). A rename rewrites them
// and leaves every other byte as it was, under the same name, so the devices keep their places and notes (those are
// bytes into a chapter). The pictures pack (.img) anchors each picture at a byte offset in the whole .txt, so its
// anchors move by the change in length, and it is written again too. Each file written gets a new t.
const MAX_TITLE = 200, MAX_AUTHOR = 120;
function cleanLine(v, max) {   // trimmed, one line, no control characters, at most max bytes of UTF-8; null when not so
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || /[\u0000-\u001f\u007f\u2028\u2029]/.test(s) || new TextEncoder().encode(s).length > max) return null;
  return s;
}
async function shelfTitle(req, env, home, file) {
  const owner = await env.PERCH.get("shelf:owner");
  if (owner && owner !== home) return json({error: "this shelf belongs to another home"}, 403);
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  if (!b || (b.title === undefined && b.author === undefined)) return json({error: "send a title, an author or both"}, 400);
  const title = b.title === undefined ? undefined : cleanLine(b.title, MAX_TITLE);
  if (title === null) return json({error: "a title is 1 to " + MAX_TITLE + " bytes on one line"}, 400);
  const author = b.author === undefined ? undefined : b.author === "" ? "" : cleanLine(b.author, MAX_AUTHOR);
  if (author === null) return json({error: "an author is up to " + MAX_AUTHOR + " bytes on one line"}, 400);
  const prefix = home + ":shelf:", name = prefix + file, imgName = name.replace(/\.txt$/, ".img");
  const cur = await env.PERCH.getWithMetadata(name, "arrayBuffer");
  if (!cur.value || !cur.metadata || cur.metadata.del) return json({error: "not on the shelf"}, 404);
  const bytes = new Uint8Array(cur.value);
  let end = -1, nl = 0;   // the end of the first two lines
  if (bytes[0] === 2) for (let i = 1; i < bytes.length && i < 4096; i++) if (bytes[i] === 10 && ++nl === 2) { end = i + 1; break; }
  if (end < 0) return json({error: "this book has no title line to change"}, 422);
  const [oldTitle, oldAuthor] = new TextDecoder().decode(bytes.subarray(1, end - 1)).split("\n");
  const t2 = title === undefined ? oldTitle : title, a2 = author === undefined ? oldAuthor : author;
  const head = new TextEncoder().encode("\x02" + t2 + "\n" + a2 + "\n"), delta = head.length - end;
  const body = new Uint8Array(head.length + bytes.length - end); body.set(head); body.set(bytes.subarray(end), head.length);
  const now = Math.floor(Date.now() / 1000), meta = {...cur.metadata, size: body.length, t: Math.max(now, cur.metadata.t + 1), title: title !== undefined ? title : t2.slice(0, 120), author: author !== undefined ? author : a2.slice(0, 80)};   // within KV's 1,024 bytes of metadata, as an upload keeps them
  if (delta) {   // move the pictures' anchors with the text
    const img = await env.PERCH.getWithMetadata(imgName, "arrayBuffer");
    if (img.value && img.metadata && !img.metadata.del && img.value.byteLength >= 8) {
      const pk = new Uint8Array(img.value.slice(0)), v = new DataView(pk.buffer), n = v.getUint16(4, true);
      if (pk[0] !== 0x50 || pk[1] !== 0x49 || 8 + n * 16 > pk.length) return json({error: "this book's pictures pack is not one this service knows"}, 422);
      for (let i = 0; i < n; i++) v.setUint32(8 + i * 16, v.getUint32(8 + i * 16, true) + delta, true);
      await env.PERCH.put(imgName, pk, {metadata: {...img.metadata, t: Math.max(now, img.metadata.t + 1)}});
      try { await env.PERCH.put(name, body, {metadata: meta}); }
      catch (e) { await env.PERCH.put(imgName, img.value, {metadata: {...img.metadata, t: Math.max(now, img.metadata.t + 1) + 1}}); throw e; }   // put the anchors back with the old text
      return json({stored: true, f: file, ...meta});
    }
  }
  await env.PERCH.put(name, body, {metadata: meta});
  return json({stored: true, f: file, ...meta});
}
// ---- folders: a book on the shelf may sit in one (books/<dir>/ on a device that keeps folders). The name is in the
// metadata of the book's text and of each sidecar, and a move gives every one of them a new t, since a device acts
// only on an item whose t is new to it. KV cannot change metadata alone, so a move writes each file again.
const BAD_DIR = "a folder name is up to 32 bytes, without slashes or dots at its start";
const cleanDir = v => { const d = String(v ?? "").trim(); return new TextEncoder().encode(d).length > 32 || /[\/\\\u0000-\u001f\u007f]/.test(d) || d.startsWith(".") || d.includes("..") ? null : d; };
// PUT /v1/shelf/<book.txt>/dir {"dir": "Name"}: file a book under a folder, or under none with ""
async function shelfDir(req, env, home, file) {
  if (req.method !== "PUT") return json({error: "method"}, 405);
  const owner = await env.PERCH.get("shelf:owner");
  if (owner && owner !== home) return json({error: "this shelf belongs to another home"}, 403);
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  const dir = typeof b?.dir === "string" ? cleanDir(b.dir) : null;
  if (dir === null) return json({error: BAD_DIR}, 400);
  const prefix = home + ":shelf:", stem = file.replace(/\.txt$/, ""), now = Math.floor(Date.now() / 1000);
  const have = (await listAll(env, prefix + stem + ".")).filter(k => k.metadata && !k.metadata.del && EXTS.some(e => k.name === prefix + stem + "." + e));
  if (!have.some(k => k.name === prefix + file)) return json({error: "not on the shelf"}, 404);
  const items = [];
  for (const k of have) {   // one at a time: each is read whole and written back
    const m = {...k.metadata};
    if ((m.dir || "") !== dir) {
      const v = await env.PERCH.get(k.name, "arrayBuffer"); if (!v) continue;
      if (dir) m.dir = dir; else delete m.dir;
      m.t = Math.max(now, m.t + 1);
      await env.PERCH.put(k.name, v, {metadata: m});
    }
    items.push({f: k.name.slice(prefix.length), ...m});
  }
  return json({stored: true, dir, items});
}

// ---- what each device last said about itself, so the portal can list devices it cannot reach
async function devices(req, env, home, id) {
  const prefix = home + ":dev:";
  if (!id) {
    if (req.method !== "GET") return json({error: "method"}, 405);
    const keys = await listAll(env, prefix), out = [];
    await Promise.all(keys.map(async k => { try {
      const v = JSON.parse(await env.PERCH.get(k.name)), id = k.name.slice(prefix.length);
      if (!v) return;
      const want = await env.PERCH.get(home + ":rename:" + id);   // a name the app gave that the device has not taken yet
      out.push(want && want !== v.name ? {id, ...v, rename: want} : {id, ...v});
    } catch (e) {} }));
    return json({items: out.sort((a, b) => a.id < b.id ? -1 : 1)});
  }
  if (req.method === "DELETE") { await env.PERCH.delete(prefix + id); return json({removed: true}); }
  if (req.method !== "PUT") return json({error: "method"}, 405);
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  if (!b || typeof b !== "object") return json({error: "bad report"}, 400);
  const cur = await env.PERCH.get(prefix + id);
  if (!cur && (await listAll(env, prefix)).length >= MAX_DEVS) return json({error: "too many devices"}, 409);
  const o = {name: str(b.name, 32) || "Perch", kind: str(b.kind, 32) || "", type: b.type === "epaper" ? "epaper" : "lcd", t: Math.floor(Date.now() / 1000)};
  const fw = str(b.fw, 16); if (fw) o.fw = fw;   // the firmware's version, shown by the app
  if (int(b.bat, 0, 100)) o.bat = b.bat; if (b.charging) o.charging = 1; if (int(b.free, 0, Number.MAX_SAFE_INTEGER)) o.free = b.free;
  o.books = (Array.isArray(b.books) ? b.books : []).slice(0, MAX_DEV_BOOKS).filter(x => x && typeof x.f === "string" && SHELF_NAME.test(x.f)).map(x => ({f: x.f, pct: int(x.pct, -1, 100) ? x.pct : -1}));
  await env.PERCH.put(prefix + id, JSON.stringify(o));
  const want = await env.PERCH.get(home + ":rename:" + id);
  if (want && want === o.name) { await env.PERCH.delete(home + ":rename:" + id); return json({stored: true}); }   // taken
  return json(want ? {stored: true, rename: want} : {stored: true});
}

// PUT /v1/dev/<id>/name {"name": "..."}: the app renames a device; the device takes it from its next report's answer
async function rename(req, env, home, id) {
  if (req.method !== "PUT") return json({error: "method"}, 405);
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  const name = typeof b?.name === "string" ? b.name.trim() : "";
  if (!name || [...name].length > 32 || /[\u0000-\u001f\u007f]/.test(name)) return json({error: "a name is 1 to 32 characters"}, 400);
  if (!(await env.PERCH.get(home + ":dev:" + id))) return json({error: "no such device"}, 404);
  await env.PERCH.put(home + ":rename:" + id, name);
  return json({stored: true, rename: name});
}

// GET /v1/fonts/<file>: a font pack from the Worker's own files. A new pack gets a new version in its name, so a name's
// bytes never change and may be kept for good. The Sticky refuses a body of unknown length, so the whole file is read
// and sent with its length rather than streamed through.
const FONT_NAME = /^[a-z]+\.v[0-9]+\.pfp$/;
async function font(req, env, url, file) {
  if (req.method !== "GET") return json({error: "method"}, 405);
  if (!FONT_NAME.test(file)) return json({error: "no such font"}, 404);
  const res = await env.ASSETS.fetch(new URL("/fonts/" + file, url));
  if (res.status !== 200) return json({error: "no such font"}, 404);
  const body = await res.arrayBuffer();
  return new Response(body, {headers: {"content-type": "application/octet-stream", "content-length": String(body.byteLength),
    "cache-control": "private, max-age=31536000, immutable, no-transform", ...CORS}});
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return url.pathname === "/mcp" ? mcp(req) : new Response(null, {status: 204, headers: CORS});
    if (url.pathname === "/v1/hello") return json({perch: "cloud", shelf: true});   // how the portal page knows it is served from here, not from a device
    const auth = await oauth(req, env, url, homeOf); if (auth) return auth;   // OAuth for /mcp (oauth.js): discovery, register, authorize, token
    const key = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "") || url.searchParams.get("k") || "";
    if (url.pathname === "/mcp") {   // an assistant: an OAuth token, or the home key as on every route
      if (isToken(key)) { const h = await tokenHome(env, key, url.origin); return h ? mcp(req, env, h, ctx) : unauthorized(url.origin, "the token is not good, or has expired"); }
      if (key.length < 24 || key.length > 128) return unauthorized(url.origin);
      return mcp(req, env, await homeOf(key), ctx);
    }
    if (isToken(key)) return json({error: "an OAuth token opens /mcp only; this route takes the home key"}, 401);   // else it would be hashed into a home of its own
    if (key.length < 24 || key.length > 128) return json({error: "home key required"}, 401);
    const home = await homeOf(key);
    if (url.pathname === "/v1/notes") {   // every book's notes, for the portal
      if (req.method !== "GET") return json({error: "method"}, 405);
      const prefix = home + ":notes:", names = []; let cursor;
      do { const l = await env.PERCH.list({prefix, cursor}); for (const k of l.keys) names.push(k.name); cursor = l.list_complete ? null : l.cursor; } while (cursor);
      const out = {};
      await Promise.all(names.map(async n => { const items = JSON.parse((await env.PERCH.get(n)) || "[]").filter(i => !i.del); if (items.length) out[n.slice(prefix.length)] = items; }));
      return json(out);
    }
    const fm = /^\/v1\/fonts\/(.*)$/.exec(url.pathname);
    if (fm) return font(req, env, url, fm[1]);
    const sr = /^\/v1\/shelf\/([^/]{1,64}\.txt)$/.exec(url.pathname);
    if (sr && req.method === "PATCH") return SHELF_NAME.test(sr[1]) && !sr[1].includes("..") ? shelfTitle(req, env, home, sr[1]) : json({error: "bad name"}, 400);
    const sd = /^\/v1\/shelf\/([^/]{1,64}\.txt)\/dir$/.exec(url.pathname);
    if (sd) return SHELF_NAME.test(sd[1]) ? shelfDir(req, env, home, sd[1]) : json({error: "bad name"}, 400);
    if (url.pathname.startsWith("/v1/manga")) return manga(req, env, home, url, ctx);
    if (url.pathname.startsWith("/v1/articles") || url.pathname === "/v1/reading" || url.pathname.startsWith("/v1/reading/")) return articles(req, env, home, url, ctx);
    const sm = /^\/v1\/shelf(?:\/([^/]{1,64}))?$/.exec(url.pathname);
    if (sm) return shelf(req, env, home, sm[1]);
    const rn = /^\/v1\/dev\/([A-Za-z0-9_-]{1,32})\/name$/.exec(url.pathname);
    if (rn) return rename(req, env, home, rn[1]);
    const dm = /^\/v1\/dev(?:\/([A-Za-z0-9_-]{1,32}))?$/.exec(url.pathname);
    if (dm) return devices(req, env, home, dm[1]);
    const nm = /^\/v1\/notes\/([A-Za-z0-9._-]{1,64})$/.exec(url.pathname);
    if (nm) return notes(req, env, home + ":notes:" + nm[1]);
    const m = /^\/v1\/pos(?:\/([A-Za-z0-9._-]{1,64}))?$/.exec(url.pathname);
    if (!m) return json({error: "not found"}, 404);
    const prefix = home + ":pos:";

    if (!m[1]) {   // the positions live in each key's metadata, so listing needs no further reads
      if (req.method !== "GET") return json({error: "method"}, 405);
      const out = {}; let cursor;
      do { const l = await env.PERCH.list({prefix, cursor}); for (const k of l.keys) if (k.metadata) out[k.name.slice(prefix.length)] = k.metadata; cursor = l.list_complete ? null : l.cursor; } while (cursor);
      return json(out);
    }
    const name = prefix + m[1];
    if (req.method === "GET") { const cur = await env.PERCH.getWithMetadata(name); return json(cur.metadata || {}); }
    if (req.method !== "PUT") return json({error: "method"}, 405);
    let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
    if (!int(b.ch, 0, 4096) || !int(b.rel, 0, 1 << 30) || !int(b.len, 0, 1 << 30) || !int(b.t, 1600000000, 4102444800)) return json({error: "bad position"}, 400);
    const pos = {ch: b.ch, rel: b.rel, len: b.len, pct: int(b.pct, 0, 100) ? b.pct : 0, t: b.t, dev: String(b.dev || "").slice(0, 32)};
    const cur = (await env.PERCH.getWithMetadata(name)).metadata;
    if (cur && cur.t >= pos.t) return json({stored: false, pos: cur});   // someone read further along in time: keep theirs
    await env.PERCH.put(name, "", {metadata: pos});
    return json({stored: true, pos});
  },
};
