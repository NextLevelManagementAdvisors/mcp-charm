# lemon-mcp

MCP server for [LEMON Manuals](https://lemon-manuals.la) — free car service/workshop manuals for ~10,000 US/Canada market vehicles, model years 1960-2025 (includes the classic Operation CHARM 1982-2013 data). Content includes service manuals, technical service bulletins, and labor times.

Fork of [Gonzih/mcp-charm](https://github.com/Gonzih/mcp-charm) (MIT). Changes from upstream:

- Targets LEMON Manuals with automatic mirror failover (lemon.dogeware.me → lemon-manuals.la → .org.ua → .gy — the latter three all share one host, so they're really one point of failure)
- Direct HTML fetch and parse (removed the r.jina.ai proxy dependency)
- Streamable HTTP transport with optional bearer-token auth (stdio remains the default)
- Dockerfile for containerized deployment
- Adds zod as an explicit dependency (upstream relied on hoisting)

## Hosted endpoint

Public instance: `https://manuals.nlma.io/mcp`

HTTP mode requires the auth token in the URL (or as a Bearer header):

```
https://manuals.nlma.io/mcp?token=<MCP_AUTH_TOKEN>
```

A request without a valid token returns `401` with a `WWW-Authenticate: Bearer` challenge.

## Tools

- `list_makes` — all vehicle makes
- `browse_make(make)` — available years for a make
- `browse_manuals(path)` — e.g. `Ford/2018` or `Ford/2018/F 150 4WD V8-5.0L`
- `search_manuals(make, query)` — e.g. `search_manuals("Ford", "2018 F-150")`
- `get_manual_content(url)` — page content as markdown (procedures, images, section links, zip downloads)
- `lookup_labor_time(make, year, model, component, operation?)` — structured labor times (hours, skill level) for a component, without manually navigating the Labor Times tree
- `show_manual_diagrams(url)` — MCP App: renders the diagrams/figures from a manual page as an interactive, zoomable gallery inline (MCP-Apps-capable hosts only)
- `list_skills()` — list the bundled auto-technician skills (name + description)
- `get_skill(name)` — full markdown of a bundled skill by name

Bundled skills are also exposed as `skill://<name>` resources for clients that read resources directly instead of calling `get_skill`.

## Environment

- `LEMON_BASE_URLS` — comma-separated mirror list (default: `https://lemon.dogeware.me,https://lemon-manuals.la,https://lemon-manuals.org.ua,https://lemon-manuals.gy`)
- `MCP_AUTH_TOKEN` — if set, HTTP mode requires the token via `Authorization: Bearer <token>` header **or** `?token=<token>` query param
- `PORT` — HTTP port (default `8080`)
- `MCP_TRANSPORT` — `http` or `stdio` (default `stdio`; CLI arg `http` also works)

## Run

```bash
# stdio (Claude Desktop etc.)
npm install && npm run build && node dist/index.js

# HTTP (behind nginx reverse proxy)
MCP_AUTH_TOKEN=changeme node dist/index.js http

# Docker
docker build -t lemon-mcp .
docker run -d --name lemon-mcp -p 8080:8080 -e MCP_AUTH_TOKEN=changeme lemon-mcp
```

Health check: `GET /health`. MCP endpoint: `POST /mcp` (streamable HTTP, stateless).

## Credits

- Upstream MCP server: [Gonzih/mcp-charm](https://github.com/Gonzih/mcp-charm) (MIT)
- Manual data: [LEMON Manuals](https://lemon-manuals.la) and [Operation CHARM](https://charm.li)


## OAuth 2.1 + Google sign-in (HTTP transport)

Set `SESSION_SECRET` (32+ chars) to turn on the built-in OAuth 2.1 authorization server
(dynamic client registration + PKCE S256) with a Google sign-in gate, ported from mcp-ssh:

| Env | Purpose |
| --- | --- |
| `SESSION_SECRET` | Enables OAuth; HMAC key for sign-in cookies. |
| `PUBLIC_BASE_URL` | Public origin, e.g. `https://manuals.nlma.io`. |
| `GOOGLE_WEB_CLIENT_ID` / `GOOGLE_WEB_CLIENT_SECRET` | Google OAuth web client. Its authorized redirect URIs must include `${PUBLIC_BASE_URL}/oauth/google/callback`. |
| `GOOGLE_ALLOWED_EMAILS` | Comma-separated allowlist (e.g. `forrest@nlma.io`). |
| `ALLOW_TOKEN_LOGIN` | `true` shows a break-glass `MCP_AUTH_TOKEN` field on the sign-in page (default `false`). |
| `OAUTH_STORE` | Client/token store path (default `/data/oauth-store.json`; mounted from `./data`). |
| `OAUTH_REDIRECT_HOSTS` | Allowed DCR redirect hosts (default `claude.ai,claude.com,localhost,127.0.0.1`). |

Endpoints: `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`,
`/register`, `/authorize`, `/token`, `/oauth/google/start`, `/oauth/google/callback`. Unauthenticated
`/mcp` calls get `WWW-Authenticate: Bearer resource_metadata=...`. The static `MCP_AUTH_TOKEN`
(Bearer or `?token=`) keeps working as a fallback. Without `SESSION_SECRET`, behaviour is unchanged.
