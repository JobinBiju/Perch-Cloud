# Perch Cloud

The sync backend for [Perch OS](https://github.com/JobinBiju/Perch-OS) and [Perch OS Ink](https://github.com/JobinBiju/Perch-OS-Ink): a Cloudflare Worker that lets the devices of one owner share where they are in each book, their bookmarks and highlights, and a shelf of books. It also serves the portal page, so books can be added from any browser while every device is asleep. It runs on Cloudflare's free tier.

There are no accounts. Every device of one owner holds the same long random **home key**. The Worker stores everything under a hash of that key, so one home never sees another's data, and the key itself is never stored.

## Deploy your own

```
bunx wrangler login
bunx wrangler kv namespace create PERCH    # put the id it prints into wrangler.toml
openssl rand -hex 32 | bunx wrangler secret put OAUTH_SECRET    # for connecting assistants (see MCP below)
bunx wrangler deploy
```

The portal page in `portal/` is a copy of the one in Perch OS; `./sync-portal.sh` refreshes it from a checkout at `../perch` before a deploy.

`deploy` prints the Worker's address. Open it in a browser for the portal, and sign in with the home key. Give that address and a home key to each device: in a device's portal choose **Set up cloud sync**, press **Generate** for a key and save, which sends both to every paired device. Over USB the same is `sync <address> <key>` on the serial console.

## The contract

Both firmwares follow this. Change it here first, then in each firmware.

### Authentication

Every request carries the home key, as `Authorization: Bearer <key>` or `?k=<key>`. A key is 24 to 128 characters. Without one the answer is `401`.

### Endpoints

| Request | Body | Answer |
|---|---|---|
| `PUT /v1/pos/<book>` | a position | `{"stored": true, "pos": …}`, or `{"stored": false, "pos": <the newer one kept>}` |
| `GET /v1/pos/<book>` | | the newest position, or `{}` when none is stored |
| `GET /v1/pos` | | `{"<book>": position, …}` for every book of this home |

`<book>` is the book's file name on the devices (`[A-Za-z0-9._-]`, up to 64 characters), for example `homo-deus-a-brief-history-of-tomorrow.txt`. The portal's converter derives it from the title, so the same EPUB gets the same name on every device.

### A position

```json
{"ch": 1, "rel": 121880, "len": 158592, "pct": 11, "t": 1794980583, "dev": "Perch"}
```

| Field | Meaning |
|---|---|
| `ch` | chapter index, counting the `\x01` chapter markers in the book text from 0 |
| `rel` | bytes from the start of that chapter's text to the start of the page being read |
| `len` | that chapter's length in bytes on the sending device |
| `pct` | percent through the whole book, for display only |
| `t` | when this position was read, epoch seconds |
| `dev` | the sending device's name, shown as "Synced from …" |

Positions are places in the text, never page numbers: each device paginates for its own screen and opens the page that contains the place. `len` is there because two conversions of one book can differ by a few bytes; the receiver scales `rel` by its own chapter length over `len`.

### Rules for devices

- **Newest wins.** The Worker keeps a position only if its `t` is later than the stored one. `t` is the time the reader last *moved*, not the time of the request.
- **Push** when the reader is left, when the display sleeps, and before light or deep sleep. Do not push a position that has not changed since the last push.
- **Pull** when a book is opened. If the answer's `t` is later than the local position's, go there, take over its `t`, and tell the reader which device it came from.
- **Opening is not reading.** A device that opens at a synced position and closes without turning a page must not push: its page start may be a little earlier than the sender's, and pushing it would walk the position backwards.
- **No clock, no sync.** A device that does not know the time yet neither pushes nor applies.

### Notes: bookmarks and highlights

| Request | Body | Answer |
|---|---|---|
| `POST /v1/notes/<book>` | `{"items": [...], "dev": "Perch"}`: every note and tombstone this device holds for the book | `{"items": [...]}`: the merged set, which the device takes as its own |
| `GET /v1/notes/<book>` | | `{"items": [...]}` as stored |
| `GET /v1/notes` | | `{"<book>": [...], ...}`: every book's notes, tombstones left out (for the portal) |

An item is one of:

```json
{"id": 2911046633, "k": "m", "ch": 1, "rel": 121880, "len": 158592, "pct": 11, "t": 1794980583}
{"id": 771204518, "k": "h", "ch": 1, "rel": 4310, "end": 4391, "len": 158592, "pct": 6, "t": 1794980601, "q": "Fiction is not a lie", "n": "Compare with Sapiens", "dev": "Sticky"}
{"id": 2911046633, "del": 1, "t": 1794981200}
```

| Field | Meaning |
|---|---|
| `id` | a random non-zero 32-bit number given when the note is made; it never changes |
| `k` | `"m"` a bookmark (a page: `rel` is its page start), `"h"` a highlight (`rel` to `end`) |
| `ch`, `rel`, `len`, `pct` | as in a position; `end` is the highlight's last byte + 1, in the same chapter |
| `t` | when it was made, or removed, in epoch seconds |
| `del` | `1` marks a tombstone: this note was removed |
| `q` | optional: the highlighted words, or the first words of a bookmarked page, as plain text (up to 600 bytes). Sent by the device that has the book, so the portal can show notes without the book |
| `n` | optional, highlights only: the reader's own note (up to 2000 bytes); `""` when there is none. Written in the portal |
| `dev` | optional: the device (or `"Portal"`) that last changed the item. The Worker fills it from the request's `dev` when a new or changed item has none |

Rules:

- **Merge by id.** For each id the copy with the later `t` wins; on a tie a removal wins. Nothing is lost when two devices add notes while apart.
- **Removing leaves a tombstone.** A device that removes a note keeps `{id, del, t}` and sends it, so the removal reaches the others. The Worker forgets tombstones after 180 days; devices may cap how many they keep.
- **One call both sends and receives.** A device posts its whole set when a book is opened and after it adds or removes a note, then replaces its set with the answer. If it changed a note while the request was out, it discards the answer and posts again.
- **Leaving a field out keeps it.** A changed item without `q` or `n` keeps the stored `q` and `n`, so a device that does not store them never erases them. To clear a note, send `"n": ""`. A device should still send `q` for every item it holds when it has the book open: the Worker adds it to items stored without one.
- **Editing a note** is a change like any other: the item with the new `n` and a later `t`.
- **Overlapping highlights** are merged on the device that makes them, into one new item, with tombstones for the ones it replaced.
- Up to 400 items a book.

### The shelf: books for every device

The portal converts an EPUB in the browser and puts the result on the shelf; each device downloads what it does not have the next time it is online. Unlike positions and notes, this stores the text of the books in your Cloudflare account.

| Request | Body | Answer |
|---|---|---|
| `GET /v1/shelf` | | `{"owner": true, "items": [...]}`: every file and every removal. `owner` says whether this key may write: `null` while nobody has uploaded yet |
| `PUT /v1/shelf/<file>` | the file's bytes | `{"stored": true, "f": …, "size": …, "t": …}` |
| `GET /v1/shelf/<file>` | | the bytes, or `404` |
| `DELETE /v1/shelf/<file>` | | `{"removed": true}`. Deleting `book.txt` removes its sidecars too, and works for a book that only the devices hold |
| `PATCH /v1/shelf/<book.txt>` | `{"title": "…"}`, `{"author": "…"}` or both | `{"stored": true, "f", "size", "t", "title", "author"}`: the book renamed in place (below) |

`<file>` is `book.txt` or one of its sidecars `book.cov` (small cover), `book.cvl` (large grey cover, e-paper) and `book.img` (pictures, e-paper): `[A-Za-z0-9._-]`, at most 48 characters, up to 24 MB each and 600 MB for the shelf.

```json
{"f": "walden.txt", "size": 652000, "t": 1796109808, "title": "Walden", "author": "Henry David Thoreau"}
{"f": "walden.cov", "size": 76804, "t": 1796109808}
{"f": "old-book.txt", "del": 1, "t": 1796109809}
```

`t` is when the Worker stored or removed the file. It only grows for a given name, so a different `t` always means a change. `title` and `author` are read from the first two lines of a `.txt`.

Rules for devices:

- **Check the shelf** when the network comes up and when the library is opened, and no more than every 15 minutes otherwise.
- **Remember the `t` applied for each name.** An item whose `t` equals the remembered one is done, even if the file is no longer on the device: a book the reader deleted on the device stays deleted until it is uploaded again.
- **Download** an item whose `t` is new: to a temporary name, then check the byte count against `size` before it replaces the old file. Check free space first and skip what does not fit. Sidecars first and the `.txt` last, so a book appears whole. Skip sidecars the device does not use, remembering their `t`.
- **Remove** the local file for an item with `del` and a new `t`; a removed `.txt` takes its sidecars with it. Reading places and notes are kept.
- **The open book** is not replaced under the reader: leave it for the next check after the book is closed, or reload it at the same place.
- Every device takes every book. There is no per-device choice.

Only one home may write to the shelf: the first to upload a file. Another home's key gets `403`, so a stranger who finds the address cannot fill your storage. To hand the shelf to a different key, delete the claim: `bunx wrangler kv key delete shelf:owner --binding PERCH --remote`.

#### Renaming a book

`PATCH /v1/shelf/<book.txt>` changes a book's title, its author or both, from the portal or the app. The `.txt` keeps its name; its first two lines (`"\x02Title\nAuthor\n"`) are written again and every other byte is left as it was, so the devices keep the reader's place, bookmarks and highlights (those are bytes into a chapter, and are kept by file name). A title is 1 to 200 bytes of UTF-8 and an author up to 120 (`""` for none), trimmed, on one line, with no control characters; any script is fine. Leave out the one that does not change.

The `.txt` gets a new `t` and `size`, and `title` and `author` in `GET /v1/shelf` are the new ones, so each device fetches the book again as for any change. The pictures pack `book.img` places each picture at a byte offset in the whole `.txt`, so when the first lines change length its anchors move by the same amount and it is written again too, with its own new `t`; a device that fetched one must fetch the other. `404` for a book not on the shelf, `422` for a `.txt` that does not start with a title line, `403` for another home's key. Only the shelf's copy is changed: a book that only a device holds, never uploaded, cannot be renamed here.

#### Folders

A book on the shelf may sit in a folder. `PUT /v1/shelf/<file>?dir=<name>` files a file as it is uploaded; without `dir` an upload keeps the folder the file had, or takes its book's. `PUT /v1/shelf/<book.txt>/dir` with `{"dir": "Name"}` moves a book already there, and `""` takes it out of its folder; the answer is `{"stored": true, "dir", "items": [...]}` with the book's items as they now are. A name is up to 32 bytes of UTF-8, without `/`, `\\` or `..`, and does not start with a dot.

In `GET /v1/shelf` the book's `.txt` and each of its sidecars then carry `dir` (left out when in no folder). A move gives every one of them a new `t`, because a device acts only on an item whose `t` is new to it. A device that keeps folders takes a book's folder from its `.txt` item, files the book and its sidecars under `books/<dir>/`, and moves a file it already has in the same size instead of fetching it again. A device that keeps no folders may ignore `dir`; it will fetch a moved book once more unless it makes the same size check.

### Manga

Series a home follows on [MangaDex](https://mangadex.org), for a device that reads them. MangaDex's API answers only its own site, so the portal's search goes through here too.

| Request | Answer |
|---|---|
| `GET /v1/manga` | `{"items": [{"id", "title", "t", "author", "status", "total"} \| {"id", "del": 1, "t"}]}` |
| `PUT /v1/manga/<id>` with `{"title": "..."}` | follow: `{"stored": true, "id", "title", "t"}` |
| `DELETE /v1/manga/<id>` | unfollow: `{"removed": true}` |
| `GET /v1/manga/search?q=` | `{"items": [{"id", "title", "author", "status", "latest", "cover"}]}` |
| `GET /v1/manga/<id>/chapters` | `{"items": [{"c", "n", "title", "pages", "t"}]}` |
| `GET /v1/manga/cover/<id>` | the cover, as a grey picture (below); `?f=jpg` gives a JPEG for a browser |
| `GET /v1/manga/page/<c>/<i>` | page `i` (from 1) of chapter `c`, as a grey picture |
| `POST /v1/manga/<id>/session` | a sitting: `{}` |
| `GET /v1/manga/sessions?limit=50` | `{"items": [{"id", "title", "c", "n", "from", "to", "pages", "done", "start", "end", "dev"}]}`, newest first |
| `GET /v1/manga/progress` | `{"<series id>": {"c", "n", "page", "pages", "done", "t", "dev"}}` |

`<id>` is the series' MangaDex UUID. `t` only grows for an id, and an unfollow leaves a tombstone for 180 days, as on the shelf. Up to 64 series. Titles are English where MangaDex has one, else the romanised Japanese, and keep Latin letters only, because the devices' fonts have nothing else; a `PUT` whose title has none is refused. In a search result `status` is MangaDex's (`ongoing`, `completed`, ...), `latest` its last chapter number when it knows one, and `cover` a path on this service, or `""`.

A followed series also carries `author` (several joined with ", ", Latin letters only), `status` (`ongoing`, `completed`, `hiatus`, `cancelled` or `""`) and `total`, the number of chapters MangaDex has in English (0 when unknown). The service asks MangaDex for them itself when a series is followed and again about once a day, a few series a request; a series followed before this existed is filled in the first time the list is read. They change without `t` changing. The items stay flat, strings and numbers only, in the order above, with `"src": "file"` last on an imported series, whose `author` and `status` are `""` and `total` 0.

Chapters are the newest 20 in English that have pages here: chapters MangaDex only links to elsewhere are left out, and where a chapter number was uploaded more than once the newest upload is the one listed. They are listed in reading order with the last to read first: by chapter number, highest on top, and by publication time where a number is missing or shared, so a chapter uploaded late still sits in its place. `c` is the chapter's UUID, `n` its number as text (`"12.5"`, or `""` for a one-shot), `t` when it was published, in epoch seconds. Search and chapter answers are kept at the edge for ten minutes. When MangaDex asks for a pause the answer is `429` with `Retry-After`; wait that long.

**Reading.** A device posts what was read in one sitting: `{"c", "n", "from", "to", "pages", "done", "start", "end", "dev"}`, with `c` the chapter's UUID, `n` its number, `from` and `to` pages counted from 1 (neither above `pages`), `done` 0 or 1, `start` and `end` in epoch seconds, `dev` the device's id or `""`. The answer is `200 {}`; a `4xx` means the body will never be accepted, so a device drops it, and tries again after anything else. A sitting sent twice is kept once. The last 200 of a home are kept. `sessions` lists them with each series' title (as followed now, else as it was when read), and `progress` gives each series' latest sitting: `page` is its `to` and `t` its `end`. `GET /v1/manga` stays flat and carries none of this.

**Your own files.** The portal can import a CBZ or ZIP: it unzips it in the browser and sends each page as a grey baseline JPEG (at most 800 pixels wide), which a device reads as it is. An imported series sits beside the followed ones.

| Request | |
|---|---|
| `PUT /v1/manga/import/<series>` with `{"title"}` | make or rename an imported series; `<series>` is a UUID the portal makes up |
| `DELETE /v1/manga/import/<series>` | remove it with its chapters and pages; a tombstone is left, as for an unfollow |
| `PUT /v1/manga/import/<series>/<chapter>` with `{"n", "title", "pages"}` | a chapter's facts (`pages` 1 to 500); `DELETE` removes the chapter |
| `PUT /v1/manga/import/<series>/<chapter>/<i>` | page `i` (from 1): the JPEG's bytes, at most 2 MB |
| `PUT /v1/manga/import/<series>/order` with `{"chapters": ["<c>", ...]}` | the whole reading order in one write, the first to be read first |
| `PUT /v1/manga/import/<series>/cover` | a JPEG cover; without one the cover is page 1 of the newest chapter |

In `GET /v1/manga` an imported series is `{"id", "title", "t", "src": "file"}`, still flat. `chapters`, `page` and `cover` answer for it as for any series, in the same shapes, but a page and the cover come back as the JPEG that was sent (`image/jpeg`, with a `Content-Length`; `bits` and `z` are ignored), with no conversion spent. Search never lists it. Only the home that imported a series can read it.

A chapter is listed only when every page from 1 to `pages` is stored, so a device never takes half of one. Send the chapter's facts first, then the pages; each answer carries `done`. The chapter is checked when its last page arrives, and whenever its facts are sent again, so after the pages send the facts once more and repeat that after a few seconds while the answer says `"done": 0` (KV's listing can lag behind a write by up to a minute). Up to 400 chapters a series.

An imported series' chapters are listed with the last to be read first, as MangaDex's are (the newest chapter on top). A chapter's place is its `order` when it has one, else its number `n` read as a number (`"2"` before `"10"`, `"12.5"` between 12 and 13); chapters with neither follow, newest import first. `order` is a whole number from 0 to 1,000,000: a lower one is read earlier. `PUT /v1/manga/import/<series>/<chapter>` with only `{"order": 7}` sets one chapter's (and `{"order": null}` takes it away) without touching anything else; `.../order` sets every listed chapter's to its position in the list, from 1, and forgets the rest. A chapter that has one carries `order` in the list. Either way a reorder is one KV write.

Every page is one KV write, and so is every page deleted. Workers KV's free plan allows 1,000 writes a day for the whole service, about fifty chapters' worth with nothing else going on. When they are used up the answer is `429` with `{"error": "the service's storage writes for today are used up; ..."}` and a `Retry-After`; send the rest after midnight UTC. A delete cut short the same way has already left its tombstone, so the devices drop the series at once; send the delete again later to clear the rest. Pages also count against KV's 1 GB.

**Pictures.** MangaDex's pages are progressive JPEGs, which a small device's decoder refuses, and Cloudflare Images cannot write a baseline one through a Worker's binding. So a page (at most 800 pixels wide) and a cover (256) go out as grey pixels that are drawn as they are:

| Bytes | |
|---|---|
| 0–1 | `PG` |
| 2 | bits per pixel: 4 (sixteen greys), or 2 with `?bits=2` (four greys, rounded, not dithered) |
| 3 | flags; bit 0: the rows are deflated (RFC 1951, no zlib header), asked for with `?z=1` |
| 4–5, 6–7 | width and height, little-endian |
| 8– | the rows, top to bottom; each a whole number of bytes, the left pixel in the high bits, 0 black |

Every answer has a `Content-Length`. An 800 × 1148 page is 459 KB at 4 bits and 230 KB at 2, and about 253 KB and 99 KB deflated. A converted picture is kept at the edge for 30 days, since each conversion counts against Cloudflare Images' allowance (5,000 a month are free). Page files come from MangaDex's @Home network: the server it names is kept for ten minutes and asked for again when a page fails, and every fetch is reported back to the network, as its rules require. Add `[images] binding = "IMAGES"` to `wrangler.toml` (it is there already).

MangaDex asks every client for an honest `User-Agent`. It is `PerchSync/1`; set `MANGA_UA` under `[vars]` in `wrangler.toml` to add a contact address of your own.

### Articles

Publications a home follows, and their posts as text a Perch reads: Substack, or any RSS or Atom feed. A beehiiv publication that has no feed (a feed there is its writer's choice) is followed by its front page: it is kept as a `feed` source whose address is that page, its newest posts are the ones the page lists, and each post's own page is read once, a few a listing. A beehiiv post's link is saved to the reading list like a Substack post's. A device cannot parse a web page and a browser may not ask Substack, so both go through here. These routes fetch from other sites and store what they make, so they belong to the home that owns the shelf; another key gets an empty list and `403` for the rest.

| | |
|---|---|
| `GET /v1/articles` | the sources followed: `{"items":[{"id","kind","title","url","fav","t","lv"}]}` (`lv` only once the logo has changed), or `{"id","del":1,"t"}` for one unfollowed |
| `PUT /v1/articles/<id>` | `{"kind","url","title","fav"}` follows a source; `{"fav":0\|1}` or `{"title"}` alone changes one. `DELETE` unfollows and clears its stored posts |
| `GET /v1/articles/search?q=` | Substack publications: `{"items":[{"id","kind","title","url","by","about","logo"}]}`. An address typed as `q` is looked up and listed first |
| `GET /v1/articles/probe?url=` | what is at an address, as one such item: a Substack publication, a feed, or the feed a page names. A Substack writer's profile (`substack.com/@name`, or `@name` alone) gives the publication they write. A link to one post (`substack.com/@name/p-<n>`, `substack.com/home/post/p-<n>`, `open.substack.com/pub/<name>/p/<slug>`, or the post's own page) gives the publication that post is in. A page that names its feed gives that feed; when the feed it names is gone, its others and the page's own links to feeds are tried (three at most). Medium and DEV pages are read by their feeds' addresses, since Medium refuses its pages to the service and DEV's post pages name no writer's feed: `medium.com/@name` and anything under it gives `medium.com/feed/@name`, `medium.com/<publication>` gives `medium.com/feed/<publication>`, `<name>.medium.com` gives its `/feed`, `dev.to/<name>` gives `dev.to/feed/<name>`. A site that answers `403` for a page is asked for its `/feed` (a Medium publication on a domain of its own). `404` when there is none |
| `GET /v1/articles/<id>/posts` | newest first, up to 25: `{"items":[{"p","title","by","date","words","pics","gate","sub","v"}]}`, `sub` only when there is one, `v` only when the post was made again |
| `GET /v1/articles/<id>/post/<p>/text` | the post as book text |
| `GET /v1/articles/<id>/post/<p>/pics` | its pictures as one pack; `404` when it has none |
| `GET /v1/articles/<id>/post/<p>/avatar` | its writer's picture; `404` when there is none |
| `DELETE /v1/articles/<id>/post/<p>` | takes one post out of a feed's list for good, with its stored text and pictures: the next `posts` leaves it out, though the feed still carries it. `400` for a Substack post, whose list is Substack's own. Unfollowing a feed forgets what was removed from it |

A source's own picture is `GET /v1/articles/<id>/logo`, in the writer's-picture format (48 x 48 grey): a Substack publication's logo, a feed's image, else its site's icon; `404` when it has none. `GET /v1/articles?logos=1` adds each one's address as `logo`, once found, for a browser; the plain list a device reads is unchanged. `GET /v1/reading?logos=1` does the same for a saved post's publication. A logo is looked for as a source is followed, and again every 30 days; `POST /v1/articles/add` names it as `logo` in a source's answer. `lv` in a source's entry is a small number that changes whenever its logo does (absent until the first change): a device that keeps the picture fetches it again when `lv` differs from the one it noted.

**One link.** `POST /v1/articles/add` with `{"url"}` is what a share sheet or a pasted link calls. A link to one Substack post (its own page, `open.substack.com/pub/<name>/p/<slug>`, `substack.com/@name/p-<n>`, `substack.com/home/post/p-<n>`), one beehiiv post, or one post of any site with a feed saves that post to the reading list and answers `{"is":"post", ...its item}`. A post of a site with a feed is found by its address in that feed (www, a closing slash and tracking parameters such as `utm_*` aside; a Medium post by the id its address ends in), so only the posts a feed still carries can be saved, and its `id` is the one its followed copy has. A publication, a writer's profile, a feed, or a site's front page (`/blog/` included) is followed and answers `{"is":"source", ...its item}`. A page inside a site that is in no feed is followed as a section when its path is one part (`dev.to/name`, `/news/`), and otherwise gets `422`: a deeper path, a number, a Medium post's id, or a page file (`.html`, `.php`, `?p=`) is taken for a post the feed no longer carries. A page inside a site that names no feed itself is looked for in its front page's. `PUT /v1/reading/<id>` with `{"url"}` takes the same links. `GET /v1/articles/link?url=` says which a link is without storing anything (`{"is":"post","id","url","title","by","pub","date","gate"}` or `{"is":"source", ...}` as `probe`). `probe` itself is unchanged: a post's link still gives its publication.

**Reading list.** Single posts saved by their links, apart from what is followed.

| | |
|---|---|
| `GET /v1/reading` | `{"items":[{"id","url","title","by","pub","date","added","words","pics","gate","sub","v","t"}]}`, or `{"id","del":1,"t"}` for one removed; `sub` and `v` only when there is one |
| `PUT /v1/reading/<id>` | `{"url"}` saves the post at that address, whose id it must be (so: to put back one that was removed; a new link goes to `add`) |
| `PUT /v1/reading/<id>` with `{"src"}` | saves post `<id>` of the followed source `src`: what a device sends when its reader keeps a post. A feed's post (`f…`) is copied as it stands, and its `url` is the feed's address |
| `DELETE /v1/reading/<id>` | removes it, with its stored text and pictures; remembered for 180 days |
| `GET /v1/reading/<id>/text`, `/pics`, `/avatar` | as a followed post's |
| `GET /v1/reading/<id>/logo` | its publication's picture; `404` when there is none |

`id` is the post's `p`, so a saved post and the same post in a followed publication are one file on a device, `art-<p>.txt`, with one reading place and one set of notes; their text is the same bytes unless the followed source was renamed. `pub` is the publication's name, `added` when it was saved (epoch seconds). Up to 200. Storage: `<hash>:read:<id>` with the facts in its metadata, text `<hash>:readb:<id>`, pack `<hash>:readk:<id>`.

`kind` is `substack` or `feed`. `id` is ten hex digits the service makes from the source's address, so take it from `search` or `probe`; a `PUT` whose id is not its address's is refused. Up to 64 sources. `t` only grows, as with manga, and a removal is remembered for 180 days.

`p` names a post and is unique over every source, because a device keeps a post as the file `art-<p>.txt`, and its reading place and notes go under that name with the ordinary `/v1/pos/art-<p>.txt` and `/v1/notes/art-<p>.txt`: a Substack post is its number (`226821038`), a feed item is `f` and eleven hex digits. `date` is epoch seconds. `pics` is how many pictures the text refers to, at most 24, or `-1` when that is not known before the post is converted (a Substack post older than its publication's newest twenty, or one behind a paywall). `gate` 1 means only the public preview can be had: the text is that preview and closes with a line saying so. `sub`, when present, is the post's subtitle in one line of at most 200 bytes (Substack's own; for a feed, the item's summary when it is short and the item has a fuller body besides). It is only in the list: the converted text does not depend on it. `v`, when present, counts the times a feed's post was converted again by a newer converter and its bytes changed (absent means the first): a device that holds the post under another `v` fetches its text, pictures and writer's picture again, and a reading place in it may be a few lines off. `by` is never an email address: for a post that came by email (Kill the Newsletter) it is the writer the email names, or else the source's title.

**Subscriber-only posts.** No login is stored here. Make an inbox that turns mail into a feed (for example at kill-the-newsletter.com, which gives an address and an Atom feed), subscribe to the publication with that address, and follow the feed.

**The text** is the books' format: `\x02Title\nAuthor\n`, then chapters each opened by a line `\x01<title>`, one paragraph a line, `\x03` toggling italic and `\x04` bold, soft hyphens (U+00AD) at English break points, and only the characters the devices' fonts have. The author line is `<byline> · <publication>`. The first chapter is named after the post; an `h1`, `h2` or `h3` opens the next, and a smaller heading is a bold paragraph. Two marks are the articles' own, each the first byte of its paragraph: `\x05` a quoted paragraph, `\x06` a list item, whose words still open with `• ` or `1. `. A caption is italic and a rule is `* * *`. Buttons, subscribe boxes and embeds are left out.

**The pictures** are the `PI` pack a book's pictures come in: `"PI"`, version 1, bits per pixel 2, count (16 bits), 0 (16 bits); then one 16-byte entry a picture in reading order: anchor (32 bits: the byte offset in the text of the paragraph it comes before, or of its chapter's end), width, height (16 bits each), offset and length of its pixels in the pack (32 bits each); all little-endian. Pixels: rows top to bottom, four a byte, the leftmost in the top two bits, 0 black to 3 white, each row PackBits-compressed on its own. A picture is scaled to fit 416 × 672 (never up) and dithered to four greys; one under 32 pixels is left out.

**The writer's picture** is a `PG` picture, the format of manga pages: `"PG"`, 8 bits a pixel, flags 0, width 48 and height 48 (16 bits each, little-endian), then 2,304 grey bytes, rows top to bottom, 0 black: 2,312 bytes in all. It is the first writer's own picture, cropped square about its middle. A Substack post has one when its writer does; a feed's item has none. It is made once a writer and kept at the edge for 30 days, which costs one Images conversion and no storage write.

Text and pictures come as `application/octet-stream` with a `Content-Length`. **A post is converted once and stored**, since places and anchors are byte offsets and must not move: a feed's items when the feed is first seen to hold them, six a request with the newest first, so a new feed fills in over its first few listings (a feed keeps only its newest; the newest 100 seen are kept here), a Substack post the first time its text or pictures are asked for. The first request for a post's pictures makes the pack and can take several seconds. Each picture is made by a request of its own to this Worker (the `SELF` service binding in `wrangler.toml`; rename it there if you rename the Worker), so no single request does a whole post's work, and each costs one Cloudflare Images conversion, from the same 5,000 a month as manga pages.

Requests to other sites carry the `User-Agent` `PerchSync/1`.

### MCP: an assistant saving articles

`POST /mcp` speaks the Model Context Protocol (Streamable HTTP, protocol versions `2025-06-18`, `2025-03-26` and `2024-11-05`), so an assistant can put the articles it finds on the reading list. Each request is one JSON-RPC message or an array of them; the answer is plain JSON, never a stream, and no session is kept. A notification is answered `202` with no body; `GET` gets `405`. A client gets in one of two ways:

- **OAuth** (what Claude uses): the client is given only `https://<worker>/mcp`. Asked without a token, `/mcp` answers `401` with `WWW-Authenticate: Bearer resource_metadata="https://<worker>/.well-known/oauth-protected-resource/mcp"`, and the client follows that to sign in (below). Its token opens `/mcp` and nothing else, and never carries the home key.
- **The home key**, as everywhere else: `Authorization: Bearer <key>`, or `https://<worker>/mcp?k=<key>` for a client that can only be given an address. That is the whole home key, not a key for the reading list alone, so whoever has the client's settings has the home. Prefer OAuth.

**Connecting Claude.** In Claude, add a custom connector (Settings, Connectors, Add custom connector) with the address `https://<worker>/mcp` and nothing else. Claude opens a Perch page asking whether to connect it to the reading list; in a browser where the Portal is signed in to cloud sync, the key it keeps is used, else paste the home key there. Allow, and Claude has the two tools below. A key that is not the shelf owner's is refused there, since only the owner's home has articles.

**OAuth, in detail** (OAuth 2.1 with PKCE, as the MCP authorization spec asks; `src/oauth.js`):

| Request | What it does |
|---|---|
| `GET /.well-known/oauth-protected-resource` (also `/mcp` after it) | `{resource: "https://<worker>/mcp", authorization_servers: ["https://<worker>"], ...}` (RFC 9728) |
| `GET /.well-known/oauth-authorization-server` | the endpoints below, `code` only, PKCE `S256` only, public clients only (RFC 8414) |
| `POST /oauth/register` | dynamic client registration (RFC 7591): `{redirect_uris, client_name}` gives `201 {client_id, ...}`. A redirect address must be `https` on `claude.ai`, `claude.com` or `anthropic.com` (or a subdomain), or `http` on `localhost`/`127.0.0.1` |
| `GET /oauth/authorize` | the page that asks the person; it checks the client, the redirect address (one the client registered), `response_type=code`, an `S256` challenge and `resource` (absent, or this service). Its answer goes back to the client's address with `code`, `state` and `iss`, or `error=access_denied` |
| `POST /oauth/token` | `grant_type=authorization_code` (with `code`, `redirect_uri`, `client_id`, `code_verifier`) or `refresh_token`; gives `{access_token, token_type: "Bearer", expires_in: 86400, refresh_token, scope: "reading"}`. A code lasts 5 minutes, an access token a day, a refresh token 90 days |

Nothing of it is stored: a client id, a code and a token are each their facts sealed with AES-GCM under the Worker secret `OAUTH_SECRET` (what kind it is, when it expires, the home's hash; never the key). So registering costs no storage write, and a code made at one Cloudflare location is good at another at once. The costs: a single client cannot be disconnected alone (setting a new `OAUTH_SECRET` disconnects every one), and a code can be redeemed more than once within its 5 minutes. Without `OAUTH_SECRET` (32 characters or more) the `/oauth/` routes answer `503` and no token is accepted. A token sent to any route but `/mcp` gets `401`.

Set the secret once, before the first deploy that carries OAuth (any long random string; it is never needed again):

```bash
openssl rand -hex 32 | npx wrangler secret put OAUTH_SECRET
```

For `wrangler dev`, put `OAUTH_SECRET=<a random string>` in `.dev.vars` (ignored by git).

Two tools:

- `save_to_reading_list {url}`: saves one post, exactly as `POST /v1/articles/add` would save it (Substack, beehiiv, or a post still in its site's feed), but never follows anything: a publication's or a site's address is refused with its name. A post whose feed carries only its title is refused too. Saving one already there says so. A refusal is a tool result with `isError: true` and the reason, not a protocol error.
- `list_reading_list {}`: the posts on the list, newest added first, one line each with its publication and address.

Both are the shelf owner's, as the Articles routes are.

A request to another site gives up after 20 seconds (`504`, "that site did not answer in time"), on every Articles route.

### Devices

| Request | Body | Answer |
|---|---|---|
| `PUT /v1/dev/<id>` | a report | `{"stored": true}` |
| `GET /v1/dev` | | `{"items": [...]}`, each with its `id` and the time `t` it was stored |
| `DELETE /v1/dev/<id>` | | `{"removed": true}` |
| `PUT /v1/dev/<id>/name` | `{"name": "Kitchen Sticky"}` | `{"stored": true, "rename": "Kitchen Sticky"}`; `404` for an unknown device |

```json
{"name": "Perch Sticky", "kind": "3.97\u2033 E-paper", "type": "epaper", "fw": "0.9.0", "bat": 58, "charging": 0, "free": 15100000000, "books": [{"f": "walden.txt", "pct": 33}]}
```

**Renaming.** The app (or portal) can rename a device that is asleep: `PUT /v1/dev/<id>/name` stores the name, trimmed, 1 to 32 characters, no control characters, as pending. While it is pending, `GET /v1/dev` shows it as the item's `rename`, and the answer to that device's next report is `{"stored": true, "rename": "<name>"}`. The device saves the name as its own and reports with it from then on; a report that carries the pending name clears it. A device that ignores `rename` keeps its old name, and the rename stays pending.

`<id>` is the device's own stable id (`[A-Za-z0-9_-]`, up to 32 characters). `fw` is the firmware's version (optional, up to 16 characters), `type` is `"lcd"` or `"epaper"`, `bat` a percentage (left out on mains), `free` bytes of book storage, `pct` is -1 for a book never opened. A device sends a report with each shelf check: when it wakes or joins the network, when its library is opened, and about every 15 minutes while it stays awake. The portal uses them to show devices it cannot reach, and shows one as online while its newest report is under 20 minutes old. Each report is one KV write, so a device that never sleeps makes about 96 a day, against the free plan's 1,000 writes a day for the whole service. Up to 16 devices and 400 books each.

### Font packs

The Sticky sets Malayalam books in one of four Malayalam typefaces, and downloads each one once, as a font pack, the first time it is needed.

| Request | Body | Answer |
|---|---|---|
| `GET /v1/fonts/<file>` | | the pack's bytes, `application/octet-stream`, with a `Content-Length`; `404` for a name it does not have |

Latin reading faces the firmware no longer carries are downloaded on first use: `sourceserif`, `newsreader` and `atkinson` (Source Serif 4, Newsreader, Atkinson Hyperlegible), as `.v1.pfp` or `.v2.pfp` (v2 has four text sizes: 22, 24, 28 and 32). For the Malayalam packs, `<file>` is `manjari`, `anek`, `arima` or `notoserif`, as `.v1.pfp`, `.v2.pfp` or `.v3.pfp`, `notoserif` also as `.v4.pfp`, and `manjari`, `anek` and `arima` also as `.v4.pfp` with the four text sizes (newer firmware carries Noto Serif Malayalam itself; v2 draws the regular heavier, so small text has no holes; v3 keeps wide conjuncts such as ജ്ഞ whole; notoserif's v4 adds grey letter edges). Versions are counted per pack, not shared. Older versions stay for a Sticky not yet updated. Only names matching `^[a-z]+\.v[0-9]+\.pfp$` are looked up. A pack never changes under its name (a new build gets `.v2.pfp`), so the answer carries `Cache-Control: private, max-age=31536000, immutable`. The body always has a known length, because the Sticky refuses one that does not.

The packs are built by `make mlfonts` in Perch OS Ink (`build/fonts/*.pfp`; the format is described at the top of its `tools/mlfont.py`) and copied by hand into `portal/fonts/`, with their fonts' licences (SIL OFL 1.1, `portal/fonts/OFL-*.txt`). They are static assets, but `/fonts/*` runs the Worker first (`run_worker_first` in `wrangler.toml`), so they are served only through this route, to a home key.

### The portal page

`GET /` and the page's files are static assets and need no key. `GET /v1/hello` answers `{"perch": "cloud", "shelf": true}` without a key; the page uses it to tell that it is served from the Worker rather than from a device.

## Storage

Workers KV. Positions: one key per book per home, `<hash>:pos:<book>`, with the position in the key's metadata so that listing needs no further reads. Notes: `<hash>:notes:<book>`, a JSON array as the value, written only when a merge changes it. Shelf files: `<hash>:shelf:<file>`, the bytes as the value and `size`, `t`, `title`, `author` in the metadata. Device reports: `<hash>:dev:<id>`. Articles: a source is `<hash>:art:<id>` with its facts in the metadata; a converted post `<hash>:artb:<id>:<p>` (JSON: the text and its picture places) and its pack `<hash>:artk:<id>:<p>`; a feed's list of posts `<hash>:artl:<id>`. A post costs one write when converted and one more for its pack. The free tier allows 1 GB of storage, 1,000 writes and 1,000 list requests a day; a shelf check is one list request. KV is eventually consistent, which is acceptable for reading positions: two devices saving the same book within the same few seconds could briefly disagree.

## Licence

[GNU GPL v3](LICENSE), the same as Perch OS.
