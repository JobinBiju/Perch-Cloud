// EPUB -> Perch book text, a port of book_convert.py. Runs in the browser (portal) or in node (tests).
// convertEpub(zip) -> {title, author, text, chapters:[{title, bytes}], cover}; `zip` is a loaded JSZip and `cover` the zip path
// of the cover image, if any. coverBytes(zip, path) renders it as the 160x240 RGB565 sidecar the board scales its cover tiles from, and
// coverLarge(zip, path) as the 480x720 grey one the e-paper Perch shows full-screen (browser only).
// Text format: "\x02Title\nAuthor\n", chapters start with "\x01Title\n", one paragraph per line; \x03 toggles italic,
// \x04 toggles bold; U+00AD marks a hyphenation point.
// The book's pictures: convertEpub also returns pictures:[{at, path}], each with the byte offset in the text of the
// paragraph it comes before (or of its chapter's end), and picturePack(zip, pictures, cover) packs them as name.img for
// the e-paper Perch (browser only; the layout is above picturePack). The text holds no trace of them, so it is the same
// bytes for every Perch and places, bookmarks and highlights mean the same on all of them.
// Call setHyphenationPatterns(text of hyph-en-us.txt) first to get soft hyphens in English books.
(function (root) {
  const REPL = {"‘": "'", "’": "'", "“": '"', "”": '"', "–": "-", "—": "-", "…": "...",
    " ": " ", "­": "", "•": "*", "©": "(c)", "′": "'", "″": '"', "×": "x"};
  const ENT = {amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", shy: "­", mdash: "—", ndash: "–",
    hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™",
    bull: "•", middot: "·", times: "×", deg: "°", eacute: "é", egrave: "è", agrave: "à", aacute: "á",
    ouml: "ö", uuml: "ü", auml: "ä", ccedil: "ç", ntilde: "ñ", iacute: "í", oacute: "ó", uacute: "ú", euro: "€", pound: "£"};
  function unescape(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
      if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return isNaN(n) ? m : String.fromCodePoint(n); }
      const v = ENT[e]; if (v !== undefined) return v;
      if (typeof document !== "undefined") { const t = document.createElement("textarea"); t.innerHTML = m; return t.value; }
      return m;
    });
  }
  function ascii(s) {   // for file names only
    s = Array.from(s, c => REPL[c] !== undefined ? REPL[c] : c).join("").normalize("NFKD");
    let o = ""; for (const c of s) { const k = c.codePointAt(0); if (k < 128 && (k >= 32 || c === "\n")) o += c; } return o;
  }
  // Book text is UTF-8 limited to what the board's fonts have: ASCII, Latin-1 Supplement, Latin Extended-A and a few
  // punctuation marks, and Malayalam (U+0D00-0D7F, with the zero-width joiners its spelling uses), which the Sticky
  // sets in a downloaded font. Anything else is reduced to its base letters (NFKD) or dropped.
  const MAP = {"\u00A0": " ", "\u2011": "-", "\u2010": "-", "\u2212": "-", "\u00AD": "", "\u200B": "", "\uFEFF": "", "\t": " "};
  const KEEP = new Set("‘’“”‚„‹›–—…•′″€£");
  function clean(s) {
    let o = "";
    for (const c of s.normalize("NFC")) {
      const m = MAP[c]; if (m !== undefined) { o += m; continue; }
      const k = c.codePointAt(0);
      if ((k >= 32 && k < 127) || (k >= 0xA1 && k < 0x180) || (k >= 0xD00 && k < 0xD80) || k === 0x200C || k === 0x200D || KEEP.has(c) || c === "\n" || k === 3 || k === 4) { o += c; continue; }
      if (k < 32 || k < 0xA1) continue;
      for (const b of c.normalize("NFKD")) { const j = b.codePointAt(0); if (j >= 32 && j < 127) o += b; }
    }
    return o;
  }
  // Liang hyphenation with the hyph-utf8 en-US patterns (served by the board at /hyph-en-us.txt). A soft hyphen
  // (U+00AD) goes into every break point; the reader breaks there only when the word would not fit.
  let HYPH = null;
  function setHyphenationPatterns(text) {
    const pats = new Map(); let max = 0;
    for (const line of text.split("\n")) {
      const p = line.trim(); if (!/^[.a-z0-9]+$/.test(p)) continue;
      const letters = p.replace(/\d/g, ""), v = new Array(letters.length + 1).fill(0); let li = 0;
      for (const ch of p) { if (ch >= "0" && ch <= "9") v[li] = Math.max(v[li], +ch); else li++; }
      pats.set(letters, v); max = Math.max(max, letters.length);
    }
    HYPH = {pats, max};
  }
  function hyphenPoints(w) {   // w lowercase; returns the indexes a hyphen may precede (left min 2, right min 3)
    const s = "." + w + ".", n = s.length, pts = new Array(n + 1).fill(0);
    for (let i = 0; i < n; i++) for (let j = i + 1; j <= Math.min(n, i + HYPH.max); j++) {
      const v = HYPH.pats.get(s.slice(i, j)); if (!v) continue;
      for (let k = 0; k < v.length; k++) if (v[k] > pts[i + k]) pts[i + k] = v[k];
    }
    const out = []; for (let m = 2; m <= w.length - 3; m++) if (pts[m + 1] % 2) out.push(m); return out;
  }
  function hyphenate(p) {
    if (!HYPH) return p;
    return p.replace(/[A-Za-z]{5,}/g, w => { const pts = hyphenPoints(w.toLowerCase()); let o = "", last = 0; for (const m of pts) { o += w.slice(last, m) + "\u00AD"; last = m; } return o + w.slice(last); });
  }
  function paragraphs(doc, page) {   // the page's paragraphs in order; a picture is {img: its path in the zip}
    doc = doc.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, "");
    doc = doc.replace(/<(?:img|image)\b[^>]*?\b(?:src|xlink:href|href)\s*=\s*"([^"]+)"[^>]*>/gi, (m, src) => "\n\x05" + src + "\n");
    doc = doc.replace(/<br\s*\/?>/gi, "\n");
    doc = doc.replace(/<\/?(em|i|cite)\b[^>]*>/gi, "\x03");                 // italic on/off
    doc = doc.replace(/<\/?(strong|b)\b[^>]*>/gi, "\x04");                  // bold on/off
    doc = doc.replace(/<h[1-6]\b[^>]*>/gi, "\n\x04").replace(/<\/h[1-6]>/gi, "\x04\n");   // headings inside a chapter: bold paragraphs
    doc = doc.replace(/<\/(p|div|li|tr|blockquote|dd|dt)>/gi, "\n");
    doc = doc.replace(/<[^>]+>/g, "");
    const out = [];
    for (let p of unescape(doc).split("\n")) {
      if (p[0] === "\x05") { out.push({img: join(dirname(page || ""), p.slice(1).trim())}); continue; }
      p = clean(p).replace(/\s+/g, " ").trim(); if (!p.replace(/[\x03\x04]/g, "").trim()) continue;
      p = p.replace(/\x03\x03|\x04\x04/g, "");                                 // empty runs
      for (const t of ["\x03", "\x04"]) if ((p.split(t).length - 1) % 2) p = p.endsWith(t) ? p.slice(0, -1) : p + t;   // styles end with the paragraph
      out.push(p);
    }
    return out;
  }
  function dirname(p) { const i = p.lastIndexOf("/"); return i < 0 ? "" : p.slice(0, i); }
  function normpath(p) {   // posixpath.normpath for zip paths
    const out = []; for (const seg of p.split("/")) { if (seg === "" || seg === ".") continue; if (seg === "..") out.pop(); else out.push(seg); } return out.join("/");
  }
  function join(base, rel) { return normpath(base ? base + "/" + rel : rel); }
  async function text(zip, path) { const f = zip.file(path); return f ? f.async("string") : null; }

  // The cover image: EPUB 3 `properties="cover-image"`, else the EPUB 2 `<meta name="cover">` item (an image, or an XHTML
  // page wrapping one), else the guide's cover page, else the first image of the first spine document.
  const IMG = /\.(jpe?g|png|gif|webp|bmp)$/i;
  async function firstImage(zip, page) {
    const x = await text(zip, page); if (!x) return null;
    const m = /<(?:img|image)\b[^>]*?\b(?:src|xlink:href|href)="([^"]+)"/i.exec(x); return m ? join(dirname(page), unescape(m[1])) : null;
  }
  async function coverPath(zip, opf, base, items, spine) {
    let m = /<item\b[^>]*\bproperties="[^"]*\bcover-image\b[^"]*"[^>]*\bhref="([^"]+)"/.exec(opf) || /<item\b[^>]*\bhref="([^"]+)"[^>]*\bproperties="[^"]*\bcover-image\b/.exec(opf);
    if (m) return join(base, unescape(m[1]));
    m = /<meta\b[^>]*\bname="cover"[^>]*\bcontent="([^"]+)"/.exec(opf) || /<meta\b[^>]*\bcontent="([^"]+)"[^>]*\bname="cover"/.exec(opf);
    if (m && items[m[1]]) { const p = join(base, unescape(items[m[1]])); if (IMG.test(p)) return p; const i = await firstImage(zip, p); if (i) return i; }
    m = /<reference\b[^>]*\btype="cover"[^>]*\bhref="([^"#]+)/.exec(opf) || /<reference\b[^>]*\bhref="([^"#]+)[^>]*\btype="cover"/.exec(opf);
    if (m) { const p = join(base, unescape(m[1])); const i = IMG.test(p) ? p : await firstImage(zip, p); if (i) return i; }
    return spine.length ? firstImage(zip, spine[0]) : null;
  }
  // Sidecar format: "PC", width, height (one byte each), then width*height RGB565 little-endian pixels.
  const COV_W = 160, COV_H = 240, COV_KEY = 0xF81F;   // 5x the board's list tile, and enough for the portal's book page; the board rounds the corners itself
  // the cover image drawn to fill a w x h canvas (scaled so both sides are covered, the overflow cropped); null without one
  async function coverCanvas(zip, path, w, h) {
    const f = zip.file(path); if (!f) return null;
    let img = await createImageBitmap(new Blob([await f.async("arraybuffer")]));
    const sc = Math.max(w / img.width, h / img.height), sw = img.width * sc, sh = img.height * sc;
    while (img.width > 2 * sw) {   // halve in steps: a single drawImage from a 1600 px scan to a thumbnail aliases badly
      const c = document.createElement("canvas"); c.width = Math.ceil(img.width / 2); c.height = Math.ceil(img.height / 2);
      const g = c.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(img, 0, 0, c.width, c.height); img = c;
    }
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const g = c.getContext("2d"); g.imageSmoothingQuality = "high"; g.drawImage(img, (w - sw) / 2, (h - sh) / 2, sw, sh);
    return g;
  }
  async function coverBytes(zip, path) {
    const g = await coverCanvas(zip, path, COV_W, COV_H); if (!g) return null;
    const d = g.getImageData(0, 0, COV_W, COV_H).data, out = new Uint8Array(4 + COV_W * COV_H * 2);
    out[0] = 0x50; out[1] = 0x43; out[2] = COV_W; out[3] = COV_H;
    for (let p = 0, i = 4; p < COV_W * COV_H * 4; p += 4, i += 2) {
      let v = ((d[p] & 0xF8) << 8) | ((d[p + 1] & 0xFC) << 3) | (d[p + 2] >> 3); if (v === COV_KEY) v = 0xF81E;   // the key colour stays free for the board's rounded corners
      out[i] = v & 0xFF; out[i + 1] = v >> 8;
    }
    return out;
  }

  async function convertEpub(zip) {
    const names = Object.keys(zip.files);
    const container = await text(zip, "META-INF/container.xml"); if (!container) throw new Error("not an EPUB (no container.xml)");
    const opfPath = /full-path="([^"]+)"/.exec(container)[1]; const base = dirname(opfPath);
    const opf = await text(zip, opfPath); if (!opf) throw new Error("missing " + opfPath);
    const tm = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/.exec(opf); const title = tm ? unescape(tm[1]).trim() : "Untitled";
    const am = /<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/.exec(opf); const author = am ? unescape(am[1]).trim() : "";
    const lm = /<dc:language[^>]*>([\s\S]*?)<\/dc:language>/.exec(opf); const lang = lm ? lm[1].trim().toLowerCase() : "en";
    const hyph = lang.startsWith("en") ? hyphenate : p => p;   // the patterns are English only
    const items = {};
    for (const m of opf.matchAll(/<item\b[^>]*?\bid="([^"]+)"[^>]*?\bhref="([^"]+)"/g)) items[m[1]] = m[2];
    for (const m of opf.matchAll(/<item\b[^>]*?\bhref="([^"]+)"[^>]*?\bid="([^"]+)"/g)) items[m[2]] = m[1];
    const spine = []; for (const m of opf.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"/g)) if (items[m[1]]) spine.push(join(base, items[m[1]]));
    let cover = null; try { cover = await coverPath(zip, opf, base, items, spine); if (cover && !zip.file(cover)) cover = null; } catch (e) { cover = null; }
    // chapter titles: NCX (EPUB 2), else the nav document (EPUB 3)
    const toc = {};
    const ncx = names.find(n => n.endsWith(".ncx"));
    if (ncx) {
      const x = await text(zip, ncx), d = dirname(ncx);
      for (const m of x.matchAll(/<navPoint[\s\S]*?<text>([\s\S]*?)<\/text>[\s\S]*?<content src="([^"#]+)/g)) { const f = join(d, m[2]); if (!(f in toc)) toc[f] = unescape(m[1]).replace(/\s+/g, " ").trim(); }
    } else {
      const navId = Object.keys(items).find(id => new RegExp('<item\\b[^>]*\\bid="' + id + '"[^>]*\\bproperties="[^"]*\\bnav\\b').test(opf));
      if (navId) {
        const navPath = join(base, items[navId]), x = await text(zip, navPath), d = dirname(navPath);
        const nav = /<nav\b[^>]*epub:type="toc"[\s\S]*?<\/nav>/.exec(x);
        if (nav) for (const m of nav[0].matchAll(/<a\b[^>]*href="([^"#]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/g)) { const f = join(d, m[1]); if (!(f in toc)) toc[f] = clean(unescape(m[2].replace(/<[^>]+>/g, ""))).replace(/[\x03\x04]/g, "").replace(/\s+/g, " ").trim(); }
      }
    }
    const isText = p => typeof p === "string";
    const chapters = [];   // [title, paragraphs and pictures[]]
    for (const f of spine) {
      const doc = await text(zip, f); if (doc === null) continue;
      const paras = paragraphs(doc, f), first = paras.find(isText) || "";
      if (!(f in toc) && ["contents", "table of contents"].includes(first.replace(/[\x03\x04]/g, "").toLowerCase())) continue;   // skip the TOC page
      if (f in toc) chapters.push([clean(toc[f]), []]);
      if (!chapters.length) { if (!paras.length) continue; chapters.push([clean(title), []]); }
      chapters[chapters.length - 1][1].push(...paras.map(p => isText(p) ? hyph(p) : p));
    }
    // a chapter with no text is dropped; its pictures open the next one (or close the last)
    const kept = []; let pending = [];
    for (const [t, ps] of chapters) { if (!ps.some(isText)) { pending.push(...ps); continue; } kept.push([t, pending.concat(ps)]); pending = []; }
    if (kept.length) kept[kept.length - 1][1].push(...pending);
    const enc = new TextEncoder(), bytes = x => enc.encode(x).length, pictures = [];
    let out = "\x02" + clean(title) + "\n" + clean(author) + "\n", at = bytes(out);
    for (const c of kept) {
      const head = "\x01" + c[0] + "\n"; out += head; at += bytes(head);
      for (const p of c[1]) { if (isText(p)) { out += p + "\n"; at += bytes(p) + 1; } else pictures.push({at, path: p.img}); }
      c[1] = c[1].filter(isText);
    }
    return {title: clean(title), author: clean(author), text: out, chapters: kept.map(c => ({title: c[0], bytes: c[1].reduce((a, p) => a + p.length, 0)})), cover, pictures};
  }
  // The pictures of a book as one pack, name.img beside name.txt, as tools/book_convert.py of the e-paper Perch makes it:
  //   "PI", version 1, bits per pixel 2, count (uint16), 0 (uint16); then count entries of 16 bytes, in reading order:
  //   anchor (uint32, the picture's `at`), width, height (uint16), offset and length of its pixels in the file (uint32).
  //   Pixels: rows top to bottom, 4 pixels a byte, leftmost in the top two bits, 0 black to 3 white; each row
  //   PackBits-compressed on its own (n < 128: n + 1 bytes follow as they are; n > 128: the next byte 257 - n times).
  // Each picture is scaled down to fit the portrait page (never up) and dithered to the panel's four greys. The cover
  // and anything under 32 px are left out. null when the book has none. `progress(done, total)` is called as it goes.
  const PIC_W = 416, PIC_H = 672, PIC_MIN = 32;
  function packbits(row, out) {
    const n = row.length; let i = 0;
    while (i < n) {
      let j = i + 1; while (j < n && row[j] === row[i] && j - i < 128) j++;
      if (j - i >= 3) { out.push(257 - (j - i), row[i]); i = j; continue; }
      let k = i; while (k < n && k - i < 128 && !(k + 2 < n && row[k] === row[k + 1] && row[k] === row[k + 2])) k++;   // a literal run, up to the next three equal bytes
      out.push(k - i - 1); for (let q = i; q < k; q++) out.push(row[q]); i = k;
    }
  }
  async function pictureRows(zip, path) {   // {w, h, data} or null
    const f = zip.file(path) || zip.file(decodeURIComponent(path)); if (!f) return null;
    let img; try { img = await createImageBitmap(new Blob([await f.async("arraybuffer")])); } catch (e) { return null; }
    if (img.width < PIC_MIN || img.height < PIC_MIN) return null;
    const k = Math.min(1, PIC_W / img.width, PIC_H / img.height), w = Math.max(1, Math.floor(img.width * k + 0.5)), h = Math.max(1, Math.floor(img.height * k + 0.5));
    while (img.width > 2 * w) {   // halve in steps, as the cover does
      const c = document.createElement("canvas"); c.width = Math.ceil(img.width / 2); c.height = Math.ceil(img.height / 2);
      const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.imageSmoothingQuality = "high"; g.drawImage(img, 0, 0, c.width, c.height); img = c;
    }
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const g = c.getContext("2d", {willReadFrequently: true}); g.fillStyle = "#fff"; g.fillRect(0, 0, w, h); g.imageSmoothingQuality = "high"; g.drawImage(img, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data, lum = new Float32Array(w * h);
    for (let p = 0, i = 0; i < w * h; p += 4, i++) { const v = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8; lum[i] = Math.max(0, Math.min(255, Math.floor((v - 16) * 255 / 216))); }   // scans: near-white to paper, near-black to ink
    const stride = (w + 3) >> 2, row = new Uint8Array(stride), data = [];
    for (let y = 0; y < h; y++) {   // Floyd-Steinberg to four greys
      row.fill(0xFF);
      for (let x = 0; x < w; x++) {
        const i = y * w + x, old = lum[i], q = Math.max(0, Math.min(3, Math.round(old / 85))), e = old - q * 85;
        if (x + 1 < w) lum[i + 1] += e * 7 / 16;
        if (y + 1 < h) { if (x > 0) lum[i + w - 1] += e * 3 / 16; lum[i + w] += e * 5 / 16; if (x + 1 < w) lum[i + w + 1] += e / 16; }
        const sh = (3 - (x & 3)) * 2; row[x >> 2] = (row[x >> 2] & ~(3 << sh)) | (q << sh);
      }
      packbits(row, data);
    }
    return {w, h, data};
  }
  async function picturePack(zip, pictures, cover, progress) {
    const done = new Map(), entries = [], blobs = []; let size = 0, n = 0;
    for (const pic of pictures || []) {
      if (progress) progress(n++, pictures.length);
      if (pic.path === cover) continue;   // the cover has its own files
      if (!done.has(pic.path)) {
        const r = await pictureRows(zip, pic.path);
        if (r) { done.set(pic.path, {w: r.w, h: r.h, off: size, len: r.data.length}); blobs.push(r.data); size += r.data.length; } else done.set(pic.path, null);
      }
      const e = done.get(pic.path); if (e) entries.push({at: pic.at, ...e});
    }
    if (!entries.length) return null;
    const base = 8 + 16 * entries.length, out = new Uint8Array(base + size), v = new DataView(out.buffer);
    out[0] = 0x50; out[1] = 0x49; out[2] = 1; out[3] = 2; v.setUint16(4, entries.length, true);
    entries.forEach((e, i) => { const o = 8 + 16 * i; v.setUint32(o, e.at, true); v.setUint16(o + 4, e.w, true); v.setUint16(o + 6, e.h, true); v.setUint32(o + 8, base + e.off, true); v.setUint32(o + 12, e.len, true); });
    let o = base; for (const b of blobs) { out.set(b, o); o += b.length; }
    return out;
  }
  // The e-paper Perch's full-screen cover, name.cvl beside name.txt: "PL", width and height (uint16 little-endian), then
  // width*height 8-bit grey. The LCD has no use for it, so the portal sends it to e-paper devices only.
  const CVL_W = 480, CVL_H = 720;
  async function coverLarge(zip, path) {
    const g = await coverCanvas(zip, path, CVL_W, CVL_H); if (!g) return null;
    const d = g.getImageData(0, 0, CVL_W, CVL_H).data, out = new Uint8Array(6 + CVL_W * CVL_H);
    out[0] = 0x50; out[1] = 0x4C; out[2] = CVL_W & 255; out[3] = CVL_W >> 8; out[4] = CVL_H & 255; out[5] = CVL_H >> 8;
    for (let p = 0, i = 6; p < CVL_W * CVL_H * 4; p += 4, i++) out[i] = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
    return out;
  }
  function slug(title) {   // a title with no Latin letters (Malayalam) is named by its hash, so two such books are two files
    const s = ascii(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40); if (s) return s + ".txt";
    let h = 2166136261; for (const b of new TextEncoder().encode(title)) { h ^= b; h = Math.imul(h, 16777619) >>> 0; }
    return "book-" + h.toString(16).padStart(8, "0") + ".txt";
  }
  const api = {convertEpub, coverBytes, coverLarge, picturePack, slug, ascii, clean, title: s => clean(s).replace(/[\x03\x04]/g, ""), paragraphs, setHyphenationPatterns, hyphenate};
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.BookConvert = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
