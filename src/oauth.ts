// OAuth 2.1 authorization server (DCR + PKCE S256) with a Google sign-in gate for the HTTP transport.
// Ported from the mcp-ssh server on shell.nlma.io. Zero extra deps (node stdlib + global fetch).
//
// Enabled when SESSION_SECRET (>=32 chars) is set. Otherwise the server keeps the legacy
// static-token-only behaviour, so local/dev runs and tests are unaffected.
//
// Auth on /mcp: static MCP_AUTH_TOKEN (Bearer or ?token=, legacy clients) OR an OAuth access token.
// Human sign-in at /authorize: Google (GOOGLE_ALLOWED_EMAILS only) or, if ALLOW_TOKEN_LOGIN=true,
// the MCP_AUTH_TOKEN as break-glass.
import type { IncomingMessage, ServerResponse } from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as net from "node:net";
import { redirectUriMatches, resolveAllowedRedirects } from "./redirects.js";

type Dict<T> = Record<string, T>;
interface ClientRec { client_id: string; client_name: string; redirect_uris: string[]; token_endpoint_auth_method: string; created: number; secret_hash?: string }
interface TokRec { client_id: string; sub: string; scope: string; exp: number }
interface Store { clients: Dict<ClientRec>; refresh: Dict<TokRec>; access: Dict<TokRec> }
type Params = Record<string, string>;

export interface OAuthGate {
  enabled: boolean;
  google: boolean;
  /** Handles OAuth/metadata routes. Returns true when the request was handled. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  /** True when `bearer` is a live OAuth access token issued by this server. */
  validAccessToken(bearer: string): boolean;
  /** WWW-Authenticate value for 401s on /mcp. */
  challenge(): string;
  summary(): string;
}

export function createOAuthGate(env: NodeJS.ProcessEnv = process.env): OAuthGate {
  const SESSION_SECRET = env.SESSION_SECRET || "";
  const ENABLED = SESSION_SECRET.length >= 32;
  const BASE = (env.PUBLIC_BASE_URL || "https://manuals.nlma.io").replace(/\/$/, "");
  const TOKEN = env.MCP_AUTH_TOKEN || "";
  const STORE_PATH = env.OAUTH_STORE || "/data/oauth-store.json";
  const G_ID = env.GOOGLE_WEB_CLIENT_ID || "";
  const G_SECRET = env.GOOGLE_WEB_CLIENT_SECRET || "";
  const G_REDIRECT = BASE + "/oauth/google/callback";
  const G_ALLOWED = new Set((env.GOOGLE_ALLOWED_EMAILS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  // Token login on the sign-in page is the break-glass path; it needs a strong token.
  const ALLOW_TOKEN_LOGIN = (env.ALLOW_TOKEN_LOGIN || "false").toLowerCase() === "true" && TOKEN.length >= 32;
  const REDIRECT_HOSTS = new Set((env.OAUTH_REDIRECT_HOSTS || "claude.ai,claude.com,localhost,127.0.0.1").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const SCOPE = "manuals";
  const GOOGLE_ENABLED = ENABLED && Boolean(G_ID && G_SECRET) && G_ALLOWED.size > 0;
  if (ENABLED && G_ID && G_SECRET && G_ALLOWED.size === 0) console.error("OAuth: GOOGLE_ALLOWED_EMAILS is empty, Google sign-in disabled");

  const ACCESS_TTL = 3600 * 1000;
  const REFRESH_TTL = 30 * 24 * 3600 * 1000;
  const CODE_TTL = 5 * 60 * 1000;
  const COOKIE_TTL = 15 * 60 * 1000;
  const MAX_CLIENTS = 200;
  const SESS_COOKIE = "manuals_authed";
  const NONCE_COOKIE = "manuals_oauth_nonce";

  // ---------- helpers ----------
  const sha = (s: unknown) => crypto.createHash("sha256").update(String(s)).digest("hex");
  const rand = (n = 32) => crypto.randomBytes(n).toString("base64url");
  const now = () => Date.now();
  function safeEq(a: string, b: string) {
    const x = Buffer.from(sha(a)), y = Buffer.from(sha(b));
    return crypto.timingSafeEqual(x, y) && String(a).length === String(b).length;
  }
  const esc = (s: unknown) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
  function parseCookies(req: IncomingMessage) {
    const out: Dict<string> = {};
    for (const part of (req.headers.cookie || "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* malformed */ } }
    }
    return out;
  }
  function sign(obj: object) {
    const body = Buffer.from(JSON.stringify(obj)).toString("base64url");
    return body + "." + crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
  }
  function unsign(v: unknown): any {
    if (!v || typeof v !== "string") return null;
    const i = v.lastIndexOf(".");
    if (i < 0) return null;
    const body = v.slice(0, i), sig = v.slice(i + 1);
    const want = crypto.createHmac("sha256", SESSION_SECRET).update(body).digest("base64url");
    if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
    try { const o = JSON.parse(Buffer.from(body, "base64url").toString()); return o.exp > now() ? o : null; } catch { return null; }
  }
  function json(res: ServerResponse, code: number, obj: unknown, headers: Dict<string> = {}) {
    res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", ...headers });
    res.end(JSON.stringify(obj));
  }
  function html(res: ServerResponse, code: number, body: string, headers: Dict<string | string[]> = {}) {
    res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'", ...headers });
    res.end(body);
  }
  function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
    const pre = (req as any).body;
    if (pre !== undefined && pre !== null && typeof pre === "object" && Object.keys(pre).length) return Promise.resolve(JSON.stringify(pre));
    if (typeof pre === "string") return Promise.resolve(pre);
    return new Promise((resolve, reject) => {
      let size = 0; const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => { size += c.length; if (size > limit) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }
  async function readForm(req: IncomingMessage): Promise<Dict<string>> {
    const raw = await readBody(req);
    const ct = String(req.headers["content-type"] || "").toLowerCase();
    if (ct.includes("application/json")) { try { return JSON.parse(raw); } catch { return {}; } }
    return Object.fromEntries(new URLSearchParams(raw));
  }
  const cookieAttrs = (maxAgeSec: number, p = "/") => `; Path=${p}; Max-Age=${maxAgeSec}; HttpOnly; Secure; SameSite=Lax`;

  // ---------- persistent store (clients + hashed tokens) ----------
  const dict = <T>(o: unknown): Dict<T> => Object.assign(Object.create(null), o && typeof o === "object" ? o : {});
  let store: Store = { clients: dict(null), refresh: dict(null), access: dict(null) };
  if (ENABLED) {
    try { const d = JSON.parse(fs.readFileSync(STORE_PATH, "utf8")); store = { clients: dict(d.clients), refresh: dict(d.refresh), access: dict(d.access) }; } catch { /* first boot */ }
  }
  const getClient = (id: unknown) => (typeof id === "string" && Object.hasOwn(store.clients, id) ? store.clients[id] : null);
  function saveStore() {
    const t = now();
    for (const [k, v] of Object.entries(store.access)) if (v.exp < t) delete store.access[k];
    for (const [k, v] of Object.entries(store.refresh)) if (v.exp < t) delete store.refresh[k];
    const live = new Set([...Object.values(store.access), ...Object.values(store.refresh)].map((v) => v.client_id));
    for (const [id, c] of Object.entries(store.clients)) if (!live.has(id) && t - c.created > 24 * 3600 * 1000) delete store.clients[id];
    try {
      fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
      const tmp = STORE_PATH + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(store), { mode: 0o600 });
      fs.renameSync(tmp, STORE_PATH);
    } catch (e) { console.error("OAuth: could not persist store:", (e as Error).message); }
  }
  const codes = new Map<string, { client_id: string; redirect_uri: string; challenge: string; scope: string; exp: number; sub: string }>();
  const googleStates = new Map<string, { nonce: string; ret: string; exp: number }>();
  const tokenFailures = new Map<string, { n: number; start: number }>();
  const registerHits = new Map<string, { n: number; start: number }>();
  const isTrustedProxy = (a: string) => /^(127\.|::1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
  function v6Prefix64(ip: string) {
    const [head, tail = ""] = ip.split("::");
    const h = head ? head.split(":") : [], tl = ip.includes("::") ? (tail ? tail.split(":") : []) : [];
    const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - tl.length)).fill("0"), ...tl] : h;
    return full.slice(0, 4).map((x) => parseInt(x || "0", 16).toString(16)).join(":") + "::/64";
  }
  const clientIp = (req: IncomingMessage) => {
    const peer = String(req.socket.remoteAddress || "?").replace(/^::ffff:/, "");
    const fwd = String(req.headers["x-real-ip"] || "").trim().replace(/^::ffff:/, "");
    const ip = isTrustedProxy(peer) && net.isIP(fwd) ? fwd : peer;
    return net.isIPv6(ip) ? v6Prefix64(ip.split("%")[0]) : ip;
  };
  const SOFT_CAP = 10000, HARD_CAP = 20000;
  const lastSweep = new WeakMap<object, number>();
  function bump(map: Map<string, { n: number; start: number }>, key: string, windowMs: number, t: number) {
    let e = map.get(key);
    if (!e || t - e.start >= windowMs) { e = { n: 0, start: t }; map.delete(key); }
    e.n++; map.set(key, e);
    if (map.size > SOFT_CAP && t - (lastSweep.get(map) || 0) > 60000) {
      lastSweep.set(map, t);
      for (const [k, v] of map) if (t - v.start >= windowMs) map.delete(k);
    }
    while (map.size > HARD_CAP) map.delete(map.keys().next().value as string);
    return e.n;
  }
  const recent = (map: Map<string, { n: number; start: number }>, key: string, windowMs: number, t: number) => { const e = map.get(key); return e && t - e.start < windowMs ? e.n : 0; };

  function issueTokens(client_id: string, sub: string, scope: string) {
    const access = rand(32), refresh = rand(32);
    store.access[sha(access)] = { client_id, sub, scope, exp: now() + ACCESS_TTL };
    store.refresh[sha(refresh)] = { client_id, sub, scope, exp: now() + REFRESH_TTL };
    saveStore();
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL / 1000, refresh_token: refresh, scope };
  }

  // ---------- validation ----------
  // Documented AI-client callbacks (Claude, loopback, Cursor/Grok Bot, ChatGPT) + MCP_ALLOWED_REDIRECTS /
  // MCP_EXTRA_REDIRECTS (see redirects.ts). The legacy OAUTH_REDIRECT_HOSTS list is still honoured and unioned.
  const REDIRECT_PATTERNS = resolveAllowedRedirects(env);
  function validRedirect(u: string) {
    try {
      const x = new URL(u);
      if (x.hash) return false;
      const host = x.hostname.toLowerCase();
      const loopback = host === "localhost" || host === "127.0.0.1";
      if (REDIRECT_PATTERNS === null) return x.protocol === "https:" || (loopback && x.protocol === "http:"); // MCP_ALLOWED_REDIRECTS=any
      if (redirectUriMatches(u, REDIRECT_PATTERNS)) return true;
      if (loopback) return REDIRECT_HOSTS.has(host) && (x.protocol === "http:" || x.protocol === "https:");
      return x.protocol === "https:" && REDIRECT_HOSTS.has(host);
    } catch { return false; }
  }
  function authParams(src: Dict<unknown>): Params {
    const p: Params = {};
    for (const k of ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"]) p[k] = src[k] == null ? "" : String(src[k]);
    return p;
  }
  function checkAuthParams(p: Params) {
    const c = getClient(p.client_id);
    if (!c) return "unknown client_id";
    if (!c.redirect_uris.includes(p.redirect_uri)) return "redirect_uri not registered for this client";
    if (p.response_type !== "code") return "response_type must be code";
    if (!p.code_challenge || p.code_challenge_method !== "S256") return "PKCE S256 required";
    return null;
  }
  function safeReturn(r: string) {
    if (typeof r !== "string" || !r.startsWith("/authorize?") || r.startsWith("//") || r.includes("\\")) return null;
    try { const u = new URL(r, BASE); return u.origin === BASE ? u.pathname + u.search : null; } catch { return null; }
  }

  // ---------- pages ----------
  const PAGE = (title: string, inner: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:16px system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
.card{background:#1e293b;padding:28px 32px;border-radius:12px;max-width:420px;width:100%;box-shadow:0 10px 30px #0006}
h1{font-size:20px;margin:0 0 6px}p{color:#94a3b8;font-size:14px}a.btn,button{display:block;width:100%;box-sizing:border-box;text-align:center;padding:12px;border-radius:8px;border:0;font-size:16px;cursor:pointer;text-decoration:none;margin-top:12px}
a.btn{background:#fff;color:#111}button{background:#2563eb;color:#fff}button.deny{background:#475569}
input{width:100%;box-sizing:border-box;padding:11px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#e2e8f0;font-size:16px;margin-top:8px}
.err{color:#fca5a5}hr{border:0;border-top:1px solid #334155;margin:20px 0}code{color:#cbd5e1}</style></head><body><div class="card">${inner}</div></body></html>`;
  const hidden = (p: Params) => Object.entries(p).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join("");

  function renderLogin(res: ServerResponse, p: Params, err?: string) {
    const ret = "/authorize?" + new URLSearchParams(p).toString();
    const client = getClient(p.client_id);
    const g = GOOGLE_ENABLED ? `<a class="btn" href="/oauth/google/start?return=${encodeURIComponent(ret)}">Sign in with Google</a>` : "";
    const t = ALLOW_TOKEN_LOGIN ? `${GOOGLE_ENABLED ? "<hr><p>Or use the server access token:</p>" : "<p>Enter the server access token:</p>"}
<form method="post" action="/authorize">${hidden(p)}
<input type="hidden" name="mode" value="token"><input type="password" name="access_token" autocomplete="off" placeholder="Access token" required><button type="submit">Sign in</button></form>` : "";
    const none = !g && !t ? `<p class="err">No sign-in method is configured on this server.</p>` : "";
    html(res, err ? 401 : 200, PAGE("Service manuals sign-in", `<h1>Service manuals</h1><p><b>${esc(client ? client.client_name || "An app" : "An app")}</b> wants to use the NLMA service-manuals server.</p>${err ? `<p class="err">${esc(err)}</p>` : ""}${g}${t}${none}`));
  }
  function renderConsent(res: ServerResponse, p: Params, sess: { sub: string }) {
    const client = getClient(p.client_id) as ClientRec;
    const csrf = sign({ t: "csrf", sub: sess.sub, cid: p.client_id, ru: p.redirect_uri, cc: p.code_challenge, exp: now() + COOKIE_TTL });
    const host = (() => { try { return new URL(p.redirect_uri).host; } catch { return "?"; } })();
    html(res, 200, PAGE("Approve service-manuals access", `<h1>Approve access?</h1>
<p>Signed in as <code>${esc(sess.sub)}</code>.</p><p><b>${esc(client.client_name || "An app")}</b> (redirects to <code>${esc(host)}</code>) will be able to search and read service manuals through this server.</p>
<form method="post" action="/authorize">${hidden(p)}
<input type="hidden" name="mode" value="consent"><input type="hidden" name="csrf" value="${esc(csrf)}">
<button type="submit" name="decision" value="approve">Approve</button><button class="deny" type="submit" name="decision" value="deny">Deny</button></form>`));
  }
  function redirectWithCode(res: ServerResponse, p: Params, sub: string) {
    const code = rand(32);
    codes.set(code, { client_id: p.client_id, redirect_uri: p.redirect_uri, challenge: p.code_challenge, scope: p.scope || SCOPE, exp: now() + CODE_TTL, sub });
    const u = new URL(p.redirect_uri);
    u.searchParams.set("code", code);
    if (p.state) u.searchParams.set("state", p.state);
    res.writeHead(302, { Location: u.toString(), "Cache-Control": "no-store", "Set-Cookie": SESS_COOKIE + "=" + cookieAttrs(0) });
    res.end();
  }

  // ---------- OAuth handlers ----------
  const metadataAS = () => ({ issuer: BASE, authorization_endpoint: BASE + "/authorize", token_endpoint: BASE + "/token", registration_endpoint: BASE + "/register",
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"], scopes_supported: [SCOPE] });
  const metadataPR = () => ({ resource: BASE + "/mcp", authorization_servers: [BASE], scopes_supported: [SCOPE], bearer_methods_supported: ["header"] });

  async function handleRegister(req: IncomingMessage, res: ServerResponse) {
    const ip = clientIp(req), t0 = now();
    if (recent(registerHits, ip, 3600 * 1000, t0) >= 20) return json(res, 429, { error: "too_many_requests" }, { "Retry-After": "3600" });
    bump(registerHits, ip, 3600 * 1000, t0);
    if (Object.keys(store.clients).length >= MAX_CLIENTS) {
      saveStore();
      if (Object.keys(store.clients).length >= MAX_CLIENTS) return json(res, 503, { error: "temporarily_unavailable", error_description: "client registry full" });
    }
    let b: any; try { b = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: "invalid_client_metadata", error_description: "bad JSON" }); }
    const uris: string[] = Array.isArray(b?.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || !uris.every(validRedirect)) return json(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris must be https on an allowed host" });
    const method = ["none", "client_secret_post", "client_secret_basic"].includes(b.token_endpoint_auth_method) ? b.token_endpoint_auth_method : "none";
    const client_id = rand(18);
    const rec: ClientRec = { client_id, client_name: String(b.client_name || "").slice(0, 100), redirect_uris: uris, token_endpoint_auth_method: method, created: now() };
    const out: any = { ...rec, client_id_issued_at: Math.floor(rec.created / 1000), grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
    delete out.created;
    if (method !== "none") { const secret = rand(32); rec.secret_hash = sha(secret); out.client_secret = secret; out.client_secret_expires_at = 0; }
    store.clients[client_id] = rec; saveStore();
    console.error(`oauth register client=${client_id} name=${JSON.stringify(rec.client_name)} redirects=${uris.join(",")}`);
    json(res, 201, out);
  }

  async function handleAuthorize(req: IncomingMessage, res: ServerResponse, url: URL) {
    const sess = unsign(parseCookies(req)[SESS_COOKIE]);
    if (req.method === "GET") {
      const p = authParams(Object.fromEntries(url.searchParams));
      const err = checkAuthParams(p);
      if (err) return html(res, 400, PAGE("Invalid request", `<h1>Invalid sign-in request</h1><p class="err">${esc(err)}</p>`));
      return sess && sess.t === "sess" ? renderConsent(res, p, sess) : renderLogin(res, p);
    }
    if (req.method !== "POST") { res.writeHead(405); return res.end(); }
    const f = await readForm(req);
    const p = authParams(f);
    const err = checkAuthParams(p);
    if (err) return html(res, 400, PAGE("Invalid request", `<h1>Invalid sign-in request</h1><p class="err">${esc(err)}</p>`));
    if (f.mode === "token") {
      if (!ALLOW_TOKEN_LOGIN) return renderLogin(res, p, "Token sign-in is disabled.");
      const ip = clientIp(req), t = now();
      if (recent(tokenFailures, ip, 15 * 60 * 1000, t) >= 10) { console.error(`oauth token-login THROTTLED ip=${ip}`); return renderLogin(res, p, "Too many failed attempts from your network. Try again in 15 minutes."); }
      if (!safeEq(String(f.access_token || ""), TOKEN)) {
        const n = bump(tokenFailures, ip, 15 * 60 * 1000, t);
        console.error(`oauth token-login FAILED ip=${ip} recent=${n}`);
        return renderLogin(res, p, "Wrong access token.");
      }
      console.error(`oauth token-login ok client=${p.client_id}`);
      return redirectWithCode(res, p, "token-holder");
    }
    if (f.mode === "consent") {
      const c = unsign(String(f.csrf || ""));
      if (!sess || sess.t !== "sess" || !c || c.t !== "csrf" || c.sub !== sess.sub || c.cid !== p.client_id || c.ru !== p.redirect_uri || c.cc !== p.code_challenge)
        return renderLogin(res, p, "Session expired. Sign in again.");
      if (f.decision !== "approve") {
        const u = new URL(p.redirect_uri); u.searchParams.set("error", "access_denied"); if (p.state) u.searchParams.set("state", p.state);
        res.writeHead(302, { Location: u.toString() }); return res.end();
      }
      console.error(`oauth consent ok sub=${sess.sub} client=${p.client_id}`);
      return redirectWithCode(res, p, sess.sub);
    }
    html(res, 400, PAGE("Invalid request", `<h1>Invalid sign-in request</h1>`));
  }

  function clientAuth(req: IncomingMessage, f: Dict<string>) {
    let id = f.client_id ? String(f.client_id) : "", secret = f.client_secret ? String(f.client_secret) : "";
    const h = req.headers.authorization || "";
    if (h.startsWith("Basic ")) {
      const d = Buffer.from(h.slice(6), "base64").toString(); const i = d.indexOf(":");
      if (i > 0) { try { id = decodeURIComponent(d.slice(0, i)); secret = decodeURIComponent(d.slice(i + 1)); } catch { return null; } }
    }
    const c = getClient(id);
    if (!c) return null;
    if (c.token_endpoint_auth_method !== "none" && (!secret || !c.secret_hash || !safeEq(sha(secret), c.secret_hash))) return null;
    return c;
  }
  async function handleToken(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST") { res.writeHead(405); return res.end(); }
    const f = await readForm(req);
    const c = clientAuth(req, f);
    if (!c) return json(res, 401, { error: "invalid_client" });
    if (f.grant_type === "authorization_code") {
      const rec = codes.get(String(f.code || "")); codes.delete(String(f.code || ""));
      if (!rec || rec.exp < now() || rec.client_id !== c.client_id || rec.redirect_uri !== String(f.redirect_uri || "")) return json(res, 400, { error: "invalid_grant" });
      const v = String(f.code_verifier || "");
      if (!v || crypto.createHash("sha256").update(v).digest("base64url") !== rec.challenge) return json(res, 400, { error: "invalid_grant", error_description: "PKCE failed" });
      console.error(`oauth token issued (code) client=${c.client_id} sub=${rec.sub}`);
      return json(res, 200, issueTokens(c.client_id, rec.sub, rec.scope));
    }
    if (f.grant_type === "refresh_token") {
      const k = sha(String(f.refresh_token || "")); const r = store.refresh[k];
      if (!r || r.exp < now() || r.client_id !== c.client_id) return json(res, 400, { error: "invalid_grant" });
      delete store.refresh[k];
      return json(res, 200, issueTokens(c.client_id, r.sub, r.scope));
    }
    json(res, 400, { error: "unsupported_grant_type" });
  }

  // ---------- Google gate ----------
  function googleStart(_req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!GOOGLE_ENABLED) { res.writeHead(404); return res.end(); }
    const ret = safeReturn(url.searchParams.get("return") || "");
    if (!ret) return html(res, 400, PAGE("Invalid request", `<h1>Invalid sign-in request</h1>`));
    const t = now(); for (const [k, v] of googleStates) if (v.exp < t) googleStates.delete(k);
    const state = rand(24), nonce = rand(24);
    googleStates.set(state, { nonce, ret, exp: t + 5 * 60 * 1000 });
    const g = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    g.search = new URLSearchParams({ client_id: G_ID, redirect_uri: G_REDIRECT, response_type: "code", scope: "openid email", access_type: "online", prompt: "select_account", state }).toString();
    res.writeHead(302, { Location: g.toString(), "Set-Cookie": NONCE_COOKIE + "=" + nonce + cookieAttrs(300, "/oauth/google") });
    res.end();
  }
  async function googleCallback(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (!GOOGLE_ENABLED) { res.writeHead(404); return res.end(); }
    const st = googleStates.get(url.searchParams.get("state") || ""); googleStates.delete(url.searchParams.get("state") || "");
    const nonce = parseCookies(req)[NONCE_COOKIE] || "";
    const clear = NONCE_COOKIE + "=" + cookieAttrs(0, "/oauth/google");
    if (!st || st.exp < now() || !nonce || !safeEq(nonce, st.nonce)) return html(res, 400, PAGE("Sign-in failed", `<h1>Sign-in expired</h1><p>Start again from your app.</p>`), { "Set-Cookie": clear });
    const code = url.searchParams.get("code");
    if (!code) return html(res, 400, PAGE("Sign-in failed", `<h1>Sign-in cancelled</h1>`), { "Set-Cookie": clear });
    let email = "";
    try {
      const tr = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: G_ID, client_secret: G_SECRET, redirect_uri: G_REDIRECT, grant_type: "authorization_code" }) });
      const tj: any = await tr.json();
      if (!tr.ok || !tj.access_token) throw new Error("token exchange " + tr.status + " " + String(tj.error || ""));
      const ur = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: "Bearer " + tj.access_token } });
      const uj: any = await ur.json();
      if (!ur.ok || !(uj.email_verified === true || uj.email_verified === "true")) throw new Error("userinfo " + ur.status + " unverified");
      email = String(uj.email || "").toLowerCase();
    } catch (e) {
      console.error("oauth google callback error:", (e as Error).message);
      return html(res, 502, PAGE("Sign-in failed", `<h1>Google sign-in failed</h1><p>Try again.</p>`), { "Set-Cookie": clear });
    }
    if (!G_ALLOWED.has(email)) {
      console.error(`oauth google login DENIED email=${email}`);
      return html(res, 403, PAGE("Not authorized", `<h1>Not authorized</h1><p><code>${esc(email)}</code> is not allowed on this server.</p>`), { "Set-Cookie": clear });
    }
    console.error(`oauth google login ok email=${email}`);
    const sess = sign({ t: "sess", sub: email, exp: now() + COOKIE_TTL });
    res.writeHead(303, { Location: st.ret, "Cache-Control": "no-store", "Set-Cookie": [clear, SESS_COOKIE + "=" + sess + cookieAttrs(COOKIE_TTL / 1000)] });
    res.end();
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (!ENABLED) return false;
    const url = new URL(req.url || "/", BASE);
    const p = url.pathname;
    if (p.startsWith("/.well-known/") && req.method === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, OPTIONS" }); res.end(); return true;
    }
    if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") { json(res, 200, metadataPR()); return true; }
    if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/oauth-authorization-server/mcp" || p === "/.well-known/openid-configuration") { json(res, 200, metadataAS()); return true; }
    if (p === "/register" && req.method === "POST") { await handleRegister(req, res); return true; }
    if (p === "/authorize") { await handleAuthorize(req, res, url); return true; }
    if (p === "/token") { await handleToken(req, res); return true; }
    if (p === "/oauth/google/start") { googleStart(req, res, url); return true; }
    if (p === "/oauth/google/callback") { await googleCallback(req, res, url); return true; }
    return false;
  }

  return {
    enabled: ENABLED,
    google: GOOGLE_ENABLED,
    handle,
    validAccessToken(bearer: string) {
      if (!ENABLED || !bearer) return false;
      const a = store.access[sha(bearer)];
      return Boolean(a && a.exp > now());
    },
    challenge() {
      return ENABLED ? `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"` : 'Bearer realm="mcp-charm", error="invalid_token"';
    },
    summary() {
      return ENABLED ? `oauth=on base=${BASE} google=${GOOGLE_ENABLED} token_login=${ALLOW_TOKEN_LOGIN} clients=${Object.keys(store.clients).length}` : "oauth=off (set SESSION_SECRET to enable)";
    },
  };
}
