import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";

// OAuth 2.1 + DCR + Google gate on the HTTP transport (enabled by SESSION_SECRET).
const HERE = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(HERE, "..", "dist", "index.js");
const TOKEN = "static-token-0123456789abcdef0123456789abcdef";
const PUBLIC = "https://manuals.example.test";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
async function waitReady(base, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(base + "/health"); if (r.ok) return; } catch (e) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not become ready in time");
}

let child, base, dir;
before(async () => {
  const port = await freePort();
  base = "http://127.0.0.1:" + port;
  dir = mkdtempSync(join(tmpdir(), "lemon-oauth-"));
  child = spawn(process.execPath, [ENTRY, "http"], {
    env: Object.assign({}, process.env, {
      MCP_TRANSPORT: "http", PORT: String(port), MCP_AUTH_TOKEN: TOKEN,
      SESSION_SECRET: "s".repeat(40), PUBLIC_BASE_URL: PUBLIC, OAUTH_STORE: join(dir, "store.json"),
      GOOGLE_WEB_CLIENT_ID: "test-client.apps.googleusercontent.com", GOOGLE_WEB_CLIENT_SECRET: "test-secret",
      GOOGLE_ALLOWED_EMAILS: "owner@example.test", ALLOW_TOKEN_LOGIN: "true",
    }),
    stdio: "ignore",
  });
  await waitReady(base);
});
after(() => { if (child) child.kill("SIGKILL"); if (dir) rmSync(dir, { recursive: true, force: true }); });

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

test("health reports oauth and google enabled", async () => {
  const j = await (await fetch(base + "/health")).json();
  assert.equal(j.oauth, true);
  assert.equal(j.google, true);
});

test("protected-resource and authorization-server metadata", async () => {
  const pr = await (await fetch(base + "/.well-known/oauth-protected-resource")).json();
  assert.equal(pr.resource, PUBLIC + "/mcp");
  assert.deepEqual(pr.authorization_servers, [PUBLIC]);
  const as = await (await fetch(base + "/.well-known/oauth-authorization-server")).json();
  assert.equal(as.issuer, PUBLIC);
  assert.equal(as.registration_endpoint, PUBLIC + "/register");
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
});

test("unauthenticated /mcp returns a resource_metadata challenge", async () => {
  const r = await fetch(base + "/mcp", { method: "POST", headers: MCP_HEADERS, body: LIST_BODY });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") || "", /^Bearer resource_metadata="https:\/\/manuals\.example\.test\/\.well-known\/oauth-protected-resource"/);
});

test("static token still works (header and query)", async () => {
  const r1 = await fetch(base + "/mcp", { method: "POST", headers: { ...MCP_HEADERS, authorization: "Bearer " + TOKEN }, body: LIST_BODY });
  assert.equal(r1.status, 200);
  assert.match(await r1.text(), /search_manuals/);
  const r2 = await fetch(base + "/mcp?token=" + TOKEN, { method: "POST", headers: MCP_HEADERS, body: LIST_BODY });
  assert.equal(r2.status, 200);
});

test("DCR rejects non-allowlisted redirect hosts", async () => {
  const r = await fetch(base + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.test/cb"] }) });
  assert.equal(r.status, 400);
});

test("full flow: DCR -> authorize (Google link + token login) -> token -> /mcp", async () => {
  const redirect = "https://claude.ai/api/mcp/auth_callback";
  const reg = await fetch(base + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "test", redirect_uris: [redirect] }) });
  assert.equal(reg.status, 201);
  const { client_id } = await reg.json();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = { response_type: "code", client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "st1" };
  const page = await fetch(base + "/authorize?" + new URLSearchParams(params));
  assert.equal(page.status, 200);
  const htmlText = await page.text();
  const m = htmlText.match(/href="(\/oauth\/google\/start\?[^"]+)"/);
  assert.ok(m, "Google sign-in link present");
  const g = await fetch(base + m[1].replace(/&amp;/g, "&"), { redirect: "manual" });
  assert.equal(g.status, 302);
  const loc = new URL(g.headers.get("location"));
  assert.equal(loc.host, "accounts.google.com");
  assert.equal(loc.searchParams.get("redirect_uri"), PUBLIC + "/oauth/google/callback");

  const login = await fetch(base + "/authorize", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...params, mode: "token", access_token: TOKEN }) });
  assert.equal(login.status, 302);
  const back = new URL(login.headers.get("location"));
  assert.equal(back.searchParams.get("state"), "st1");
  const tok = await fetch(base + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: redirect, client_id, code_verifier: verifier }) });
  assert.equal(tok.status, 200);
  const { access_token, refresh_token } = await tok.json();
  assert.ok(access_token && refresh_token);
  const r = await fetch(base + "/mcp", { method: "POST", headers: { ...MCP_HEADERS, authorization: "Bearer " + access_token }, body: LIST_BODY });
  assert.equal(r.status, 200);
  const bad = await fetch(base + "/mcp", { method: "POST", headers: { ...MCP_HEADERS, authorization: "Bearer nope" }, body: LIST_BODY });
  assert.equal(bad.status, 401);
});

test("DCR accepts Cursor/Grok Bot and ChatGPT callbacks and still refuses unlisted ones (FD-0396)", async () => {
  for (const uri of ["https://www.cursor.com/agents/mcp/oauth/callback", "https://chatgpt.com/connector/oauth/abc123", "https://chatgpt.com/connector_platform_oauth_redirect", "http://localhost:8787/callback"]) {
    const r = await fetch(base + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "t", redirect_uris: [uri] }) });
    assert.equal(r.status, 201, uri);
  }
  for (const uri of ["http://evil.example/cb", "https://evil.example/cb", "https://chatgpt.com/other"]) {
    const r = await fetch(base + "/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "t", redirect_uris: [uri] }) });
    assert.equal(r.status, 400, uri);
  }
});
