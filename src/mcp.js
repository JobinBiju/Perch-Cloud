// MCP: an assistant (any client that speaks the Model Context Protocol over Streamable HTTP) saves the articles it finds
// to the reading list, and reads the list so it does not offer the same one twice.
//   POST /mcp     one JSON-RPC message (or an array of them); the answer is JSON, never a stream, and no session is kept
// The home key comes as with every route: "Authorization: Bearer <key>", or ?k=<key> for a client that can only be
// given an address. It is the whole home key (shelf, notes, devices too), not a token for the reading list alone.
import { articles, saveLink } from "./articles.js";

const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const CORS = {"access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id", "access-control-expose-headers": "mcp-session-id"};
const out = (body, status = 200, more = {}) => new Response(body === null ? null : JSON.stringify(body), {status, headers: {...(body === null ? {} : {"content-type": "application/json"}), "cache-control": "no-store", ...CORS, ...more}});

const TOOLS = [
  {name: "save_to_reading_list",
   title: "Save to Perch reading list",
   description: "Save one article to the user's Perch reading list, so they can read it later on their Perch e-paper reader. Give the link to a single post, not a site's front page. "
     + "It works for Substack posts, beehiiv posts, and posts of any blog or site with an RSS or Atom feed (Medium, DEV, Ghost, WordPress, Hashnode and others), as long as the post is still in its site's feed, which usually carries only its newest 10 to 20 posts. "
     + "News sites without a feed, older posts, PDFs and pages that are not articles cannot be saved; the answer says why. Saving the same post twice is harmless.",
   inputSchema: {type: "object", properties: {url: {type: "string", description: "The article's own web address (https://...)."}}, required: ["url"], additionalProperties: false},
   annotations: {readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true}},
  {name: "list_reading_list",
   title: "List Perch reading list",
   description: "List the articles already on the user's Perch reading list (title, publication, link, when it was added), newest first. Check it before saving, to avoid offering what is already there.",
   inputSchema: {type: "object", properties: {}, additionalProperties: false},
   annotations: {readOnlyHint: true, openWorldHint: false}},
];

const day = t => t ? new Date(t * 1000).toISOString().slice(0, 10) : "";
const text = (s, isError) => ({content: [{type: "text", text: s}], ...(isError ? {isError: true} : {})});

async function call(name, args, env, home, ctx) {
  if (name === "save_to_reading_list") {
    const url = String((args && args.url) || "").trim();
    if (!url) return text("A url is required.", true);
    const r = await saveLink(env, home, url);
    if (r.error) {
      const why = r.status === 409 ? "The reading list is full; the user has to remove something first."
        : r.status === 429 ? "Busy: " + r.error + ". Try again later."
        : r.status === 403 ? "This key's home does not own the Perch shelf, so it cannot save articles."
        : "Not saved: " + r.error + ". Only Substack and beehiiv posts, and posts still in their site's RSS or Atom feed, can be saved.";
      return text(why, true);
    }
    if (r.is !== "post") return text("Not saved: that link is not one post but a publication or site (" + (r.title || r.url) + "). Give the link to one of its posts. Following a whole publication is done by the user in the Perch Portal.", true);
    return text((r.already ? "Already on the reading list: " : "Saved to the reading list: ") + "\"" + r.title + "\"" + (r.pub ? " from " + r.pub : "") + (r.by ? ", by " + r.by : "") + (r.words ? ", " + r.words + " words" : "") + (r.gate ? ". Only its public preview could be had: it is for paying subscribers" : "") + ".");
  }
  if (name === "list_reading_list") {
    const res = await articles(new Request("https://perch.self/v1/reading"), env, home, new URL("https://perch.self/v1/reading"), ctx), j = await res.json();
    if (res.status !== 200) return text(j.error || "The reading list could not be read.", true);
    const items = (j.items || []).filter(i => !i.del).sort((a, b) => (b.added || 0) - (a.added || 0));
    if (!items.length) return text("The reading list is empty.");
    return text(items.length + " on the reading list:\n" + items.map(i => "- " + i.title + (i.pub ? " (" + i.pub + ")" : "") + " " + i.url + (i.added ? ", added " + day(i.added) : "")).join("\n"));
  }
  return null;
}

async function one(m, env, home, ctx) {
  if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") return {jsonrpc: "2.0", id: m && m.id !== undefined ? m.id : null, error: {code: -32600, message: "invalid request"}};
  if (m.id === undefined) return null;   // a notification (initialized, cancelled): nothing to answer
  const ok = result => ({jsonrpc: "2.0", id: m.id, result}), bad = (code, message) => ({jsonrpc: "2.0", id: m.id, error: {code, message}});
  const p = m.params || {};
  switch (m.method) {
    case "initialize": return ok({protocolVersion: VERSIONS.includes(p.protocolVersion) ? p.protocolVersion : VERSIONS[0], capabilities: {tools: {listChanged: false}}, serverInfo: {name: "perch", title: "Perch", version: "1.0.0"},
      instructions: "Perch is the user's e-paper reader. When you find an article the user would want to read, save its link to the Perch reading list with save_to_reading_list; list_reading_list shows what is already there."});
    case "ping": return ok({});
    case "tools/list": return ok({tools: TOOLS});
    case "tools/call": {
      if (!TOOLS.some(t => t.name === p.name)) return bad(-32602, "unknown tool: " + p.name);
      try { return ok(await call(p.name, p.arguments || {}, env, home, ctx)); } catch (e) { return ok(text("Failed: " + (e.message || "error"), true)); }
    }
    case "resources/list": return ok({resources: []});
    case "prompts/list": return ok({prompts: []});
    default: return bad(-32601, "method not found: " + m.method);
  }
}

export async function mcp(req, env, home, ctx) {
  if (req.method === "OPTIONS") return out(null, 204);
  if (req.method !== "POST") return out({jsonrpc: "2.0", id: null, error: {code: -32000, message: "POST JSON-RPC messages here; this server keeps no stream"}}, 405, {allow: "POST"});
  let body; try { body = await req.json(); } catch (e) { return out({jsonrpc: "2.0", id: null, error: {code: -32700, message: "parse error"}}, 400); }
  if (Array.isArray(body)) {
    if (!body.length || body.length > 20) return out({jsonrpc: "2.0", id: null, error: {code: -32600, message: "invalid request"}}, 400);
    const r = (await Promise.all(body.map(m => one(m, env, home, ctx)))).filter(Boolean);
    return r.length ? out(r) : out(null, 202);
  }
  const r = await one(body, env, home, ctx);
  return r ? out(r) : out(null, 202);
}
