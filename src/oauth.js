// OAuth 2.1 for the MCP endpoint, so an assistant such as Claude can be connected without its address carrying the
// home key. The person approves on a page served from here (the Portal's own origin, where the key is kept in the
// browser), and the assistant gets a token that opens /mcp and nothing else.
//   GET  /.well-known/oauth-protected-resource[/mcp]   which server issues tokens for /mcp (RFC 9728)
//   GET  /.well-known/oauth-authorization-server       this server's endpoints (RFC 8414)
//   POST /oauth/register      a client registers itself (RFC 7591): {redirect_uris, client_name} gives {client_id}
//   GET  /oauth/authorize     the page that asks the person; POST /oauth/authorize is that page's answer
//   POST /oauth/token         a code (with its PKCE verifier) or a refresh token gives an access token
// Nothing here is stored: a client id, a code and a token are each their facts sealed with AES-GCM under the Worker's
// secret OAUTH_SECRET (kind, expiry, the home's hash, never the key itself), so registering costs no storage write and
// a code made in one place is good in another at once. The price: one client cannot be cut off alone (a new secret cuts
// off all), and a code may be redeemed more than once within its five minutes.

const CODE_S = 300, ACCESS_S = 86400, REFRESH_S = 90 * 86400;
const CORS = {"access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-expose-headers": "www-authenticate"};
const json = (body, status = 200, more = {}) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json", "cache-control": "no-store", ...CORS, ...more}});
const oerr = (error, description, status = 400) => json({error, error_description: description}, status);
const now = () => Math.floor(Date.now() / 1000);

// ---- sealing
const b64u = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
let sealKey = null, sealFor = "";
async function keyOf(env) {
  const s = String(env.OAUTH_SECRET || ""); if (s.length < 32) return null;   // no secret, no tokens: never a fallback
  if (sealFor !== s) { sealKey = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", new TextEncoder().encode("perch-oauth\n" + s)), "AES-GCM", false, ["encrypt", "decrypt"]); sealFor = s; }
  return sealKey;
}
async function seal(env, prefix, facts) {
  const k = await keyOf(env), iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({name: "AES-GCM", iv, additionalData: new TextEncoder().encode(prefix)}, k, new TextEncoder().encode(JSON.stringify(facts))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return prefix + b64u(out);
}
// the facts sealed in s, when s is of this kind (its prefix, which is also sealed in), unaltered and not expired; else null
async function open(env, prefix, s) {
  s = String(s || ""); if (!s.startsWith(prefix) || s.length > 4000) return null;
  const k = await keyOf(env); if (!k) return null;
  try {
    const b = unb64u(s.slice(prefix.length)); if (b.length < 29) return null;
    const f = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name: "AES-GCM", iv: b.slice(0, 12), additionalData: new TextEncoder().encode(prefix)}, k, b.slice(12))));
    return f && (!f.e || f.e > now()) ? f : null;
  } catch (e) { return null; }
}
const P = {client: "pcl_", code: "pc_", access: "pk_", refresh: "pr_"};
export const isToken = s => /^p(?:cl|c|k|r)_/.test(String(s || ""));   // a token is never a home key (keys the Portal makes are hex)

// ---- where a client may be sent back to: Claude's own callbacks, or this machine (a desktop or command-line client)
function redirectOk(u) {
  let x; try { x = new URL(u); } catch (e) { return false; }
  if (x.hash || x.username || x.password) return false;
  if (x.protocol === "http:") return /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(x.hostname);
  return x.protocol === "https:" && /^(?:[a-z0-9-]+\.)*(?:claude\.ai|claude\.com|anthropic\.com)$/i.test(x.hostname);
}
const resourceOf = origin => origin + "/mcp";
const resourceOk = (r, origin) => !r || r === origin || r === origin + "/" || r === resourceOf(origin);

// ---- discovery
export const protectedResource = origin => json({resource: resourceOf(origin), authorization_servers: [origin], bearer_methods_supported: ["header"], scopes_supported: ["reading"], resource_name: "Perch"});
const serverMeta = origin => json({issuer: origin, authorization_endpoint: origin + "/oauth/authorize", token_endpoint: origin + "/oauth/token", registration_endpoint: origin + "/oauth/register",
  response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["reading"]});
// the answer /mcp gives without a good token: it names where to start
export const unauthorized = (origin, why) => new Response(JSON.stringify({error: why ? "invalid_token" : "unauthorized", error_description: why || "connect with OAuth, or send the home key"}), {status: 401, headers: {"content-type": "application/json", "cache-control": "no-store", ...CORS,
  "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` + (why ? `, error="invalid_token", error_description="${why}"` : "")}});

// the home an access token opens /mcp for, or null
export async function tokenHome(env, token, origin) {
  const f = await open(env, P.access, token);
  return f && f.k === "a" && f.aud === resourceOf(origin) && /^[0-9a-f]{32}$/.test(f.h) ? f.h : null;
}

async function form(req) {
  const t = req.headers.get("content-type") || "";
  try { if (/json/.test(t)) return await req.json(); return Object.fromEntries(new URLSearchParams(await req.text())); } catch (e) { return {}; }
}
async function s256(v) { return b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)))); }

// what an authorization request asks, checked; {bad} when it cannot be answered by sending the person back
async function request(env, q, origin) {
  const client = await open(env, P.client, q.client_id);
  if (!client || client.k !== "cl") return {bad: "This app is not registered here. Remove the connector and add it again."};
  const redirect = String(q.redirect_uri || "");
  if (!client.u.includes(redirect) || !redirectOk(redirect)) return {bad: "This app asked to be sent back to an address it did not register."};
  if (q.response_type !== "code") return {bad: "This app asked for something other than a code."};
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(String(q.code_challenge || "")) || q.code_challenge_method !== "S256") return {bad: "This app did not send a PKCE challenge (S256)."};
  if (!resourceOk(q.resource, origin)) return {bad: "This app asked for a token for another server."};
  return {client, redirect, challenge: q.code_challenge, state: q.state === undefined ? null : String(q.state).slice(0, 1000)};
}
const back = (redirect, params) => { const u = new URL(redirect); for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) u.searchParams.set(k, v); return u.href; };

// the routes; null for a path that is not this file's. homeOf turns a key into its home's hash, as everywhere else.
export async function oauth(req, env, url, homeOf) {
  const p = url.pathname, origin = url.origin;
  if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") return protectedResource(origin);
  if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/oauth-authorization-server/mcp" || p === "/.well-known/openid-configuration") return serverMeta(origin);
  if (!p.startsWith("/oauth/")) return null;
  if (req.method === "OPTIONS") return new Response(null, {status: 204, headers: CORS});
  if (!await keyOf(env)) return oerr("temporarily_unavailable", "OAuth is not set up on this service (no OAUTH_SECRET)", 503);

  if (p === "/oauth/register") {
    if (req.method !== "POST") return oerr("invalid_request", "POST", 405);
    let b; try { b = await req.json(); } catch (e) { return oerr("invalid_client_metadata", "a JSON body is required"); }
    const uris = Array.isArray(b && b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 5 || !uris.every(redirectOk)) return oerr("invalid_redirect_uri", "redirect_uris must be Claude's callbacks (https on claude.ai, claude.com or anthropic.com) or http on localhost");
    const name = String(b.client_name || "").replace(/[\x00-\x1f]/g, "").slice(0, 60);
    const id = await seal(env, P.client, {k: "cl", u: uris, n: name});
    return json({client_id: id, client_id_issued_at: now(), client_name: name, redirect_uris: uris, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"]}, 201);
  }

  if (p === "/oauth/authorize") {
    if (req.method === "GET") {
      const r = await request(env, Object.fromEntries(url.searchParams), origin);
      return page(r.bad || "");
    }
    if (req.method !== "POST") return oerr("invalid_request", "GET or POST", 405);
    const b = await form(req), r = await request(env, b, origin);
    if (r.bad) return json({error: r.bad}, 400);
    if (b.deny) return json({redirect: back(r.redirect, {error: "access_denied", state: r.state})});
    const key = String(b.key || "").trim();
    if (key.length < 24 || key.length > 128 || isToken(key)) return json({error: "A home key is 24 to 128 characters."}, 400);
    const home = await homeOf(key), owner = await env.PERCH.get("shelf:owner");
    if (owner && owner !== home) return json({error: "This is not the key of the home that owns this Perch's shelf, so it cannot save articles."}, 403);
    const code = await seal(env, P.code, {k: "c", h: home, c: b.client_id, r: r.redirect, x: r.challenge, e: now() + CODE_S});
    return json({redirect: back(r.redirect, {code, state: r.state, iss: origin})});
  }

  if (p === "/oauth/token") {
    if (req.method !== "POST") return oerr("invalid_request", "POST", 405);
    const b = await form(req);
    if (!resourceOk(b.resource, origin)) return oerr("invalid_target", "tokens here are for " + resourceOf(origin));
    let home, client;
    if (b.grant_type === "authorization_code") {
      const c = await open(env, P.code, b.code);
      if (!c || c.k !== "c") return oerr("invalid_grant", "the code is not good, or has expired");
      if (c.c !== b.client_id || c.r !== b.redirect_uri) return oerr("invalid_grant", "the code was given to another client or address");
      if (!b.code_verifier || await s256(String(b.code_verifier)) !== c.x) return oerr("invalid_grant", "the PKCE verifier does not match");
      home = c.h; client = c.c;
    } else if (b.grant_type === "refresh_token") {
      const r = await open(env, P.refresh, b.refresh_token);
      if (!r || r.k !== "r" || (b.client_id && r.c !== b.client_id)) return oerr("invalid_grant", "the refresh token is not good, or has expired");
      home = r.h; client = r.c;
    } else return oerr("unsupported_grant_type", "authorization_code or refresh_token");
    if (!await open(env, P.client, client)) return oerr("invalid_client", "the client is not registered here");
    const aud = resourceOf(origin);
    return json({access_token: await seal(env, P.access, {k: "a", h: home, c: client, aud, e: now() + ACCESS_S}), token_type: "Bearer", expires_in: ACCESS_S,
      refresh_token: await seal(env, P.refresh, {k: "r", h: home, c: client, e: now() + REFRESH_S}), scope: "reading"});
  }
  return json({error: "not found"}, 404);
}

// ---- the page that asks. Nothing from the request is written into it: its script reads the address itself and puts
// what it shows in with textContent, since this page shares its origin (and so the stored key) with the Portal.
function page(bad) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Connect to Perch</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=Literata:opsz,wght@7..72,500;7..72,600&display=swap">
<style>
:root { --bg: #f6f4ef; --card: #fff; --line: #e9e5dc; --edge: #d5cfc3; --text: #1d1b18; --dim: #6b665e; --blue: #2b5d4c; --red: #b42318; --serif: Literata, Georgia, serif; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/22px "Plus Jakarta Sans", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
main { max-width: 440px; margin: 0 auto; padding: 72px 16px 48px; }
.brand { display: flex; align-items: center; gap: 8px; margin-bottom: 40px; } .brand b { font-family: var(--serif); font-size: 21px; font-weight: 600; letter-spacing: -.2px; }
.logo { width: 30px; height: 30px; border-radius: 8px; background: var(--text); display: inline-flex; align-items: center; justify-content: center; }
h1 { font-family: var(--serif); font-weight: 500; font-size: 28px; line-height: 36px; letter-spacing: -.3px; margin: 0 0 12px; }
p { margin: 0 0 16px; } .dim { color: var(--dim); } .s13 { font-size: 13px; line-height: 18px; }
ul { margin: 0 0 24px; padding: 0; list-style: none; border-top: 1px solid var(--line); } li { padding: 12px 0; border-bottom: 1px solid var(--line); }
label { display: block; font-size: 13px; font-weight: 600; margin: 0 0 6px; }
input { width: 100%; height: 40px; padding: 0 12px; border: 1px solid var(--edge); border-radius: 8px; background: var(--card); font: inherit; color: inherit; }
input:focus { outline: 2px solid var(--blue); outline-offset: -1px; }
.row { display: flex; gap: 12px; align-items: center; margin-top: 24px; flex-wrap: wrap; }
.btn { height: 36px; padding: 0 16px; font: inherit; font-size: 14px; font-weight: 500; border-radius: 2px; border: 0; background: var(--text); color: #fff; cursor: pointer; } .btn:hover { background: #000; } .btn:disabled { opacity: .5; cursor: default; }
.link { background: none; border: 0; padding: 0; font: inherit; font-size: 14px; color: var(--text); text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
.msg { color: var(--red); font-size: 13px; line-height: 18px; margin-top: 12px; min-height: 18px; }
[hidden] { display: none !important; }
</style></head><body><main>
<div class="brand"><span class="logo"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 7h.01"/><path d="M3.4 18H12a8 8 0 0 0 8-8V7a4 4 0 0 0-7.28-2.3L2 20"/><path d="m20 7 2 .5-2 .5"/><path d="M10 18v3"/><path d="M14 17.75V21"/><path d="M7 18a6 6 0 0 0 3.84-10.61"/></svg></span><b>Perch</b></div>
<section id="ask"${bad ? " hidden" : ""}>
<h1>Connect <span id="who">an assistant</span> to your reading list?</h1>
<p class="dim">It will be able to:</p>
<ul><li>Save articles it finds to your Perch reading list</li><li>See what is already on the list</li></ul>
<p class="dim s13">It cannot see your books, notes or devices, and it never learns your home key. You will be sent back to <b id="host"></b>.</p>
<div id="keybox" hidden><label for="key">Home key</label><input id="key" type="password" autocomplete="off" spellcheck="false" placeholder="The key from the Portal’s cloud sync"></div>
<p id="known" class="dim s13" hidden>Using the home key saved in this browser.</p>
<div class="row"><button class="btn" id="allow">Allow</button><button class="link" id="deny">Cancel</button></div>
<div class="msg" id="msg" role="alert"></div>
</section>
<section id="bad"${bad ? "" : " hidden"}><h1>This connection cannot go on</h1><p class="dim" id="why"></p></section>
</main><script>
(() => {
  const $ = id => document.getElementById(id), q = Object.fromEntries(new URLSearchParams(location.search));
  $("why").textContent = ${JSON.stringify(bad)};
  if (${JSON.stringify(!!bad)}) return;
  try { $("host").textContent = new URL(q.redirect_uri).host; } catch (e) {}
  let key = ""; try { key = (JSON.parse(localStorage.getItem("perch") || "{}").key || ""); } catch (e) {}
  if (key) $("known").hidden = false; else $("keybox").hidden = false;
  const send = async extra => {
    $("allow").disabled = true; $("msg").textContent = "";
    try {
      const r = await fetch("/oauth/authorize", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({...q, ...extra})}), j = await r.json();
      if (j.redirect) { location.href = j.redirect; return; }
      $("msg").textContent = j.error || "That did not work.";
    } catch (e) { $("msg").textContent = "Perch did not answer. Try again."; }
    $("allow").disabled = false;
  };
  $("allow").onclick = () => { const k = key || $("key").value.trim(); if (k.length < 24) { $("msg").textContent = "A home key is 24 to 128 characters."; return; } send({key: k}); };
  $("deny").onclick = () => send({deny: 1});
  $("key").onkeydown = e => { if (e.key === "Enter") $("allow").click(); };
})();
</script></body></html>`;
  return new Response(html, {status: bad ? 400 : 200, headers: {"content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "content-security-policy": "frame-ancestors 'none'", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff"}});
}
