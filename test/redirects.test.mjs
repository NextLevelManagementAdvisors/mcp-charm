import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultRedirects, redirectUriMatches, resolveAllowedRedirects } from "../dist/redirects.js";

const DEFAULTS = resolveAllowedRedirects({});
const ALLOWED = [
  "https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback",
  "http://localhost:8787/callback", "http://127.0.0.1:54321/callback", "http://localhost/cb",
  "https://www.cursor.com/agents/mcp/oauth/callback", "https://cursor.com/agents/mcp/oauth/callback",
  "https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/abc123",
];
const REJECTED = [
  "http://evil.example/cb", "https://evil.example/api/mcp/auth_callback", "https://claude.ai.evil.com/api/mcp/auth_callback",
  "https://claude.ai/other/path", "http://localhost@evil.com/cb", "https://chatgpt.com/connector/oauth/../x",
  "https://chatgpt.com/connector/oauth/%2e%2e/x", "https://chatgpt.com/other", "https://chatgpt.com.evil.example/connector/oauth/x",
  "https://www.cursor.com/agents/mcp/oauth/callback#frag", "http://www.cursor.com/agents/mcp/oauth/callback",
  "javascript:alert(1)", "file:///etc/passwd", "cursor://anysphere.cursor-retrieval/oauth/user-x/callback", "",
];

for (const u of ALLOWED) test("allows " + u, () => assert.equal(redirectUriMatches(u, DEFAULTS), true));
for (const u of REJECTED) test("rejects " + JSON.stringify(u), () => assert.equal(redirectUriMatches(u, DEFAULTS), false));

test("env overrides", () => {
  assert.equal(resolveAllowedRedirects({ MCP_ALLOWED_REDIRECTS: "any" }), null);
  assert.deepEqual(resolveAllowedRedirects({ MCP_ALLOWED_REDIRECTS: "https://a.example/cb, https://b.example/cb" }), ["https://a.example/cb", "https://b.example/cb"]);
  const extra = resolveAllowedRedirects({ MCP_EXTRA_REDIRECTS: "https://new.example/cb,http://localhost:*" });
  assert.equal(extra[extra.length - 1], "https://new.example/cb");
  assert.equal(extra.filter((x) => x === "http://localhost:*").length, 1);
  assert.deepEqual(resolveAllowedRedirects({ MCP_ALLOWED_REDIRECTS: "  " }), defaultRedirects());
});
