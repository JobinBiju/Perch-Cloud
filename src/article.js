// An article's HTML (a Substack post, or an item of any feed) as Perch book text, with the places of its pictures.
// The text is the books' format: "\x02Title\nAuthor\n", then chapters each opened by a line "\x01<title>", one
// paragraph a line; \x03 toggles italic and \x04 bold inside a paragraph. Two marks are the articles' own, each the
// first byte of its paragraph: \x05 a quoted paragraph, \x06 a list item (its words still open with "• " or "1. ").
// The first chapter is named after the article; an h1, h2 or h3 opens the next, and a smaller heading is a bold
// paragraph. A caption is italic, a rule is "* * *". Pictures are not in the text: each is {at, url}, `at` the byte
// offset of the paragraph it comes before (or of its chapter's end), as in a book's picture pack.
// convert(html, {title, author, subtitle, note, clean, hyphenate}) -> {text, pics, words}; `clean` keeps what the
// devices' fonts can draw and `hyphenate` adds soft hyphens (both are the portal's, from convert.js).
const ENT = {amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", shy: "", mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", sbquo: "‚", bdquo: "„", laquo: "«", raquo: "»", copy: "©", reg: "®", trade: "(TM)", bull: "•", middot: "·", times: "×",
  deg: "°", euro: "€", pound: "£", yen: "¥", cent: "¢", sect: "§", para: "¶", frac12: "½", frac14: "¼", frac34: "¾", prime: "′", Prime: "″",
  minus: "-", ensp: " ", emsp: " ", thinsp: " ", zwj: "", zwnj: "", larr: "<-", rarr: "->", eacute: "é", egrave: "è", ecirc: "ê", euml: "ë",
  agrave: "à", aacute: "á", acirc: "â", atilde: "ã", auml: "ä", aring: "å", ccedil: "ç", ntilde: "ñ", iacute: "í", igrave: "ì", icirc: "î", iuml: "ï",
  oacute: "ó", ograve: "ò", ocirc: "ô", otilde: "õ", ouml: "ö", oslash: "ø", uacute: "ú", ugrave: "ù", ucirc: "û", uuml: "ü", szlig: "ß", aelig: "æ"};
export function unescape(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
    return ENT[e] !== undefined ? ENT[e] : ENT[e.toLowerCase()] !== undefined ? ENT[e.toLowerCase()] : m;
  });
}
const attr = (tag, name) => { const m = new RegExp("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i").exec(tag); return m ? unescape(m[1] ?? m[2] ?? m[3] ?? "") : ""; };
// what is left out whole: page furniture, and Substack's buttons and subscribe boxes
const SKIP = new Set(["script", "style", "head", "title", "button", "svg", "form", "noscript", "iframe", "select", "textarea", "video", "audio", "object", "template", "nav"]);
const SKIP_CLASS = /subscription-widget|subscribe-widget|captioned-button|button-wrapper|image-link-expand|paywall|install-substack|poll-embed|comments?-embed|native-video|native-audio|digest-post-embed|embedded-post-wrap|share-dialog/i;
const VOID = new Set(["br", "hr", "img", "input", "source", "meta", "link", "wbr", "col", "area", "base", "embed", "track"]);
const BLOCK = new Set(["p", "div", "li", "ul", "ol", "tr", "td", "th", "table", "blockquote", "figure", "figcaption", "section", "article", "aside", "header", "footer", "main", "pre", "dd", "dt", "dl", "h1", "h2", "h3", "h4", "h5", "h6", "address", "center", "details", "summary"]);
export const MAX_PICS = 24;

// The picture an <img> shows, at a size worth fetching. Substack's image service scales it for us; a tracking pixel
// or a face in a row of avatars is nothing to keep.
export function pictureUrl(tag, base) {
  let src = attr(tag, "src") || attr(tag, "data-src"); if (!src || src.startsWith("data:")) return "";
  const w = +attr(tag, "width"), h = +attr(tag, "height"); if ((w && w < 32) || (h && h < 32)) return "";
  try { src = new URL(src, base || undefined).href; } catch (e) { return ""; }
  if (!/^https?:/.test(src)) return "";
  const m = /^(https:\/\/substackcdn\.com\/image\/fetch\/)([^/]*)\/(.+)$/.exec(src);
  if (m) {
    const keep = m[2].split(",").filter(o => /^\$s_/.test(o));   // the signature stays; the size and format are ours
    return m[1] + [...keep, "w_848", "c_limit", "f_jpg", "q_auto:good"].join(",") + "/" + m[3];
  }
  return src;
}

// the blocks of a document in reading order: {t: text, k: "p" | "h" (chapter) | "q" | "l"} or {img: url}
export function blocks(html, base) {
  const out = [], re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<![a-zA-Z][^>]*>|<\?[^>]*>|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>|([^<]+)|</g;
  let cur = "", kind = null, mark = "", prefix = "", skip = null, noteEnd = false, noteNum = false, m;
  const lists = []; let quote = 0, caption = 0, head = 0, item = null, pre = 0;
  const flush = () => {
    const raw = cur; cur = "";
    if (!raw.replace(/[\x03\x04\s]/g, "")) return;
    out.push({t: raw, k: kind || "p", mark, pre: prefix}); kind = null; mark = ""; prefix = "";
  };
  const begin = () => {   // the first words of a block decide what it is
    if (kind !== null) return;
    kind = head ? (head <= 3 ? "h" : "b") : caption ? "c" : lists.length ? "l" : quote ? "q" : "p";
    if (kind === "l" && item) { mark = item; item = null; }
  };
  while ((m = re.exec(html))) {
    if (m[3]) {
      const close = !!m[2], tag = m[3].toLowerCase(), rest = m[4] || "";
      if (skip) { if (tag === skip.tag && !VOID.has(tag)) { if (close) { if (--skip.n === 0) skip = null; } else if (!/\/\s*$/.test(rest)) skip.n++; } continue; }
      if (!close && !VOID.has(tag) && !/\/\s*$/.test(rest) && (SKIP.has(tag) || SKIP_CLASS.test(attr(rest, "class")))) { skip = {tag, n: 1}; continue; }
      if (tag === "img" && !close) { const u = pictureUrl(rest, base); if (u) { flush(); out.push({img: u}); } continue; }
      if (tag === "br") { if (pre) flush(); else cur += " "; continue; }
      if (tag === "hr") { flush(); out.push({t: "* * *", k: "p", mark: "", pre: ""}); continue; }
      if (tag === "em" || tag === "i" || tag === "cite") { cur += "\x03"; continue; }
      if (tag === "strong" || tag === "b") { cur += "\x04"; continue; }
      if (tag === "a" && !close && /footnote-anchor/.test(attr(rest, "class"))) { cur += " ["; noteEnd = true; continue; }
      if (tag === "a" && !close && /footnote-number/.test(attr(rest, "class"))) { noteNum = true; continue; }
      if (tag === "a" && close) { if (noteEnd) { cur += "]"; noteEnd = false; } if (noteNum) { noteNum = false; prefix = "[" + cur.replace(/[\x03\x04\s]/g, "") + "] "; cur = ""; kind = null; } continue; }
      if (!BLOCK.has(tag)) { if (tag === "sup" || tag === "sub" || tag === "span" || tag === "a" || tag === "u" || tag === "s" || tag === "code" || tag === "mark" || tag === "small" || tag === "font" || tag === "abbr" || tag === "time" || tag === "picture" || tag === "source" || tag === "tbody" || tag === "thead" || tag === "label") continue; flush(); continue; }
      flush();
      if (/^h[1-6]$/.test(tag)) head = close ? 0 : +tag[1];
      else if (tag === "blockquote") quote = Math.max(0, quote + (close ? -1 : 1));
      else if (tag === "figcaption") caption = close ? 0 : 1;
      else if (tag === "pre") pre = close ? 0 : 1;
      else if (tag === "ul" || tag === "ol") { if (close) lists.pop(); else lists.push({ol: tag === "ol", n: Math.max(1, +attr(rest, "start") || 1)}); item = null; }
      else if (tag === "li") { const l = lists[lists.length - 1]; item = close ? null : l && l.ol ? (l.n++) + ". " : "• "; }
      continue;
    }
    if (skip) continue;
    let text = m[5] !== undefined ? m[5] : m[1] !== undefined ? m[1] : m[0] === "<" ? "<" : "";
    if (!text) continue;
    if (pre && text.includes("\n")) { const lines = text.split("\n"); for (let i = 0; i < lines.length; i++) { if (lines[i].trim()) { begin(); cur += lines[i]; } if (i < lines.length - 1) flush(); } continue; }
    if (text.trim()) begin();
    cur += text;
  }
  flush();
  return out;
}

export function convert(html, o) {
  const clean = o.clean || (s => s), hyph = o.hyphenate || (s => s), enc = new TextEncoder(), bytes = s => enc.encode(s).length;
  const line = s => clean(String(s || "")).replace(/[\x00-\x08\x0b-\x1f]/g, "").replace(/\s+/g, " ").trim();
  const title = line(o.title).slice(0, 160) || "Untitled", author = line(o.author).slice(0, 120);
  const para = (b) => {   // one block as its line of text, or "" when nothing of it can be drawn
    let p = clean(unescape(b.t)).replace(/[\x00-\x02\x05-\x1f]/g, " ").replace(/\s+/g, " ").trim();
    p = p.replace(/\x03 ?\x03|\x04 ?\x04/g, "").trim();
    p = p.replace(/ ([\x03\x04]+)$/, "$1").replace(/^([\x03\x04]+) /, "$1");
    if (!p.replace(/[\x03\x04]/g, "").trim()) return "";
    if (b.k === "h") return p.replace(/[\x03\x04]/g, "").trim();
    if (b.k === "b") return "\x04" + p.replace(/\x04/g, "").trim() + "\x04";
    if (b.k === "c") p = "\x03" + p.replace(/\x03/g, "").trim() + "\x03";
    for (const t of ["\x03", "\x04"]) if ((p.split(t).length - 1) % 2) p = p.endsWith(t) ? p.slice(0, -1) : p + t;   // styles end with the paragraph
    p = hyph((b.pre || "") + p);
    return b.k === "q" ? "\x05" + p : b.k === "l" ? "\x06" + (b.mark || "") + p : p;
  };
  const chapters = [[title, []]]; let words = 0, npics = 0; const seen = new Set();
  const sub = line(o.subtitle);
  if (sub && sub !== "..." && sub.toLowerCase() !== title.toLowerCase()) chapters[0][1].push("\x03" + hyph(sub.replace(/[\x03\x04]/g, "")) + "\x03");
  for (const b of blocks(html, o.base)) {
    if (b.img) { if (npics < MAX_PICS && !seen.has(b.img)) { seen.add(b.img); npics++; chapters[chapters.length - 1][1].push({img: b.img}); } continue; }
    const p = para(b); if (!p) continue;
    if (o.stop || o.drop) { const flat = p.replace(/[\x03-\x06\u00AD]/g, "").trim(); if (o.stop && o.stop(flat)) break; if (o.drop && o.drop(flat)) continue; }   // an email's own buttons: one line left out, or where the post ends
    if (b.k === "h") { chapters.push([p.slice(0, 120), []]); continue; }
    words += p.replace(/[\x03-\x06\u00AD]/g, "").split(" ").length;
    chapters[chapters.length - 1][1].push(p);
  }
  for (const c of chapters) while (c[1].length && c[1][c[1].length - 1] === "* * *") c[1].pop();   // a rule that closes a chapter divides nothing
  if (o.note) chapters[chapters.length - 1][1].push("\x03" + line(o.note) + "\x03");
  // a heading with nothing under it is not a chapter: it becomes a bold line of the one that follows (or of the last)
  const isText = p => typeof p === "string", kept = []; let carry = [];
  chapters.forEach(([t, ps], i) => {
    if (!ps.some(isText) && i > 0) { carry.push("\x04" + t + "\x04", ...ps); return; }
    kept.push([t, carry.concat(ps)]); carry = [];
  });
  if (carry.length) kept[kept.length - 1][1].push(...carry);
  if (!kept.some(c => c[1].some(isText))) kept[kept.length - 1][1].push("\x03" + (kept.some(c => c[1].length) ? "This post is pictures only." : "This post has no text.") + "\x03");   // a reader is never handed an empty book
  const pics = []; let text = "\x02" + title + "\n" + author + "\n", at = bytes(text);
  for (const [t, ps] of kept) {
    const h = "\x01" + t + "\n"; text += h; at += bytes(h);
    for (const p of ps) { if (isText(p)) { text += p + "\n"; at += bytes(p) + 1; } else pics.push({at, url: p.img}); }
  }
  return {text, pics, words};
}
