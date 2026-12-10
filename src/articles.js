// Articles: publications a home follows (Substack, any RSS or Atom feed, or a beehiiv publication that has no feed), and their posts as text a Perch reads.
// A device cannot parse a web page and a browser cannot ask Substack (no CORS), so it all goes through here.
//   GET /v1/articles                       the sources followed: {items: [{id, kind, title, url, fav, t} | {id, del: 1, t}]}
//   PUT /v1/articles/<id>  {kind, url, title, fav}   follow, or change (just {fav} stars one); DELETE unfollows
//   GET /v1/articles/search?q=             Substack publications: {items: [{id, kind, title, url, by, about, logo}]}
//   GET /v1/articles/probe?url=            what is at an address: one such item, or 404; a writer's profile gives their publication, a post's link the one it is in
//   GET /v1/articles/<id>/posts            newest first, up to 25: {items: [{p, title, by, date, words, pics, gate, sub?}]}; pics -1: not known; sub: the subtitle, when there is one
//                                          v, when present: the times a feed's post was made again with changed bytes, so a device fetches it again
//   GET /v1/articles/<id>/post/<p>/text    the post as Perch book text (see article.js)
//   GET /v1/articles/<id>/post/<p>/pics    its pictures as a "PI" pack (see the README); 404 when it has none
//   GET /v1/articles/<id>/post/<p>/avatar  its writer's picture, 48 x 48 grey ("PG", 8 bits); 404 when there is none
//   DELETE /v1/articles/<id>/post/<p>      takes one post out of a feed's list for good (a feed's only: 400 for a Substack post)
//   GET /v1/articles/<id>/logo             the source's own picture, 48 x 48 grey ("PG"); 404 when it has none. The list names it as logo, when known
//   GET /v1/articles/link?url=             what a link is, storing nothing: {is: "post", id, url, title, by, pub, date, gate} or {is: "source", ...as probe}
//   POST /v1/articles/add {url}            one link, shared or pasted: a post goes on the reading list, anything else is followed.
//                                          {is: "post", ...its reading-list item} or {is: "source", ...its list item}; 422 for a page that is neither
//   GET /v1/reading                        the posts saved: {items: [{id, url, title, by, pub, date, added, words, pics, gate, sub?, v?, t} | {id, del: 1, t}]}
//   PUT /v1/reading/<id> {url}             saves the post at url, whose id this must be (a re-add after a removal); DELETE removes it
//   PUT /v1/reading/<id> {src}             saves post <id> of the followed source src (a device's "keep"), a feed's post included
//   GET /v1/reading/<id>/text|pics|avatar|logo   as a followed post's, and its publication's picture. id is the post's p.
// kind is "substack" or "feed". id is ten hex digits made here from the source's address, so search and probe give
// it and nobody else works it out. p is unique over all sources, since a device keeps a post as art-<p>.txt and its place and notes go under that name: a
// Substack post is its number, a feed item "f" and eleven hex digits. gate 1: only the public preview can be had.
// A post is converted once and kept: places and picture anchors are byte offsets, so its bytes must never change.
// A feed's items are kept as they are first seen (a feed holds only its newest); a Substack post when first asked for.
// These routes fetch from other sites and store what they make, so they are the shelf owner's alone.
import BC from "../portal/convert.js";
import HYPH from "../portal/hyph-en-us.txt";
import { convert, unescape, MAX_PICS } from "./article.js";
const UA = "PerchSync/1";
const CORS = {"access-control-allow-origin": "*", "access-control-allow-methods": "GET, PUT, POST, DELETE, OPTIONS", "access-control-allow-headers": "authorization, content-type"};
const json = (body, status = 200, cache = "no-store") => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json", "cache-control": cache, ...CORS}});
const bytesOut = (b, cache = "no-store") => new Response(b, {headers: {"content-type": "application/octet-stream", "content-length": String(b.byteLength), "cache-control": cache, ...CORS}});
const fail = (status, message, retry) => { const e = new Error(message); e.status = status; if (retry) e.retry = retry; return e; };
const MAX_SOURCES = 64, TOMB_DAYS = 180, POSTS = 25, FEED_KEEP = 100, FEED_GONE = 200, FEEDV = 2, MAX_FEED = 4 << 20, FEED_STEP = 6, MAX_PICTURE = 12 << 20, VERSION = 1;
const ID = /^[0-9a-f]{10}$/, POST = /^(?:\d{1,12}|f[0-9a-f]{11})$/;
const PIC_W = 416, PIC_H = 672, PIC_MIN = 32;

let hyphReady = false;
const hyphenate = s => { if (!hyphReady) { BC.setHyphenationPatterns(HYPH); hyphReady = true; } return BC.hyphenate(s); };
const line = (v, n) => BC.title(unescape(String(v || "").replace(/<[^>]+>/g, " "))).replace(/[\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);   // what a device's fonts can draw
// a post's subtitle for the list: one line, at most 200 bytes, cut at a word; "" when there is none worth showing
function subOf(v, title) {
  let t = line(v, 400); if (!t || /^\.+$/.test(t) || t.toLowerCase() === String(title || "").toLowerCase()) return "";
  const enc = new TextEncoder(); if (enc.encode(t).length <= 200) return t;
  while (enc.encode(t).length > 197) t = t.slice(0, -1);
  return t.replace(/\s+\S*$/, "").replace(/[\s,;:.-]+$/, "") + "...";
}
async function hex(s, n) { const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, n); }
const keysOf = async (env, prefix) => { const out = []; let cursor; do { const l = await env.PERCH.list({prefix, cursor}); out.push(...l.keys); cursor = l.list_complete ? null : l.cursor; } while (cursor); return out; };
async function store(env, key, value, options) {   // KV's free plan allows 1,000 writes a day; past that the answer says so
  try { await env.PERCH.put(key, value, options); }
  catch (e) { if (/limit|quota|exceeded|429/i.test(String(e && e.message))) throw fail(429, "the service's storage writes for today are used up; try again after midnight UTC", 3600); throw e; }
}

// An address a home may name: a public web address, nothing on a private network or by number
function publicUrl(v) {
  let s = String(v || "").trim(); if (!s || s.length > 600) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = "https://" + s;
  let u; try { u = new URL(s); } catch (e) { return null; }
  const h = u.hostname.toLowerCase();
  if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || (u.port && u.port !== "443" && u.port !== "80")) return null;
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || /(^|\.)(localhost|local|internal|lan|home|arpa|test|invalid|onion)$/.test(h)) return null;
  u.hash = "";
  return u;
}
const idOf = url => hex(url, 10);
async function get(url, accept, max) {
  let r; try { r = await fetch(url, {headers: {"user-agent": UA, accept}, redirect: "follow", signal: AbortSignal.timeout(20000)}); } catch (e) { throw e && e.name === "TimeoutError" ? fail(504, "that site did not answer in time") : fail(502, "that address did not answer"); }   // a site that holds a request open would hold the answer forever
  if (r.status === 429) throw fail(429, "that site is busy", r.headers.get("retry-after") || "60");
  if (!r.ok) throw Object.assign(fail(r.status === 404 ? 404 : 502, "that address answered " + r.status), {code: r.status});
  if (+r.headers.get("content-length") > max) throw fail(502, "that answer is too large");
  const b = await r.arrayBuffer(); if (b.byteLength > max) throw fail(502, "that answer is too large");
  return {bytes: b, type: r.headers.get("content-type") || "", url: r.url || url};
}
const getText = async (url, accept, max = MAX_FEED) => { const r = await get(url, accept, max); return {...r, text: new TextDecoder().decode(r.bytes)}; };
const getJson = async (url, max) => { const r = await getText(url, "application/json", max); try { return JSON.parse(r.text); } catch (e) { throw fail(502, "that address did not answer as expected"); } };
// answers many requests share are kept at the edge for a while: no KV write, and the site is asked less
async function cached(ctx, key, seconds, make) {
  const k = new Request("https://perch.cache/" + key), hit = await caches.default.match(k).catch(() => null);
  if (hit) return hit;
  const res = await make();
  if (res.status === 200) { const c = res.clone(); c.headers.set("cache-control", "public, max-age=" + seconds); ctx.waitUntil(caches.default.put(k, c).catch(() => {})); }
  return res;
}

// ---- feeds: RSS 2 and Atom, read with patterns (a Worker has no XML parser)
const field = (x, tag) => { const m = new RegExp("<" + tag + "\\b([^>]*)>([\\s\\S]*?)</" + tag + ">", "i").exec(x); if (!m) return ""; const c = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(m[2]); return c ? c[1] : /type\s*=\s*["']xhtml["']/i.test(m[1]) ? m[2] : unescape(m[2]); };
const linkOf = x => { const a = /<link\b[^>]*\brel\s*=\s*["']alternate["'][^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(x) || /<link\b(?![^>]*\brel\s*=\s*["'](?:self|hub|enclosure|replies)["'])[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(x); return a ? unescape(a[1]) : field(x, "link").trim(); };
function parseFeed(xml) {
  if (!/<(rss|feed|rdf:RDF)\b/i.test(xml.slice(0, 2000))) return null;
  const first = xml.search(/<(item|entry)\b/i), top = first < 0 ? xml : xml.slice(0, first);
  const feed = {title: field(top, "title"), about: field(top, "description") || field(top, "subtitle"), link: linkOf(top), substack: /<generator>\s*Substack\s*<\/generator>/i.test(top), medium: /<generator>\s*Medium\s*<\/generator>/i.test(top),
    by: field(top, "copyright") || field(/<author\b[\s\S]*?<\/author>/i.exec(top)?.[0] || "", "name"), logo: field(/<image\b[\s\S]*?<\/image>/i.exec(top)?.[0] || "", "url").trim() || field(top, "icon").trim() || field(top, "logo").trim(),
    lang: (field(top, "language") || /xml:lang\s*=\s*["']([^"']+)/i.exec(top)?.[1] || "en").trim().toLowerCase(), items: []};
  for (const m of xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)) {
    const x = m[0], link = linkOf(x), when = Date.parse(field(x, "pubDate") || field(x, "published") || field(x, "updated") || field(x, "dc:date")) / 1000;
    feed.items.push({guid: (field(x, "guid") || field(x, "id") || link).trim(), link, title: field(x, "title"), date: when > 0 ? Math.floor(when) : 0,
      by: field(x, "dc:creator") || field(/<author\b[\s\S]*?<\/author>/i.exec(x)?.[0] || "", "name") || field(x, "author"),
      html: field(x, "content:encoded") || field(x, "content") || field(x, "description") || field(x, "summary"),
      sum: field(x, "content:encoded") || field(x, "content") ? field(x, "description") || field(x, "summary") : ""});   // a summary beside a fuller body
    if (feed.items.length >= 60) break;
  }
  return feed;
}

// ---- beehiiv: a publication there has a feed only if its writer turned one on, so one without is followed by its
// front page, which lists its newest posts; each post's own page is then read once. It is kept as a "feed" source
// (its address the front page's), so everything a feed's posts can do, its posts can.
const BEEHIIV = /media\.beehiiv\.com\/[^"'\s]*uploads\/publication\//;   // a publication's own pictures: what marks a page as beehiiv's on a domain of its own
const metaOf = (html, name) => { const m = new RegExp("<meta\\b[^>]*\\b(?:property|name)\\s*=\\s*[\"']" + name + "[\"'][^>]*>", "i").exec(html), c = m && /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[0]); return c ? unescape(c[1] ?? c[2]) : ""; };
// the publication a page belongs to, {origin, title, links: its posts' addresses in the page's order}; null for a page that is not beehiiv's
function beehiivAt(html, at) {
  let host; try { host = new URL(at).hostname; } catch (e) { return null; }
  if (!/\.beehiiv\.com$/.test(host) && !BEEHIIV.test(html)) return null;
  const canon = /<link\b[^>]*\brel\s*=\s*["']canonical["'][^>]*>/i.exec(html), ch = canon && /\bhref\s*=\s*["']([^"']+)["']/i.exec(canon[0]);
  const o = publicUrl(ch ? unescape(ch[1]) : metaOf(html, "og:url")) || publicUrl(at); if (!o) return null;   // the address the page gives itself: the one typed may only lead to it
  const links = [], seen = new Set();
  for (const m of html.matchAll(/\bhref\s*=\s*["'](https?:\/\/[^"'\/?#]+)?\/p\/([A-Za-z0-9_-]{1,200})\/?["'?#]/g)) { if (m[1] && m[1].toLowerCase() !== o.origin) continue; if (!seen.has(m[2])) { seen.add(m[2]); links.push(o.origin + "/p/" + m[2]); } if (links.length >= 60) break; }
  return {origin: o.origin, title: metaOf(html, "og:site_name"), links, lang: (/<html\b[^>]*\blang\s*=\s*["']([^"']+)/i.exec(html)?.[1] || "en").toLowerCase()};
}
// one post's page as a feed's item. null: a beehiiv page that is not a post, or a post with nothing that can be read,
// which asking again would not change. undefined: not beehiiv's page at all (a check, an error page), which it might.
function beehiivPost(html, at) {
  const pub = beehiivAt(html, at); if (!pub) return undefined;
  let a = null; for (const m of html.matchAll(/<script\b[^>]*\btype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) { try { const j = JSON.parse(m[1]); if (j && /Article|Posting/.test(String(j["@type"]))) { a = j; break; } } catch (e) {} }
  if (!a) return null;
  const gate = a.isAccessibleForFree === false ? 1 : 0, s = /<div\b[^>]*\bid\s*=\s*["']content-blocks["'][^>]*>/i.exec(html);
  const re = /<(\/?)div\b[^>]*>/gi; re.lastIndex = s ? s.index : 0; let n = 0, end = -1, t;
  while (s && (t = re.exec(html))) { n += t[1] ? -1 : 1; if (!n) { end = re.lastIndex; break; } }
  if (end < 0 && !gate) return null;   // a subscribers' post may show nothing at all: it is listed, with the note that says so
  let slug = null; try { slug = /^\/p\/([A-Za-z0-9_-]{1,200})\/?$/.exec(new URL(String(a.url || ""), at).pathname) || /^\/p\/([A-Za-z0-9_-]{1,200})\/?$/.exec(new URL(at).pathname); } catch (e) {}
  if (!slug) return null;
  const body = end < 0 ? "" : html.slice(s.index, end).replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, ""), who = [].concat(a.author || []).map(x => x && x.name).filter(Boolean).join(", "), when = Date.parse(a.datePublished) / 1000;
  if (!gate && !body.replace(/<[^>]+>/g, "").trim() && !/<img\b/i.test(body)) return null;
  const link = pub.origin + "/p/" + slug[1], logo = String(a.publisher?.logo?.url || "");
  return {guid: link, link, title: String(a.headline || metaOf(html, "og:title") || ""), date: when > 0 ? Math.floor(when) : 0, by: who, html: body, sum: String(a.description || ""), sub: String(a.description || ""), gate, lang: pub.lang, drop: t => /^log\s?in or subscribe to participate\.?$/i.test(t),   // what a poll says to a reader who is not signed in
    pub: {origin: pub.origin, title: String(a.publisher?.name || pub.title || ""), logo: /^https:\/\//.test(logo) && logo.length <= 300 ? logo : ""}};
}
const beehiivRead = async link => { const r = await getText(link, "text/html"); return beehiivPost(r.text, r.url); };

// ---- what is at an address: a Substack publication, a feed, or a page that names its feed
async function substackAt(origin) {   // the publication at this origin, or null
  let f; try { f = parseFeed((await getText(origin + "/feed", "application/rss+xml, application/xml, text/xml")).text); } catch (e) { return null; }
  if (!f || !f.substack) return null;
  let url = origin; try { const l = publicUrl(f.link); if (l) url = l.origin; } catch (e) {}
  return {id: await idOf(url), kind: "substack", title: line(f.title, 120), url, by: line(f.by, 80), about: line(f.about, 200), logo: f.logo.slice(0, 600)};
}
// A writer's profile (substack.com/@name, or a bare @name) is not a publication: it stands for the one they write
async function profileAt(handle) {
  let j; try { j = await getJson("https://substack.com/api/v1/user/" + encodeURIComponent(handle) + "/public_profile"); } catch (e) { throw fail(404, "no writer of that name was found on Substack"); }
  const pubs = [j.primaryPublication, ...(j.publicationUsers || []).map(x => x && x.publication)].filter(p => p && (p.custom_domain || p.subdomain));
  for (const pub of pubs) { const u = publicUrl("https://" + (pub.custom_domain || pub.subdomain + ".substack.com")), s = u && await substackAt(u.origin); if (s) return s; }
  throw fail(404, "that writer has no publication");
}
// Medium answers 403 to a service like this one for its pages, but not for its feeds, so a page's address is turned into
// its feed's: medium.com/@name (or a post under it) and medium.com/<publication> to medium.com/feed/..., a writer's or
// publication's own subdomain to its /feed. A Medium site on a domain of its own is reached by the fallback below.
// DEV (dev.to) is mapped the same way, since its post pages do not name their writer's feed.
const MEDIUM_NOT = /^(?:m|p|tag|tags|topic|topics|search|me|plans|membership|about|creators|policy|jobs-at-medium|feed|signin|new-story|_)$/i;
function siteFeed(u) {
  const h = u.hostname.toLowerCase(), first = u.pathname.split("/").filter(Boolean)[0] || "";
  if (/^(?:www\.)?medium\.com$/.test(h)) return first && !MEDIUM_NOT.test(first) ? publicUrl("https://medium.com/feed/" + first) : null;
  if (/^(?:www\.)?dev\.to$/.test(h)) return /^[A-Za-z0-9_]{1,60}$/.test(first) && !/^(?:feed|t|top|latest|search|settings|enter|about|faq|api|tags|listings|videos|podcasts)$/i.test(first) ? publicUrl("https://dev.to/feed/" + first) : null;   // DEV's post pages name no feed; its writer's feed is dev.to/feed/<name>
  if (/^[a-z0-9-]+\.medium\.com$/.test(h) && !/^(?:www|help|policy|link|cdn-images-\d+|miro)\./.test(h) && first !== "feed") return publicUrl("https://" + h + "/feed");
  return null;
}
const FEEDS = "application/atom+xml, application/rss+xml, application/xml, text/xml";
async function probe(raw) {
  const name = /^@([A-Za-z0-9_-]{1,60})$/.exec(String(raw || "").trim());
  if (name) return profileAt(name[1]);
  let u = publicUrl(raw); if (!u) throw fail(400, "that is not a web address");
  u = siteFeed(u) || u;
  // a link to one post on substack.com itself stands for the publication the post is in, which need not be its writer's own
  const main = /^(?:www\.)?substack\.com$/.test(u.hostname), one = main && /^\/(?:@[A-Za-z0-9_-]{1,60}|home\/post|inbox\/post)\/p-(\d{1,12})(?:\/|$)/.exec(u.pathname);
  if (one) {
    let j; try { j = await getJson("https://substack.com/api/v1/posts/by-id/" + one[1]); } catch (e) { throw fail(404, "that post was not found on Substack"); }
    const pub = j.publication || {}, o = (pub.custom_domain || pub.subdomain) && publicUrl("https://" + (pub.custom_domain || pub.subdomain + ".substack.com")), s = o && await substackAt(o.origin);
    if (s) return s;
    throw fail(404, "that post's publication could not be found");
  }
  const share = u.hostname === "open.substack.com" && /^\/pub\/([a-z0-9-]{1,60})(?:\/|$)/i.exec(u.pathname);   // the address Substack's Share button gives
  if (share) { const s = await substackAt("https://" + share[1].toLowerCase() + ".substack.com"); if (s) return s; throw fail(404, "no publication was found at that address"); }
  const prof = main && /^\/@([A-Za-z0-9_-]{1,60})(?:\/.*)?$/.exec(u.pathname);
  if (prof) return profileAt(prof[1]);
  if (u.pathname === "/" || /\.substack\.com$/.test(u.hostname) && !/feed|rss|atom|xml/i.test(u.pathname)) { const s = await substackAt(u.origin); if (s) return s; }
  let r, f, at = u.href;
  try { r = await getText(u.href, FEEDS + ", text/html;q=0.8"); }
  catch (e) {   // a site that refuses its pages to services (Medium on a domain of its own does) may still give its feed
    if (e.code !== 403 && e.code !== 401) throw e;
    const alt = publicUrl(u.origin + "/feed"); let fr = null; try { fr = alt && alt.href !== u.href ? await getText(alt.href, FEEDS) : null; } catch (e2) { if (e2.status === 429) throw e2; }
    if (!fr || !parseFeed(fr.text)) throw e;
    r = fr; at = alt.href;
  }
  f = parseFeed(r.text);
  if (!f) {   // a page: the feed it names. What it names may be gone, so its others, and the links to feeds on the page itself, are tried too (three at most)
    const tries = [], page = new URL(r.url);
    for (const m of r.text.matchAll(/<link\b[^>]*\btype\s*=\s*["']application\/(?:rss|atom)\+xml["'][^>]*>/gi)) { const h = /\bhref\s*=\s*["']([^"']+)["']/i.exec(m[0]); if (h) tries.push({href: h[1]}); }
    for (const m of r.text.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#]{1,300})["']/gi)) if (/(?:^|\/)(?:rss|atom|feed)(?:\.xml)?\/?$|\.(?:rss|atom)$|(?:rss|atom|feed)\.xml$/i.test(m[1].replace(/\?.*$/, ""))) tries.push({href: m[1], own: 1});   // a link on the page counts only on the page's own site
    const seen = new Set(); let next = null, err = null;
    for (const t of tries) {
      let n = null; try { n = publicUrl(new URL(unescape(t.href), r.url).href); } catch (e) {}
      if (!n || seen.has(n.href) || t.own && n.hostname !== page.hostname) continue;
      if (seen.add(n.href).size > 3) break;
      try { const fr = await getText(n.href, FEEDS), ff = parseFeed(fr.text); if (ff) { f = ff; at = n.href; next = n; break; } } catch (e) { if (e.status === 429) throw e; err = err || e; }
    }
    if (!next) {   // a beehiiv publication with no feed is followed by its front page
      const b = beehiivAt(r.text, r.url);
      if (!b || !b.links.length && !/\.beehiiv\.com$/.test(new URL(b.origin).hostname)) throw fail(404, err && err.status === 404 ? "the feed that page names is not there" : "no feed was found at that address");
      const url = b.origin + "/", front = new URL(r.url).pathname === "/";
      return {id: await idOf(url), kind: "feed", title: line(b.title, 120) || new URL(url).hostname, url, by: "", about: front ? line(metaOf(r.text, "description"), 200) : "", logo: iconOf(r.text.slice(0, 200000), r.url).slice(0, 600)};
    }
  }
  if (f.substack) { const o = publicUrl(f.link); const s = o && await substackAt(o.origin); if (s) return s; }
  return {id: await idOf(at), kind: "feed", title: line(f.title, 120) || new URL(at).hostname, url: at, by: line(f.by, 80), about: line(f.about, 200), logo: /^https?:/.test(f.logo) ? f.logo.slice(0, 600) : ""};
}
const ONSUBSTACK = /^https:\/\/(?:substack-post-media|bucketeer-[\w-]+)\.s3\.amazonaws\.com\//;   // Substack's own storage: the only pictures its image service will fetch (it answers 404 for any other site's)
const small = u => { u = String(u || ""); return !/^https:\/\//.test(u) || u.length > 400 ? "" : ONSUBSTACK.test(u) ? "https://substackcdn.com/image/fetch/w_96,c_limit,f_auto,q_auto:good/" + encodeURIComponent(u) : u; };   // a logo at the size a list shows it: Substack's, from its image service; any other site's (and one already on substackcdn), as it is
// Substack's own search for publications answers nothing, so this goes by its search for writers and lists what they publish
async function search(q, ctx) {
  q = String(q || "").trim().slice(0, 100); if (!q) return json({items: []});
  const out = [], seen = new Set(), add = it => { if (it && it.title && !seen.has(it.id)) { seen.add(it.id); out.push(it); } };
  return cached(ctx, "art/search3/" + encodeURIComponent(q.toLowerCase()), 600, async () => {
    if (/^\S+\.\S+$|^@\S+$/.test(q)) try { add(await probe(q)); } catch (e) {}   // an address or a writer's @name typed into the search
    try {
      const j = await getJson("https://substack.com/api/v1/profile/search?query=" + encodeURIComponent(q) + "&page=0", 24 << 20);   // its answer carries every writer's whole profile, and runs to megabytes
      for (const r of j.results || []) for (const pub of [r.primary_publication, ...(r.publicationUsers || []).map(x => x.publication)]) {
        if (!pub || !pub.name || !(pub.custom_domain || pub.subdomain) || out.length >= 20) continue;
        const u = publicUrl("https://" + (pub.custom_domain || pub.subdomain + ".substack.com")); if (!u) continue;
        add({id: await idOf(u.origin), kind: "substack", title: line(pub.name, 120), url: u.origin, by: line(pub.author_id === r.id || !pub.author_id ? r.name : "", 80), about: line(pub.hero_text || (pub.author_id === r.id ? r.bio : ""), 200), logo: small(pub.logo_url)});
      }
    } catch (e) { if (!out.length) throw e; }
    return json({items: out});
  });
}

// ---- the sources a home follows: one key each, the facts in its metadata, so the list reads no values
const shown = (it, logos) => it.del ? {id: it.id, del: 1, t: it.t} : {id: it.id, kind: it.kind, title: it.title, url: it.url, fav: it.fav ? 1 : 0, t: it.t, ...(it.lv ? {lv: it.lv} : {}), ...(logos && it.logo && !PLAIN.test(it.logo) ? {logo: /\.ico(?:$|\?)/i.test(it.logo) ? it.logo : small(it.logo)} : {})};   // flat, and in this order; logo, only for ?logos=1 (a browser's): its picture's address at list size, once it is known
const metaFits = m => new TextEncoder().encode(JSON.stringify(m)).length <= 1000;   // KV keeps at most 1,024 bytes of metadata
// A source's own picture: a Substack publication's logo, a feed's image or icon, else its site's icon. Found once and
// kept in the source's metadata ("" when it has none); t is left alone, since nothing a device keeps depends on it.
const iconOf = (html, base) => { for (const rel of ["apple-touch-icon(?:-precomposed)?", "(?:shortcut )?icon"]) { const m = new RegExp("<link\\b[^>]*\\brel\\s*=\\s*[\"']" + rel + "[\"'][^>]*>", "i").exec(html), h = m && /\bhref\s*=\s*["']([^"']+)["']/i.exec(m[0]); if (h) try { const u = publicUrl(new URL(unescape(h[1]), base).href); if (u && !/\.svg(?:$|\?)/i.test(u.pathname)) return u.href; } catch (e) {} } return ""; };   // a drawing (.svg) cannot be made into a picture here
const PLAIN = /img(?:%2F|\/)substack\.png/i, known = l => l !== undefined && !PLAIN.test(l);   // Substack's own mark, which it gives for a publication that has no logo: not a logo to keep
async function findLogo(src) {
  if (src.kind === "substack") {
    const s = await substackAt(src.url); if (s && /^https:\/\//.test(s.logo) && !PLAIN.test(s.logo)) return s.logo;
    const j = await getJson(src.url + "/api/v1/archive?sort=new&limit=1"), p = (Array.isArray(j) ? j : j.posts || [])[0];   // a publication with no logo of its own is shown by its writer's picture
    return p ? faceOf(p) : "";
  }
  let f = null; try { f = parseFeed((await getText(src.url, "application/atom+xml, application/rss+xml, application/xml, text/xml")).text); } catch (e) {}
  if (f && /^https?:\/\//.test(f.logo) && publicUrl(f.logo)) return f.logo.slice(0, 600);
  const site = (f && publicUrl(f.link)) || publicUrl(new URL(src.url).origin);
  try { const r = await getText(site.href, "text/html", 2 << 20), u = iconOf(r.text.slice(0, 200000), r.url); if (u) return u.slice(0, 600); } catch (e) {}
  try { const u = site.origin + "/favicon.ico", r = await get(u, "image/*", 1 << 20), b = new Uint8Array(r.bytes); if (b.length > 22 && ((b[0] === 0 && b[1] === 0 && b[2] === 1) || (b[0] === 0x89 && b[1] === 0x50))) return u; } catch (e) {}   // the icon a site keeps where browsers look for it
  return "";
}
const LOGO_AGAIN = 30 * 86400;   // a logo is looked for again after this long: a publication may change it
// lv, in a source's entry, is a small number that changes whenever its logo does: a device that keeps the picture fetches it again when lv differs
async function logoOf(env, home, id, src, again) {
  if (known(src.logo) && !again) return src.logo;
  let logo = ""; try { logo = await findLogo(src); } catch (e) { if (e.status === 429) throw e; }
  const cur = (await env.PERCH.getWithMetadata(home + ":art:" + id)).metadata, had = cur && known(cur.logo) ? cur.logo : "";
  if (logo.length > 300) logo = "";
  if (!logo) logo = had;   // a look that found nothing does not take away the one it has
  if (cur && !cur.del) {
    const lv = cur.logo !== undefined && cur.logo !== logo ? ((cur.lv | 0) % 9999) + 1 : cur.lv | 0, meta = {...cur, logo, lc: Math.floor(Date.now() / 1000), ...(lv ? {lv} : {})};
    if (metaFits(meta)) await store(env, home + ":art:" + id, "", {metadata: meta}); else if (!had) logo = "";
  }
  return logo;
}
const sourceOf = async (env, home, id) => { const m = (await env.PERCH.getWithMetadata(home + ":art:" + id)).metadata; return m && !m.del ? m : null; };
async function clearSource(env, home, id) { for (const pre of [":artb:", ":artk:"]) for (const k of await keysOf(env, home + pre + id + ":")) await env.PERCH.delete(k.name); await env.PERCH.delete(home + ":artl:" + id); }
async function sources(req, env, home, id, ctx, logos) {
  const prefix = home + ":art:", now = Math.floor(Date.now() / 1000);
  if (!id) {
    if (req.method !== "GET") return json({error: "method"}, 405);
    const items = (await keysOf(env, prefix)).filter(k => k.metadata).map(k => ({id: k.name.slice(prefix.length), ...k.metadata}));
    ctx.waitUntil(Promise.all(items.filter(it => !it.del && (!known(it.logo) || now - (it.lc | 0) > LOGO_AGAIN)).sort((a, b) => known(a.logo) - known(b.logo)).slice(0, 2).map(it => logoOf(env, home, it.id, it, true).catch(() => {}))));   // a source followed before logos were kept is asked about, a couple a listing
    return json({items: items.map(it => shown(it, logos)).sort((a, b) => a.id < b.id ? -1 : 1)});
  }
  if (req.method !== "PUT" && req.method !== "DELETE") return json({error: "method"}, 405);
  const cur = (await env.PERCH.getWithMetadata(prefix + id)).metadata, t = Math.max(now, cur ? cur.t + 1 : 0);   // t only grows, so every device sees the change
  if (req.method === "DELETE") {
    if (cur && !cur.del) { await store(env, prefix + id, "", {metadata: {del: 1, t}, expirationTtl: TOMB_DAYS * 86400}); ctx.waitUntil(clearSource(env, home, id).catch(() => {})); }
    return json({removed: true});
  }
  let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
  const live = cur && !cur.del ? cur : null;
  let meta;
  if (live && b.url === undefined) meta = {...live};   // a change to one that is followed: its star or its name
  else {
    const kind = b.kind === "substack" || b.kind === "feed" ? b.kind : null, u = publicUrl(b.url);
    if (!kind || !u) return json({error: "a kind and a web address are required"}, 400);
    const url = kind === "substack" ? u.origin : u.href;
    if (await idOf(url) !== id) return json({error: "that id is not this address's; ask /v1/articles/probe for it"}, 400);
    if (!live && (await keysOf(env, prefix)).filter(k => k.metadata && !k.metadata.del).length >= MAX_SOURCES) return json({error: "too many sources"}, 409);
    meta = {kind, url, title: live ? live.title : "", fav: live ? live.fav || 0 : 0, ...(live && live.url === url && known(live.logo) ? {logo: live.logo, ...(live.lc ? {lc: live.lc} : {})} : {}), ...(live && live.lv ? {lv: live.lv} : {})};
    if (!known(meta.logo)) try { const l = await findLogo({kind, url}); if (l.length <= 300 && metaFits({...meta, title: "x".repeat(120), logo: l, lc: now, t})) { meta.logo = l; meta.lc = now; } } catch (e) {}   // its logo, looked for as it is followed; a look that fails is made again by the list
  }
  if (b.title !== undefined || !meta.title) meta.title = line(b.title, 120) || meta.title || new URL(meta.url).hostname;
  if (b.fav !== undefined) meta.fav = b.fav ? 1 : 0;
  if (live && live.title === meta.title && (live.fav || 0) === meta.fav && live.url === meta.url) return json({stored: true, ...shown({id, ...live})});
  meta.t = t;
  await store(env, prefix + id, "", {metadata: meta});
  return json({stored: true, ...shown({id, ...meta}, req.headers.get("x-logos") === "1")});
}

// ---- posts
const PREVIEW = "Only the preview of this post is public. The rest is for the publication's subscribers.";
const made = (src, o) => convert(o.html, {title: o.title, subtitle: o.subtitle, author: [line(o.by, 80), src.title].filter(Boolean).join(" · "), note: o.gate ? PREVIEW : "", base: o.base, stop: o.stop, drop: o.drop, clean: BC.clean, hyphenate: o.lang && !o.lang.startsWith("en") ? null : hyphenate});
const short = (v, title) => line(v, 400).length <= 200 ? subOf(v, title) : "";   // a feed's summary is a subtitle only when it is short: a long one is the article over again
const countPics = html => Math.min(MAX_PICS, (String(html || "").match(/<img\b/gi) || []).length);
const names = p => (p.publishedBylines || []).map(b => b && b.name).filter(Boolean).join(", ");
async function substackPosts(src, id, ctx) {
  return cached(ctx, "art/posts3/" + id, 600, async () => {
    // the list itself has no post's words, so how many pictures each has is counted in the publication's feed, which
    // carries its newest twenty whole; for the rest, and for what the feed leaves out, pics is -1: not known
    const [j, feed] = await Promise.all([getJson(src.url + "/api/v1/archive?sort=new&limit=" + POSTS), getText(src.url + "/feed", "application/rss+xml, application/xml, text/xml").then(r => parseFeed(r.text)).catch(() => null)]);
    const list = Array.isArray(j) ? j : j.posts || [], seen = new Map((feed ? feed.items : []).map(it => [it.link.replace(/[?#].*$/, ""), countPics(it.html)]));
    return json({items: list.filter(p => p && p.id && p.title).slice(0, POSTS).map(p => ({p: String(p.id), title: line(p.title, 160), by: line(names(p), 80), date: Math.floor(Date.parse(p.post_date) / 1000) || 0,
      words: p.wordcount | 0, pics: p.audience === "everyone" && seen.has(p.canonical_url) ? seen.get(p.canonical_url) : -1, gate: p.audience === "everyone" ? 0 : 1, ...(subOf(p.subtitle, p.title) ? {sub: subOf(p.subtitle, p.title)} : {})}))});
  });
}
// A feed's items are converted as they are first seen, and the list is what has been seen: the newest 100.
// A few a request, the newest first, so that no request does a whole feed's work and each one's writes are saved with
// the list that names them; a new feed fills in over its first few listings.
// What an email-to-feed service (Kill the Newsletter) adds: its own closing line, and for a writer only the address the
// email came from. An address is never shown as a writer: the email's own byline is, or else the source is named.
const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const mailBody = html => String(html || "").replace(/(?:<hr\b[^>]*>\s*)?<p>\s*<small>\s*<a\b[^>]*kill-the-newsletter\.com[^>]*>[^<]{0,80}<\/a>\s*<\/small>\s*<\/p>\s*(?:<\/body>\s*)?(?:<\/html>\s*)?$/i, "");
const GMAIL = /<div\b[^>]*\bclass\s*=\s*"[^"]*\bgmail_attr\b[^"]*"[^>]*>[\s\S]*?<\/div>/gi;   // "Forwarded message", with who it was sent to
const plain = h => line(String(h || "").replace(/<[^>]+>/g, " "), 200);
// A Substack issue as its email: the "Post header" region holds the title, the subtitle and the writer (a link to their
// profile; in a cross-post the one who passed it on is named before the region, so only the region is read). What
// comes before the region's end is the email's furniture and the title over again, so the post is what follows it.
function mailPost(html) {
  const m = /<div\b[^>]*\baria-label\s*=\s*"Post header"[^>]*>/i.exec(html); if (!m) return null;
  const re = /<(\/?)div\b[^>]*>/gi; re.lastIndex = m.index; let n = 0, end = -1, t;
  while ((t = re.exec(html))) { n += t[1] ? -1 : 1; if (!n) { end = re.lastIndex; break; } }
  if (end < 0) return null;
  const head = html.slice(m.index, end), who = /<a\b[^>]*\bhref\s*=\s*"https:\/\/substack\.com\/@[^"]*"[^>]*>([\s\S]*?)<\/a>/i.exec(head) || /<a\b[^>]*text-transform:\s*uppercase[^>]*>([\s\S]*?)<\/a>/i.exec(head);
  return {title: plain(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(head)?.[1]), sub: plain(/<h3\b[^>]*>([\s\S]*?)<\/h3>/i.exec(head)?.[1]), by: who ? plain(who[1]) : "", body: html.slice(end)};
}
// the buttons a Substack email puts round the post: "Read in app" above it, and below it a row that opens with Like,
// after which nothing is the post's (the row's own "Share" and "Upgrade to paid" come just before, and go with it)
const mailStop = t => /^(?:Like|Comment|Restack)(?:\s+(?:Like|Comment|Restack|Share))*$/.test(t), mailDrop = t => /^(?:read in app|share|upgrade to paid|subscribe)$/i.test(t);
const feedItem = (src, f, it) => {
  const addr = ADDRESS.test(String(it.by || "").trim().replace(/^.*<([^<>]+)>$/, "$1")), whole = mailBody(it.html), mail = mailPost(whole), fwd = GMAIL.test(whole); GMAIL.lastIndex = 0;
  const by = line(mail && mail.by ? mail.by : addr ? "" : it.by, 80), title = (mail && mail.title) || unescape(it.title).replace(fwd ? /^\s*(?:fwd?|fw)\s*:\s*/i : /^$/, "") || "Untitled";
  const r = made(src, {html: mail ? mail.body : whole.replace(GMAIL, ""), title, subtitle: mail ? mail.sub : it.sub || "", gate: it.gate, stop: mail ? mailStop : null, drop: mail ? mailDrop : it.drop || null, by: by === src.title ? "" : by, base: publicUrl(it.link) ? it.link : src.url, lang: f.lang});
  const sub = short(it.sum, title) || (mail ? subOf(mail.sub, title) : "");
  return {r, facts: {title: line(title, 160) || "Untitled", by: by || (addr ? src.title : ""), date: it.date || Math.floor(Date.now() / 1000), words: r.words, pics: r.pics.length, gate: it.gate ? 1 : 0, ...(sub ? {sub} : {})}};
};
async function feedPosts(env, home, src, id, ctx) {
  const key = home + ":artl:" + id, old = JSON.parse((await env.PERCH.get(key)) || "[]"), have = new Map(old.map(o => [o.p, o]));
  // a beehiiv front page's list of posts is kept at the edge for ten minutes, so the site is asked no more often than that
  const bk = new Request("https://perch.cache/art/bh1/" + id), hit = await caches.default.match(bk).catch(() => null);
  let f = hit ? await hit.json() : null;
  if (!f) try {
    const r = await getText(src.url, "application/atom+xml, application/rss+xml, application/xml, text/xml, text/html;q=0.8"); f = parseFeed(r.text);
    let b = f ? null : beehiivAt(r.text, r.url);
    if (b && !b.links.length) { const a = await getText(b.origin + "/archive", "text/html").catch(e => { if (e.status === 429) throw e; return null; }); b = (a && beehiivAt(a.text, a.url)) || b; }   // a front page that lists none: its archive does
    if (b) { f = {lang: b.lang, items: b.links.map(l => ({guid: l, link: l, stub: 1}))}; ctx.waitUntil(caches.default.put(bk, new Response(JSON.stringify(f), {headers: {"content-type": "application/json", "cache-control": "public, max-age=600"}})).catch(() => {})); }
  } catch (e) { if (!old.length) throw e; }
  const fresh = [], lost = []; let work = 0, redone = false;
  for (const it of f ? f.items : []) {
    if (!it.guid || work >= FEED_STEP) continue;
    const p = "f" + await hex(id + "\n" + it.guid, 11), was = have.get(p);
    if (it.stub) {   // a beehiiv post: only its address is known until its page is read, which is done once
      if (was !== undefined) continue;
      work++; have.set(p, null);
      let full = null, never = false;
      try { full = await beehiivRead(it.link); never = full === null; } catch (e) { if (e.status === 429) break; never = e.status === 404; }   // a busy site is left alone until the next listing
      if (never) { lost.push({p, x: 1, t: Math.floor(Date.now() / 1000)}); continue; }   // a page that is not a post is not asked for again
      if (!full) continue;
      Object.assign(it, full, {guid: it.guid, link: it.link});
      const {r, facts} = feedItem(src, f, it);
      await store(env, home + ":artb:" + id + ":" + p, JSON.stringify({v: VERSION, text: r.text, pics: r.pics}));
      fresh.push({p, ...facts, c: FEEDV});
      continue;
    }
    if (was) {
      // one made by an older conversion is made again while the feed still carries it; v counts the times its bytes
      // changed, so a device that has it knows to fetch it again (c, kept here only, is the conversion that last saw it)
      if (was.x || (was.c || 1) >= FEEDV) continue;
      work++; redone = true;
      const {r, facts} = feedItem(src, f, it), cur = await env.PERCH.get(home + ":artb:" + id + ":" + p), b = cur && JSON.parse(cur);
      if (!b || b.text !== r.text) {
        await store(env, home + ":artb:" + id + ":" + p, JSON.stringify({v: VERSION, text: r.text, pics: r.pics}));
        await env.PERCH.delete(home + ":artk:" + id + ":" + p);
        Object.assign(was, facts, {date: was.date, v: (was.v || 1) + 1});
      }
      was.c = FEEDV; continue;
    }
    work++; have.set(p, null);
    const {r, facts} = feedItem(src, f, it);
    await store(env, home + ":artb:" + id + ":" + p, JSON.stringify({v: VERSION, text: r.text, pics: r.pics}));
    fresh.push({p, ...facts, c: FEEDV});
  }
  let all = old.filter(o => !o.x);
  if (fresh.length || redone || lost.length) {
    all = fresh.concat(all).sort((a, b) => b.date - a.date);
    const gone = all.slice(FEED_KEEP); all = all.slice(0, FEED_KEEP);
    await store(env, key, JSON.stringify(all.concat(old.filter(o => o.x).concat(lost).sort((a, b) => b.t - a.t).slice(0, FEED_GONE))));
    if (gone.length) ctx.waitUntil(Promise.all(gone.flatMap(g => [env.PERCH.delete(home + ":artb:" + id + ":" + g.p), env.PERCH.delete(home + ":artk:" + id + ":" + g.p)])).catch(() => {}));
  }
  return json({items: all.slice(0, POSTS).map(({c, ...o}) => o)});
}
// DELETE .../post/<p>: one post taken out of a feed's list. The feed still carries it, so the list keeps its name
// with x: 1 in place of its facts, which is what stops the next listing from converting it again; the newest 200 such
// are kept. Unfollowing forgets them with the rest of the list.
async function removePost(env, home, src, id, p, ctx) {
  if (src.kind !== "feed" || p[0] !== "f") return json({error: "only a feed's posts can be removed"}, 400);
  const key = home + ":artl:" + id, old = JSON.parse((await env.PERCH.get(key)) || "[]"), at = old.find(o => o.p === p);
  if (!at) return json({error: "no such post"}, 404);
  if (!at.x) {
    const now = Math.floor(Date.now() / 1000), gone = old.filter(o => o.x).concat({p, x: 1, t: now}).sort((a, b) => b.t - a.t).slice(0, FEED_GONE);
    await store(env, key, JSON.stringify(old.filter(o => !o.x && o.p !== p).concat(gone)));
    ctx.waitUntil(Promise.all([env.PERCH.delete(home + ":artb:" + id + ":" + p), env.PERCH.delete(home + ":artk:" + id + ":" + p)]).catch(() => {}));
  }
  return json({removed: true});
}
// a post's stored text and picture places; a Substack post is fetched and converted the first time
// one Substack post of this source, as Substack gives it
async function substackPost(src, p, whole) {
  if (src.kind !== "substack" || !/^\d+$/.test(p)) throw fail(404, "no such post");
  let j; try { j = await getJson(src.url + "/api/v1/posts/by-id/" + p); } catch (e) { if (e.status === 502 && / 400$/.test(e.message)) throw fail(404, "no such post"); throw e; }
  const post = j.post || j; if (whole) whole.publication = j.publication || {};   // Substack answers for any publication's post by its number: only this source's own is given
  const pub = j.publication || {}, host = new URL(src.url).hostname, hosts = [pub.custom_domain, pub.subdomain && pub.subdomain + ".substack.com", (() => { try { return new URL(post.canonical_url).hostname; } catch (e) { return ""; } })()].filter(Boolean).map(h => String(h).toLowerCase());
  if (!post || !post.title || String(post.id) !== p || !hosts.includes(host)) throw fail(404, "no such post");
  return post;
}
const faceOf = post => { const u = String((post.publishedBylines || [])[0]?.photo_url || ""); return /^https:\/\//.test(u) && u.length < 600 ? u : ""; };   // the first writer's own picture
const substackMade = (src, post) => { const r = made(src, {html: post.body_html || "", title: post.title, subtitle: post.subtitle, by: names(post), gate: post.audience !== "everyone", base: src.url, lang: post.language}); return {r, b: {v: VERSION, text: r.text, pics: r.pics, av: faceOf(post)}}; };
// key: where the post's text is kept, <home>:artb:<source>:<p> for a followed source's, <home>:readb:<p> for a saved one
async function bundle(env, key, src, p) {
  const cur = await env.PERCH.get(key);
  if (cur) return JSON.parse(cur);
  const {b} = substackMade(src, await substackPost(src, p));
  await store(env, key, JSON.stringify(b));
  return b;
}
// GET .../post/<p>/avatar: the writer's picture for a post's first page, as a "PG" picture (the manga pages' format):
// "PG", 8 bits a pixel, flags 0, width and height 48 (16 bits each, little-endian), then 2,304 grey bytes, rows top to
// bottom, 0 black. Cropped square about its middle. It is made once a writer and kept at the edge, so it costs no
// storage write; 404 when the post has no writer's picture (a feed's item, or a writer without one).
const FACE = 48;
async function avatar(env, key, src, p, ctx) {
  let u = "";
  if (src.kind === "substack") { const cur = await env.PERCH.get(key), b = cur && JSON.parse(cur); u = b && b.av !== undefined ? b.av : faceOf(await substackPost(src, p)); }   // a post converted before pictures of writers were kept is asked about again
  return face(env, u, ctx, "this post has no writer's picture");
}
// A site's .ico, which no image service here reads: its largest picture, as PNG bytes when it holds one, else as
// FACE x FACE greys worked out from its bitmap (nearest pixel; what is transparent is paper). null when it is neither.
function icoPicture(bytes) {
  const b = new Uint8Array(bytes), v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 22 || v.getUint16(0, true) !== 0 || v.getUint16(2, true) !== 1) return null;
  let best = null;
  for (let i = 0, n = Math.min(v.getUint16(4, true), 32); i < n && 22 + i * 16 <= b.length; i++) { const o = 6 + i * 16, w = b[o] || 256, size = v.getUint32(o + 8, true), at = v.getUint32(o + 12, true); if (at + size <= b.length && size > 40 && (!best || w > best.w)) best = {w, size, at}; }
  if (!best) return null;
  const d = b.subarray(best.at, best.at + best.size);
  if (d[0] === 0x89 && d[1] === 0x50) return {png: d};
  const h = new DataView(d.buffer, d.byteOffset, d.byteLength), hs = h.getUint32(0, true), w = h.getInt32(4, true), ht = Math.abs(h.getInt32(8, true)) >> 1, bpp = h.getUint16(14, true);
  if (hs < 40 || h.getUint32(16, true) !== 0 || w < 1 || w > 256 || ht < 1 || ht > 256 || ![1, 4, 8, 24, 32].includes(bpp)) return null;
  const pal = bpp <= 8 ? hs : 0, ncol = bpp <= 8 ? (h.getUint32(32, true) || 1 << bpp) : 0, px = hs + ncol * 4, stride = ((w * bpp + 31) >> 5) << 2, mask = px + stride * ht, mstride = ((w + 31) >> 5) << 2;
  if (mask > d.length) return null;
  let alpha = false; if (bpp === 32) for (let i = px + 3; i < mask; i += 4) if (d[i]) { alpha = true; break; }
  const grey = new Uint8Array(FACE * FACE);
  for (let y = 0; y < FACE; y++) for (let x = 0; x < FACE; x++) {
    const sx = Math.min(w - 1, (x * w / FACE) | 0), sy = ht - 1 - Math.min(ht - 1, (y * ht / FACE) | 0), row = px + sy * stride; let r, g, bl, a = 255;
    if (bpp >= 24) { const o = row + sx * (bpp >> 3); bl = d[o]; g = d[o + 1]; r = d[o + 2]; if (alpha) a = d[o + 3]; }
    else { const idx = bpp === 8 ? d[row + sx] : bpp === 4 ? (d[row + (sx >> 1)] >> (sx & 1 ? 0 : 4)) & 15 : (d[row + (sx >> 3)] >> (7 - (sx & 7))) & 1, o = pal + idx * 4; bl = d[o]; g = d[o + 1]; r = d[o + 2]; }
    if (!alpha && mask + ht * mstride <= d.length && (d[mask + sy * mstride + (sx >> 3)] >> (7 - (sx & 7))) & 1) a = 0;
    const l = 0.299 * r + 0.587 * g + 0.114 * bl; grey[y * FACE + x] = Math.round(255 - (255 - l) * a / 255);
  }
  return {grey};
}
// a small picture (a writer's, or a source's logo) as a "PG" picture; 404 with these words when there is none
async function face(env, u, ctx, none) {
  none = none || "no picture";
  if (!u || !publicUrl(u)) return json({error: none}, 404);
  const k = new Request("https://perch.cache/art/face2/" + await hex(u, 40)), hit = await caches.default.match(k).catch(() => null);
  if (hit) return hit;
  const from = /^https:\/\/substackcdn\.com\//.test(u) ? u : "https://substackcdn.com/image/fetch/w_96,h_96,c_fill,f_jpg,q_auto:good/" + encodeURIComponent(u);   // Substack's image service crops it square first
  let got; try { got = await get(from, "image/jpeg, image/png, image/webp, */*;q=0.5", MAX_PICTURE); } catch (e) { if (e.status === 429) throw e; try { got = from === u ? null : await get(u, "image/png, image/jpeg, image/webp, */*;q=0.5", MAX_PICTURE); } catch (e2) { got = null; } if (!got) return json({error: none}, 404); }   // what the image service will not fetch is asked for where it is
  const ico = icoPicture(got.bytes), from2 = ico && ico.png ? ico.png : got.bytes; let raw;
  if (ico && ico.grey) { raw = new Uint8Array(FACE * FACE * 3); for (let i = 0; i < FACE * FACE; i++) raw[i * 3] = ico.grey[i]; }
  else try { raw = new Uint8Array(await (await env.IMAGES.input(new Blob([from2]).stream()).transform({width: FACE, height: FACE, fit: "cover", saturation: 0, background: "#ffffff"}).output({format: "rgb"})).response().arrayBuffer()); } catch (e) { return json({error: none}, 404); }
  if (raw.length !== FACE * FACE * 3) return json({error: none}, 404);   // a picture too small to fill the square
  const out = new Uint8Array(8 + FACE * FACE); out.set([0x50, 0x47, 8, 0, FACE, 0, FACE, 0]);
  for (let i = 0, q = 0; i < FACE * FACE; i++, q += 3) out[8 + i] = raw[q];
  const res = new Response(out, {headers: {"content-type": "application/octet-stream", "content-length": String(out.byteLength), "cache-control": "public, max-age=2592000, immutable", ...CORS}});
  ctx.waitUntil(caches.default.put(k, res.clone()).catch(() => {}));
  return res;
}

// ---- pictures: the "PI" pack a book's pictures come in (the layout is in the README). Each picture is scaled to
// fit the portrait page and dithered to four greys. That is the costly part, so every picture is made by its own
// request to this Worker (the SELF binding) and kept at the edge; the pack is put together from them and stored.
function packbits(row, out) {
  const n = row.length; let i = 0;
  while (i < n) {
    let j = i + 1; while (j < n && row[j] === row[i] && j - i < 128) j++;
    if (j - i >= 3) { out.push(257 - (j - i), row[i]); i = j; continue; }
    let k = i; while (k < n && k - i < 128 && !(k + 2 < n && row[k] === row[k + 1] && row[k] === row[k + 2])) k++;
    out.push(k - i - 1); for (let q = i; q < k; q++) out.push(row[q]); i = k;
  }
}
// one picture: width, height (16 bits, little-endian), then its packed rows; null when it is too small to be one
async function onePicture(env, src) {
  const got = await get(src, "image/jpeg, image/png, image/webp, image/gif;q=0.8, */*;q=0.5", MAX_PICTURE);
  let info; try { info = await env.IMAGES.info(new Blob([got.bytes]).stream()); } catch (e) { throw fail(415, "not a picture"); }
  if (!info.width || !info.height) throw fail(415, "not a picture");
  if (info.width < PIC_MIN || info.height < PIC_MIN) return null;
  const k = Math.min(1, PIC_W / info.width, PIC_H / info.height), ew = Math.max(1, Math.round(info.width * k)), eh = Math.max(1, Math.round(info.height * k));
  const raw = new Uint8Array(await (await env.IMAGES.input(new Blob([got.bytes]).stream()).transform({width: PIC_W, height: PIC_H, fit: "scale-down", saturation: 0, background: "#ffffff"}).output({format: "rgb"})).response().arrayBuffer());
  let w = 0, h = 0;   // the binding does not say what size it made: it is the one near ours that the bytes fit
  for (const dw of [0, -1, 1, -2, 2]) { for (const dh of [0, -1, 1, -2, 2]) if ((ew + dw) * (eh + dh) * 3 === raw.length) { w = ew + dw; h = eh + dh; break; } if (w) break; }
  if (!w) throw fail(502, "unexpected picture size");
  const lum = new Float32Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 3) { const v = (raw[p] - 16) * 255 / 216; lum[i] = v < 0 ? 0 : v > 255 ? 255 : v; }   // near-white to paper, near-black to ink
  const stride = (w + 3) >> 2, row = new Uint8Array(stride), data = [w & 255, w >> 8, h & 255, h >> 8];
  for (let y = 0; y < h; y++) {   // Floyd-Steinberg to four greys
    row.fill(0xFF);
    for (let x = 0; x < w; x++) {
      const i = y * w + x, old = lum[i], q = old < 42.5 ? 0 : old < 127.5 ? 1 : old < 212.5 ? 2 : 3, e = old - q * 85;
      if (x + 1 < w) lum[i + 1] += e * 7 / 16;
      if (y + 1 < h) { if (x > 0) lum[i + w - 1] += e * 3 / 16; lum[i + w] += e * 5 / 16; if (x + 1 < w) lum[i + w + 1] += e / 16; }
      const sh = (3 - (x & 3)) * 2; row[x >> 2] = (row[x >> 2] & ~(3 << sh)) | (q << sh);
    }
    packbits(row, data);
  }
  return new Uint8Array(data);
}
// GET /v1/articles/pic?u=: one picture's rows, for the pack. 204 for one too small to keep.
async function pictureRoute(env, url, ctx) {
  const u = publicUrl(url.searchParams.get("u")); if (!u) return json({error: "bad address"}, 400);
  const k = new Request("https://perch.cache/art/pic1/" + await hex(u.href, 40)), hit = await caches.default.match(k).catch(() => null);
  if (hit) return hit;
  const px = await onePicture(env, u.href);
  const res = px ? new Response(px, {headers: {"content-type": "application/octet-stream", "content-length": String(px.byteLength), "cache-control": "public, max-age=2592000, immutable"}}) : new Response(null, {status: 204, headers: {"cache-control": "public, max-age=2592000"}});
  ctx.waitUntil(caches.default.put(k, res.clone()).catch(() => {}));
  return res;
}
async function pack(auth, env, bkey, key, src, p, ctx) {   // bkey: the post's text; key: where its pack is kept
  const cur = await env.PERCH.get(key, "arrayBuffer");
  if (cur) return bytesOut(cur);
  const b = await bundle(env, bkey, src, p);
  if (!b.pics.length) return json({error: "this post has no pictures"}, 404);
  const urls = [...new Set(b.pics.map(x => x.url))], rows = new Map(); let whole = true;
  const one = async u => {
    try {
      if (env.SELF) {
        const r = await env.SELF.fetch("https://perch.self/v1/articles/pic?u=" + encodeURIComponent(u), {headers: {authorization: auth}});
        if (r.status === 200) rows.set(u, new Uint8Array(await r.arrayBuffer())); else if (r.status !== 204 && r.status !== 415 && r.status !== 404) whole = false;
      } else { const px = await onePicture(env, u); if (px) rows.set(u, px); }
    } catch (e) { if (e.status !== 415 && e.status !== 404) whole = false; }   // a picture that could not be fetched now may be there next time
  };
  for (let i = 0; i < urls.length; i += 6) await Promise.all(urls.slice(i, i + 6).map(one));
  const entries = b.pics.filter(x => rows.has(x.url)), offs = new Map(); let size = 0;
  for (const u of new Set(entries.map(e => e.url))) { offs.set(u, size); size += rows.get(u).length - 4; }
  if (!entries.length) return json({error: whole ? "this post has no pictures" : "its pictures could not be fetched; try again"}, whole ? 404 : 503);
  const base = 8 + 16 * entries.length, out = new Uint8Array(base + size), v = new DataView(out.buffer);
  out[0] = 0x50; out[1] = 0x49; out[2] = 1; out[3] = 2; v.setUint16(4, entries.length, true);
  entries.forEach((e, i) => { const r = rows.get(e.url), o = 8 + 16 * i; v.setUint32(o, e.at, true); v.setUint16(o + 4, r[0] | r[1] << 8, true); v.setUint16(o + 6, r[2] | r[3] << 8, true); v.setUint32(o + 8, base + offs.get(e.url), true); v.setUint32(o + 12, r.length - 4, true); });
  for (const [u, o] of offs) out.set(rows.get(u).subarray(4), base + o);
  if (whole) await store(env, key, out);   // a pack missing a picture that may yet come is made again next time
  return bytesOut(out);
}

// ---- the reading list: single posts a home saved by their links, apart from what it follows. A saved post is named
// by its p, the same name it has in a followed source, so a device keeps it as the same art-<p>.txt either way.
// One key each, <home>:read:<p>, the facts in its metadata; its text <home>:readb:<p> and pack <home>:readk:<p>.
const MAX_READING = 200;
const pubOrigin = pub => { const u = pub && (pub.custom_domain || pub.subdomain) && publicUrl("https://" + (pub.custom_domain || pub.subdomain + ".substack.com")); return u ? u.origin : ""; };
// a beehiiv post's link: the post converted, under the name it has in its publication when that is followed by its front page; null when the page is not one
async function beehiivSaved(u) {
  let it; try { it = await beehiivRead(u.origin + u.pathname); } catch (e) { if (e.status === 429) throw e; return null; }
  if (!it) return null;
  const src = {kind: "feed", url: it.pub.origin + "/", title: line(it.pub.title, 120) || new URL(it.pub.origin).hostname}, p = "f" + await hex(await idOf(src.url) + "\n" + it.guid, 11), {r, facts} = feedItem(src, {lang: it.lang}, it);
  return {p, kept: {b: {v: VERSION, text: r.text, pics: r.pics}, facts}, src, url: it.link, logo: it.pub.logo};
}
// One post of any feed, found by its link in its site's feed (which carries only the newest). A Medium post is matched by
// the id its addresses end in, since its writer's subdomain, its publication's domain and the feed's link all differ.
// {at} for a post (p as the followed copy's, so both are one post), {front: true} when the page is the feed's own front
// page, else {}.
const MEDIUM_ID = x => /(?:-|\/p\/)([0-9a-f]{10,12})\/?$/.exec(x.replace(/[?#].*$/, ""))?.[1] || "";
const sameAddress = (a, b) => { const n = x => { try { const v = new URL(x); for (const k of [...v.searchParams.keys()]) if (/^(?:utm_\w+|source|ref|sk)$/i.test(k)) v.searchParams.delete(k); v.searchParams.sort(); return v.hostname.replace(/^www\./, "").toLowerCase() + v.pathname.replace(/\/+$/, "") + v.search; } catch (e) { return ""; } }; const x = n(a); return !!x && x === n(b); };   // the same page: www, a closing slash and tracking parameters aside
async function feedPostAt(u, source) {
  let f; try { f = parseFeed((await getText(source.url, FEEDS)).text); } catch (e) { if (e.status === 429) throw e; return {}; }
  if (!f) return {};
  const mid = f.medium && MEDIUM_ID(u.pathname), it = f.items.find(i => i.guid && (sameAddress(i.link, u.href) || sameAddress(i.guid, u.href) || mid && (MEDIUM_ID(i.guid) === mid || MEDIUM_ID(i.link) === mid)));
  if (!it) return {front: sameAddress(f.link, u.href)};
  const src = {kind: "feed", url: source.url, title: source.title}, p = "f" + await hex(source.id + "\n" + it.guid, 11), {r, facts} = feedItem(src, f, it);
  const link = publicUrl(f.medium ? it.link.replace(/\?source=rss[^#]*$/, "") : it.link);
  return {at: {p, kept: {b: {v: VERSION, text: r.text, pics: r.pics}, facts}, src, url: link ? link.href : u.href, logo: /^https:\/\//.test(source.logo || "") ? source.logo : ""}};
}
// The one post a link names, or null when the link is not a post's: {p, src (its publication, standing in for a source), post, logo}
async function postAt(u) {
  const main = /^(?:www\.)?substack\.com$/.test(u.hostname), one = main && /^\/(?:@[A-Za-z0-9_-]{1,60}|home\/post|inbox\/post)\/p-(\d{1,12})(?:\/|$)/.exec(u.pathname);
  let n = one ? one[1] : "", origin = "";
  if (one) {
    let j; try { j = await getJson("https://substack.com/api/v1/posts/by-id/" + n); } catch (e) { throw fail(404, "that post was not found on Substack"); }
    origin = pubOrigin(j.publication); if (!origin) throw fail(404, "that post's publication could not be found");
  } else {
    const share = u.hostname === "open.substack.com" && /^\/pub\/([a-z0-9-]{1,60})\/p\/([A-Za-z0-9_-]{1,200})(?:\/|$)/.exec(u.pathname), own = !main && u.hostname !== "open.substack.com" && /^\/p\/([A-Za-z0-9_-]{1,200})(?:\/|$)/.exec(u.pathname);
    if (!share && !own) return null;
    if (own && /\.beehiiv\.com$/.test(u.hostname)) return beehiivSaved(u);
    origin = share ? "https://" + share[1].toLowerCase() + ".substack.com" : u.origin;
    let j; try { j = await getJson(origin + "/api/v1/posts/" + (share ? share[2] : own[1])); } catch (e) { if (e.status === 429) throw e; if (share || /\.substack\.com$/.test(u.hostname)) throw fail(404, "that post was not found on Substack"); return beehiivSaved(u); }   // a /p/ page somewhere else may not be Substack's: what follows the link decides
    if (!j || !j.id || !j.title) return beehiivSaved(u);
    n = String(j.id);
  }
  const whole = {}, post = await substackPost({kind: "substack", url: origin}, n, whole).catch(async e => {   // the publication may answer at another address than the link's
    const o = e.status === 404 && !one ? pubOrigin((await getJson("https://substack.com/api/v1/posts/by-id/" + n).catch(() => ({}))).publication) : ""; if (!o || o === origin) throw e;
    origin = o; return substackPost({kind: "substack", url: origin}, n, whole);
  });
  const pub = whole.publication || {}, home = pubOrigin(pub) || origin;
  return {p: n, post, src: {kind: "substack", url: home, title: line(pub.name, 120) || new URL(home).hostname}, logo: /^https:\/\//.test(pub.logo_url || "") ? String(pub.logo_url).slice(0, 600) : faceOf(post)};
}
const listLogo = u => /\.ico(?:$|\?)/i.test(u) ? u : small(u);   // an address a browser can show at list size (the image service does not read an .ico)
const readShown = (it, logos) => it.del ? {id: it.id, del: 1, t: it.t} : {id: it.id, url: it.url, title: it.title, by: it.by, pub: it.pub, date: it.date, added: it.added, words: it.words, pics: it.pics, gate: it.gate ? 1 : 0, ...(it.sub ? {sub: it.sub} : {}), ...(it.v ? {v: it.v} : {}), t: it.t, ...(logos && it.logo ? {logo: listLogo(it.logo)} : {})};   // flat, and in this order; logo only for ?logos=1, a browser's
const readSrc = m => ({kind: "substack", url: m.purl, title: m.pub});   // a feed's kept post has its text stored and is never fetched again, so only a Substack post needs its source
// at.post: a Substack post, converted here. at.kept: a followed feed's post, {b: its stored text, facts: its list entry}, copied as it is.
async function savePost(env, home, at) {   // the text first, then the entry that names it
  const prefix = home + ":read:", now = Math.floor(Date.now() / 1000), cur = (await env.PERCH.getWithMetadata(prefix + at.p)).metadata;
  if (cur && !cur.del) return {id: at.p, ...cur};
  if ((await keysOf(env, prefix)).filter(k => k.metadata && !k.metadata.del).length >= MAX_READING) throw fail(409, "the reading list is full");
  const post = at.post, k = at.kept, {r, b} = post ? substackMade(at.src, post) : {r: {words: k.facts.words | 0, pics: k.b.pics || []}, b: k.b}, sub = post ? subOf(post.subtitle, post.title) : k.facts.sub || "";
  await store(env, home + ":readb:" + at.p, JSON.stringify({...b, lg: at.logo || ""}));
  const meta = {url: post && publicUrl(post.canonical_url) && String(post.canonical_url).length <= 300 ? String(post.canonical_url) : !post && at.url && at.url.length <= 300 ? at.url : at.src.url, title: line(post ? post.title : k.facts.title, 160), by: line(post ? names(post) : k.facts.by, 80), pub: at.src.title, purl: at.src.url, date: post ? Math.floor(Date.parse(post.post_date) / 1000) || 0 : k.facts.date | 0, added: now,
    words: r.words, pics: r.pics.length, gate: (post ? post.audience !== "everyone" : k.facts.gate) ? 1 : 0, ...(sub ? {sub} : {}), c: VERSION, t: Math.max(now, cur ? cur.t + 1 : 0)};
  if (at.logo && at.logo.length <= 300 && metaFits({...meta, logo: at.logo})) meta.logo = at.logo;   // its publication's picture, for a browser's list; the device's comes from the stored text's "lg"
  if (!metaFits(meta)) delete meta.logo;
  if (!metaFits(meta)) delete meta.sub;
  while (!metaFits(meta) && meta.title.length > 20) meta.title = meta.title.slice(0, -10).trim();
  await store(env, prefix + at.p, "", {metadata: meta});
  return {id: at.p, ...meta};
}
// a post off the reading list: a tombstone devices see in GET /v1/reading and drop their copy for, then its text and pack
async function unsave(env, home, id, cur) {   // the tombstone's time
  const t = Math.max(Math.floor(Date.now() / 1000), cur.t + 1);
  await store(env, home + ":read:" + id, "", {metadata: {del: 1, t}, expirationTtl: TOMB_DAYS * 86400});
  await Promise.all([env.PERCH.delete(home + ":readb:" + id), env.PERCH.delete(home + ":readk:" + id)]).catch(() => {});
  return t;
}
// A saved post read to its end on a device (its position at 99% or more, as the portal counts it finished) more than
// READ_KEEP days ago leaves the reading list. Only a finish after it was saved counts, so a post read once, removed and
// saved again stays. Done by GET /v1/reading, which a device's or the portal's refetch asks: no scheduled run, one more
// KV list (the positions) per refetch, and a write per post removed. The ids removed, with their tombstones' times.
const READ_KEEP = 3;
async function dropRead(env, home, keys) {
  const prefix = home + ":read:", live = keys.filter(k => k.metadata && !k.metadata.del); if (!live.length) return new Map();
  const pos = new Map((await keysOf(env, home + ":pos:art-")).filter(k => k.metadata).map(k => [k.name.slice(home.length + 9).replace(/\.txt$/, ""), k.metadata]));
  const before = Math.floor(Date.now() / 1000) - READ_KEEP * 86400, gone = new Map();
  for (const k of live) {
    const id = k.name.slice(prefix.length), m = k.metadata, at = pos.get(id);
    if (!at || !(at.pct >= 99) || !(at.t <= before) || !(at.t >= (m.added | 0))) continue;
    gone.set(id, await unsave(env, home, id, m));
  }
  return gone;
}
async function reading(req, env, home, url, ctx) {
  const p = url.pathname, prefix = home + ":read:";
  if (p === "/v1/reading") {
    if (req.method !== "GET") return json({error: "method"}, 405);
    const logos = url.searchParams.get("logos") === "1", keys = await keysOf(env, prefix);
    const gone = await dropRead(env, home, keys).catch(() => new Map());   // what was finished days ago goes, and this answer already says so
    return json({items: keys.filter(k => k.metadata).map(k => { const id = k.name.slice(prefix.length); return readShown(gone.has(id) ? {id, del: 1, t: gone.get(id)} : {id, ...k.metadata}, logos); }).sort((a, b) => a.id < b.id ? -1 : 1)});
  }
  const m = /^\/v1\/reading\/(\d{1,12}|f[0-9a-f]{11})(?:\/(text|pics|avatar|logo))?$/.exec(p);
  if (!m) return json({error: "not found"}, 404);
  const id = m[1], cur = (await env.PERCH.getWithMetadata(prefix + id)).metadata, live = cur && !cur.del ? cur : null;
  if (!m[2]) {
    if (req.method === "DELETE") {
      if (live) await unsave(env, home, id, cur);
      return json({removed: true});
    }
    if (req.method !== "PUT") return json({error: "method"}, 405);
    let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
    if (live) return json({stored: true, ...readShown({id, ...live})});
    if (b && b.src !== undefined) {   // a post of a source that is followed, named by the source: what a device does when its reader keeps one
      const sid = String(b.src), src = ID.test(sid) ? await sourceOf(env, home, sid) : null; if (!src) return json({error: "not a source you follow"}, 404);
      const logo = await logoOf(env, home, sid, src).catch(() => ""), stand = {kind: src.kind, url: src.url, title: src.title};
      if (src.kind === "substack") return json({stored: true, ...readShown(await savePost(env, home, {p: id, post: await substackPost(src, id), src: stand, logo}))});
      const facts = JSON.parse((await env.PERCH.get(home + ":artl:" + sid)) || "[]").find(o => o.p === id && !o.x), text = facts && await env.PERCH.get(home + ":artb:" + sid + ":" + id);
      if (!text) return json({error: "no such post"}, 404);
      const {lg, ...kb} = JSON.parse(text);
      return json({stored: true, ...readShown(await savePost(env, home, {p: id, kept: {b: kb, facts}, src: stand, logo}))});
    }
    const u = publicUrl(b && b.url); if (!u) return json({error: "a web address is required"}, 400);
    const at = await postAt(u) || await linkAt(u.href).then(l => l.is === "post" ? l.at : null, e => { if (e.status === 429) throw e; return null; }); if (!at) return json({error: "that address is not one post's"}, 422);
    if (at.p !== id) return json({error: "that id is not this post's; POST its address to /v1/articles/add"}, 400);
    return json({stored: true, ...readShown(await savePost(env, home, at))});
  }
  if (req.method !== "GET") return json({error: "method"}, 405);
  if (!live) return json({error: "not on the reading list"}, 404);
  const src = readSrc(live), bkey = home + ":readb:" + id;
  if (m[2] === "logo") { const cur = await env.PERCH.get(bkey), b = cur && JSON.parse(cur); return await face(env, (b && b.lg) || "", ctx, "this post's publication has no picture"); }
  if (m[2] === "avatar") return await avatar(env, bkey, src, id, ctx);
  if (m[2] === "pics") return await pack(req.headers.get("authorization") || "Bearer " + (url.searchParams.get("k") || ""), env, bkey, home + ":readk:" + id, src, id, ctx);
  return bytesOut(new TextEncoder().encode((await bundle(env, bkey, src, id)).text));
}
// What a link is, for "add this link": {is: "post", post: {...}} for one post, {is: "source", source: {...}} for
// something to follow (a publication, a writer's profile, a feed, a site's front page that names a feed).
// what a page that is neither a post in its feed nor the feed's front page is taken for: a post (refused) when its path
// is deeper than one part, is a number, ends in a Medium post's id, or names a page file; else a section to follow (/blog/, dev.to/name)
const postLike = (u, source) => { const parts = u.pathname.split("/").filter(Boolean), feedPath = new URL(source.url).pathname; return parts.length > 1 && !feedPath.startsWith(u.pathname.replace(/\/*$/, "/")) || !!MEDIUM_ID(u.pathname) || /^\/\d+\/?$/.test(u.pathname) || /\.(?:html?|php)$/i.test(u.pathname) || /[?&]p=\d/.test(u.search); };
async function linkAt(raw) {
  const name = /^@([A-Za-z0-9_-]{1,60})$/.test(String(raw || "").trim()), u = name ? null : publicUrl(raw);
  if (!name && !u) throw fail(400, "that is not a web address");
  const at = u && await postAt(u); if (at) return {is: "post", at};
  // a page inside a site that names no feed itself is looked for in its front page's
  const source = await probe(raw).catch(e => { if (e.status !== 404 || !u || u.pathname === "/" || /^the feed/.test(e.message)) throw e; return probe(u.origin + "/").catch(() => { throw e; }); });
  // a page inside a site is an article, not the site: following the whole site for it would not be what was asked
  const inside = u && u.pathname.replace(/\/+$/, "") && !/^(?:www\.|open\.)?substack\.com$/.test(u.hostname);
  if (inside && source.kind === "substack" && !/^\/feed\/?$/.test(u.pathname)) throw fail(/^\/p\//.test(u.pathname) ? 404 : 422, /^\/p\//.test(u.pathname) ? "that post could not be read just now; try again" : "that page is not a post; its publication can be followed from its front page");
  if (inside && source.kind === "feed" && !sameAddress(source.url, u.href)) {   // a post of a site with a feed, or the site's front page under a path (/blog/)
    const {at, front} = await feedPostAt(u, source); if (at) return {is: "post", at};
    if (!front && postLike(u, source)) throw fail(422, "that post is not in its site's feed, which carries only the newest; the site can be followed from its front page");
  }
  return {is: "source", source};
}
const postFacts = at => at.kept ? {id: at.p, url: at.url, title: at.kept.facts.title, by: at.kept.facts.by, pub: at.src.title, date: at.kept.facts.date, gate: at.kept.facts.gate ? 1 : 0} : ({id: at.p, url: publicUrl(at.post.canonical_url) ? at.post.canonical_url : at.src.url, title: line(at.post.title, 160), by: line(names(at.post), 80), pub: at.src.title, date: Math.floor(Date.parse(at.post.post_date) / 1000) || 0, gate: at.post.audience === "everyone" ? 0 : 1});

// For the MCP endpoint (mcp.js), where an assistant saves what it finds: a link is saved to the reading list only when it
// is one post. Anything else (a publication, a site's front page) is named and left alone, never followed, so an
// assistant cannot fill the 64 sources by accident. The shelf owner's alone, as the routes below are.
export async function saveLink(env, home, raw) {
  try {
    const owner = await env.PERCH.get("shelf:owner"); if (owner && owner !== home) throw fail(403, "articles belong to the home that owns this shelf");
    const l = await linkAt(raw);
    if (l.is !== "post") return {is: "source", ...l.source};
    const had = (await env.PERCH.getWithMetadata(home + ":read:" + l.at.p)).metadata;
    if (!had && l.at.kept && !l.at.kept.facts.words && !l.at.kept.facts.pics) throw fail(422, "its site's feed carries only the post's title, not its text");   // an empty post is no use to the reader
    return {is: "post", already: !!(had && !had.del), ...readShown(await savePost(env, home, l.at))};
  } catch (e) { return {error: e.message || "failed", status: e.status || 502}; }
}
export async function articles(req, env, home, url, ctx) {
  const p = url.pathname;
  try {
    const owner = await env.PERCH.get("shelf:owner");   // these routes fetch and store, so they are the shelf owner's
    if (owner && owner !== home) return (p === "/v1/articles" || p === "/v1/reading") && req.method === "GET" ? json({items: []}) : json({error: "articles belong to the home that owns this shelf"}, 403);
    if (p.startsWith("/v1/reading")) return await reading(req, env, home, url, ctx);
    if (p === "/v1/articles") return await sources(req, env, home, "", ctx, url.searchParams.get("logos") === "1");
    if (p === "/v1/articles/link") {   // what a link is, storing nothing
      if (req.method !== "GET") return json({error: "method"}, 405);
      const l = await linkAt(url.searchParams.get("url"));
      return json(l.is === "post" ? {is: "post", ...postFacts(l.at)} : {is: "source", ...l.source});
    }
    if (p === "/v1/articles/add") {   // one link, from a share sheet or pasted: a post is saved, anything else followed
      if (req.method !== "POST") return json({error: "method"}, 405);
      let b; try { b = await req.json(); } catch (e) { return json({error: "bad json"}, 400); }
      const l = await linkAt(b && b.url);
      if (l.is === "post") { const it = await savePost(env, home, l.at); return json({is: "post", ...readShown(it)}); }
      const r = await sources(new Request("https://perch.self/v1/articles/" + l.source.id, {method: "PUT", headers: {"x-logos": "1"}, body: JSON.stringify({kind: l.source.kind, url: l.source.url, title: l.source.title})}), env, home, l.source.id, ctx), j = await r.json();
      if (r.status !== 200) return json(j, r.status);
      const {stored, ...it} = j; return json({is: "source", ...it});
    }
    if (p === "/v1/articles/search" || p === "/v1/articles/probe" || p === "/v1/articles/pic") {
      if (req.method !== "GET") return json({error: "method"}, 405);
      return p.endsWith("search") ? await search(url.searchParams.get("q"), ctx) : p.endsWith("probe") ? json(await probe(url.searchParams.get("url"))) : await pictureRoute(env, url, ctx);
    }
    let m = /^\/v1\/articles\/([0-9a-f]{10})$/.exec(p);
    if (m) return await sources(req, env, home, m[1], ctx);
    m = /^\/v1\/articles\/([0-9a-f]{10})\/(?:posts|logo|post\/([0-9a-f]{1,12})(?:\/(text|pics|avatar))?)$/.exec(p);
    if (!m || (m[2] && !POST.test(m[2]))) return json({error: "not found"}, 404);
    if (req.method !== (m[2] && !m[3] ? "DELETE" : "GET")) return json({error: "method"}, 405);
    const src = await sourceOf(env, home, m[1]); if (!src) return json({error: "not a source you follow"}, 404);
    if (m[2] && !m[3]) return await removePost(env, home, src, m[1], m[2], ctx);
    if (p.endsWith("/logo")) return await face(env, await logoOf(env, home, m[1], src), ctx, "this source has no picture");
    // a source whose site no longer has it (a publication deleted or moved) says so, apart from one that failed just now
    if (!m[2]) return await (src.kind === "substack" ? substackPosts(src, m[1], ctx) : feedPosts(env, home, src, m[1], ctx)).catch(e => { if (e.status === 404) throw fail(404, src.kind === "substack" ? "this publication is no longer on Substack" : "its feed is no longer at that address"); throw e; });
    const bkey = home + ":artb:" + m[1] + ":" + m[2];
    if (m[3] === "avatar") return await avatar(env, bkey, src, m[2], ctx);
    if (m[3] === "pics") return await pack(req.headers.get("authorization") || "Bearer " + (url.searchParams.get("k") || ""), env, bkey, home + ":artk:" + m[1] + ":" + m[2], src, m[2], ctx);   // each picture's own request carries the key this one came with
    return bytesOut(new TextEncoder().encode((await bundle(env, bkey, src, m[2])).text));
  } catch (e) {
    return new Response(JSON.stringify({error: e.message || "failed"}), {status: e.status || 502, headers: {"content-type": "application/json", "cache-control": "no-store", ...(e.retry ? {"retry-after": String(e.retry)} : {}), ...CORS}});
  }
}
