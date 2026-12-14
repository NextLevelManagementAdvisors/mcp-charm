/**
 * Redirect-URI policy for the OAuth authorization server (which MCP clients may receive authorization
 * codes). FD-0396.
 *
 * Dynamic Client Registration is open, so the allowlist is what stops a phishing page from getting a
 * signed-in operator to approve a client whose callback is an attacker's URL. The operator login gate
 * (Google / password / token) is unchanged and still runs before any code is issued.
 *
 * Built-in list = the callbacks documented by each AI client vendor (sources in docs/client-auth.md).
 * Env (all optional):
 *   MCP_ALLOWED_REDIRECTS  comma-separated patterns that REPLACE the built-in list ("any" = no
 *                          restriction, not recommended). Blank/unset = built-in list.
 *   MCP_EXTRA_REDIRECTS    comma-separated patterns ADDED to whichever list is in effect.
 * Patterns: exact scheme+host, `:*` = any port, `*.example.com` = subdomains, trailing `/*` = path prefix,
 * empty path = any path. Userinfo, fragments, dot-segments and javascript:/data:/file:/vbscript: never match.
 */

export const KNOWN_CLIENT_REDIRECTS: Readonly<Record<string, readonly string[]>> = {
  // claude.ai web, Claude Desktop, mobile, Cowork: one fixed callback (claude.com is the new domain).
  "claude-hosted": ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"],
  // Claude Code, Cursor desktop (http://localhost:8787/callback), Codex CLI and other RFC 8252 native clients.
  "loopback-native": ["http://localhost:*", "http://127.0.0.1:*"],
  // Cursor web / cloud agents (what Grok Bot's MCP connectors use).
  "cursor-hosted": [
    "https://www.cursor.com/agents/mcp/oauth/callback",
    "https://cursor.com/agents/mcp/oauth/callback",
  ],
  // ChatGPT connectors: stable URI only when the AS advertises RFC 9207 `iss`; otherwise the per-connector
  // callback-ID URI. These servers do not emit `iss`, so the callback-ID form is what is used.
  chatgpt: ["https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/*"],
};

const ANY = new Set(["*", "any"]);
const UNSAFE_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:"]);

const csv = (v: string | undefined): string[] =>
  (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function defaultRedirects(): string[] {
  return Object.values(KNOWN_CLIENT_REDIRECTS).flatMap((urls) => [...urls]);
}

/** Allowed redirect patterns, or null for "no restriction" (MCP_ALLOWED_REDIRECTS=any). */
export function resolveAllowedRedirects(
  env: Record<string, string | undefined> = process.env,
): string[] | null {
  const override = (env.MCP_ALLOWED_REDIRECTS ?? "").trim();
  if (ANY.has(override.toLowerCase())) return null;
  const patterns = [...(csv(override).length ? csv(override) : defaultRedirects()), ...csv(env.MCP_EXTRA_REDIRECTS)];
  return [...new Set(patterns)];
}

const PATTERN_RE = /^([a-z][a-z0-9+.-]*):\/\/(\[[^\]]+\]|[^/:?#]+)(?::(\*|\d+))?(\/[^?#]*)?$/i;

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : protocol === "http:" ? "80" : "";
}

/** True if `uri` matches any pattern (see the header comment for the pattern language). */
export function redirectUriMatches(uri: string, patterns: readonly string[]): boolean {
  try {
    if (typeof uri !== "string" || uri.length === 0 || uri.length > 2048 || /[\\\s]/.test(uri)) return false;
    const u = new URL(uri);
    if (UNSAFE_SCHEMES.has(u.protocol) || !u.hostname) return false;
    if (u.username || u.password || u.hash || uri.includes("#")) return false;
    const raw = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/i.exec(uri);
    const rawPath = raw ? raw[1] : u.pathname;
    let decoded = rawPath;
    try { decoded = decodeURIComponent(rawPath); } catch { return false; }
    if (decoded.split("/").some((seg) => seg === ".." || seg === ".")) return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const port = u.port || defaultPort(u.protocol);
    for (const pat of patterns) {
      const m = PATTERN_RE.exec(pat);
      if (!m) continue;
      const [, pScheme, pHostRaw, pPort, pPath = ""] = m;
      if (`${pScheme.toLowerCase()}:` !== u.protocol) continue;
      const pHost = pHostRaw.toLowerCase().replace(/^\[|\]$/g, "");
      const hostOk = pHost === host || (pHost.startsWith("*.") && host.endsWith(pHost.slice(1)) && host.length > pHost.length - 1);
      if (!hostOk) continue;
      if (pPort !== undefined && pPort !== "*" && pPort !== port) continue;
      if (pPort === undefined && u.port && u.port !== defaultPort(u.protocol)) continue;
      if (pPath === "" || pPath === "/*") return true;
      if (pPath.endsWith("*")) { if (decoded.startsWith(pPath.slice(0, -1))) return true; continue; }
      if (decoded === pPath) return true;
    }
    return false;
  } catch {
    return false;
  }
}
