# Connecting AI clients to lemon-mcp (mcp-charm)

Endpoint: `https://manuals.nlma.io/mcp` (streamable HTTP). Sign-in: Google sign-in limited to `GOOGLE_ALLOWED_EMAILS` (plus the break-glass `MCP_AUTH_TOKEN` login when `ALLOW_TOKEN_LOGIN=true`) in front of OAuth 2.1 (authorization code + PKCE S256) with Dynamic Client Registration (`/register`). The sign-in gate is unchanged by FD-0396 and still runs before any authorization code is issued.

## Why clients were limited

DCR is open, so anyone can register a client with any callback URL. The server therefore only registers clients whose redirect URI is allowed. Before FD-0396 that check was the host list `OAUTH_REDIRECT_HOSTS` (code default `claude.ai,claude.com,localhost,127.0.0.1`), so Cursor (and so Grok Bot's MCP connectors) or ChatGPT only worked if someone had added those hosts to the deployment's `.env`. Prod does not set `OAUTH_REDIRECT_HOSTS`, so today only Claude and loopback callbacks register.

## Callback URLs (built in)

| Client | Registration | Redirect URI(s) | Source |
|---|---|---|---|
| Claude (claude.ai web, Claude Desktop, mobile, Cowork) | CIMD or DCR | `https://claude.ai/api/mcp/auth_callback` (also `https://claude.com/api/mcp/auth_callback`) | https://claude.com/docs/connectors/building/authentication |
| Claude Code | loopback | `http://localhost:<port>/callback`, `http://127.0.0.1:<port>/callback` (random port) | same page, "Callback URLs" |
| Cursor desktop | DCR | `http://localhost:8787/callback` | https://cursor.com/docs/mcp, "Static redirect URL" |
| Cursor web/cloud agents, **Grok Bot** MCP connectors | DCR | `https://www.cursor.com/agents/mcp/oauth/callback` | same Cursor page; seen live against vacode/vacourts on Dec 14 2026 |
| ChatGPT connectors | DCR | `https://chatgpt.com/connector_platform_oauth_redirect` (only when the server advertises RFC 9207 `iss`), otherwise `https://chatgpt.com/connector/oauth/{callback_id}` | https://developers.openai.com/plugins/build/auth, "Redirect URL". **Not verified live against ChatGPT.** |

This server does not return the RFC 9207 `iss` parameter, so ChatGPT uses the per-connector `/connector/oauth/{callback_id}` form. Both forms are allowed.

## How the check works now

`src/redirects.ts` holds the built-in list. A redirect URI is allowed if it matches the built-in patterns (or `MCP_ALLOWED_REDIRECTS` / `MCP_EXTRA_REDIRECTS`) **or** the legacy setting above, so an existing `.env` never loses access on upgrade. Disallowed callbacks are refused at `/register` with HTTP 400 `invalid_redirect_uri`.

| Env | Effect |
|---|---|
| `MCP_ALLOWED_REDIRECTS` | comma-separated patterns that REPLACE the built-in list. `any` = no restriction (https or loopback only; not recommended). Blank = built-in list. |
| `MCP_EXTRA_REDIRECTS` | comma-separated patterns ADDED to the list in effect. |
| the host list `OAUTH_REDIRECT_HOSTS` | legacy list, still honoured (unioned). To narrow below it, unset it. |

Patterns: exact scheme+host, `:*` = any port, `*.example.com` = subdomains, trailing `/*` = path prefix, empty path = any path. Userinfo, fragments, dot-segments (including `%2e%2e`) and `javascript:`/`data:`/`file:` never match.

## Dependencies and host binding

The Docker image runs `npm install` with no lockfile, so `express`, `zod` and `@modelcontextprotocol/ext-apps` are now pinned to the versions running in prod (4.22.3, 3.25.76, 1.7.5; the SDK was already `1.29.0`). Transitive dependencies still float; add a `package-lock.json` and `npm ci` to the Dockerfile to pin them. The server listens on `0.0.0.0` in the container with Express and no Host-header check, so the loopback 421 problem does not apply.

## Connecting

- **Claude (claude.ai / Desktop):** Settings, Connectors, Add custom connector, URL `https://manuals.nlma.io/mcp`, no client id/secret.
- **Claude Code:** `claude mcp add --transport http lemon-mcp (mcp-charm) https://manuals.nlma.io/mcp`, then `/mcp`, Authenticate.
- **Cursor:** `mcp.json`: `{"mcpServers": {"lemon-mcp (mcp-charm)": {"url": "https://manuals.nlma.io/mcp"}}}`, then Connect.
- **Grok Bot:** add a custom MCP connector with URL `https://manuals.nlma.io/mcp` and approve the sign-in.
- **ChatGPT:** Settings, Connectors (Developer mode), add an MCP server with URL `https://manuals.nlma.io/mcp`, authentication OAuth, client id/secret blank.

## Deploy / rollback

**Merging to `master` deploys automatically**: `/opt/lemon-mcp` is in `/opt/nlma-redeploy/services.list` (poller every 5 minutes, rebuild, health gate, automatic rollback; `PULL`/`DEPLOYED` lines in `/var/log/nlma-redeploy*.log`). OAuth state is in the `/data` volume, so connectors stay signed in.

1. (manual alternative) `cd /opt/lemon-mcp && git pull --ff-only && docker compose up -d --build`.
2. Check: `curl -s -o /dev/null -w '%{http_code}' https://manuals.nlma.io/health` is 200 (or the existing health path); `curl -si https://manuals.nlma.io/mcp` is 401 with `WWW-Authenticate`; `POST /register` for the Cursor and ChatGPT callbacks 201 and `http://evil.example/cb` 400.
3. Rollback: revert the merge on GitHub, or `git reset --hard <previous sha> && docker compose up -d --build` (the poller re-pulls `master` unless the revert is on GitHub).
No `.env` change is needed. The shell.nlma.io server (`/docker/mcp-ssh/server.js`, not in git) is the same gate; its env-only equivalent is `OAUTH_REDIRECT_HOSTS`.
