# Connecting MCP Clients

The Docs MCP Server works with any client that supports the [Model Context Protocol (MCP)](https://modelcontextprotocol.io/). This page shows how to connect common clients and lists the tools they get.

## Transports

A client connects in one of two ways:

- **Streamable HTTP** to a running server at `http://localhost:6280/mcp`. Use this when you run the server yourself, with Docker or with `npx @arabold/docs-mcp-server@latest` in a terminal. The same process serves the web UI at `http://localhost:6280`.
- **stdio**, where the client starts the server itself with `npx -y @arabold/docs-mcp-server@latest`. Without a terminal attached, the server selects stdio on its own. This embedded server has no web UI; [Basic Usage](basic-usage.md#launching-web-ui-for-embedded-server) shows how to open one next to it.

Both transports serve MCP protocol revision 2026-07-28, and clients on the earlier revisions from 2024-11-05 to 2025-11-25.

Behind a reverse proxy, the endpoint is the public URL plus `/mcp`, for example `https://example.com/docs/mcp`. See [Reverse Proxy Deployment](../infrastructure/reverse-proxy.md). With authentication enabled, clients need a bearer token for the HTTP endpoint; see [Authentication](../infrastructure/authentication.md).

## Standard Configuration

Most clients read an `mcpServers` object. For stdio:

```json
{
  "mcpServers": {
    "docs-mcp-server": {
      "command": "npx",
      "args": ["-y", "@arabold/docs-mcp-server@latest"]
    }
  }
}
```

For a running server over HTTP:

```json
{
  "mcpServers": {
    "docs-mcp-server": {
      "url": "http://localhost:6280/mcp"
    }
  }
}
```

To turn on vector search in an embedded server, add an `env` object to the stdio entry, for example `"env": { "OPENAI_API_KEY": "sk-proj-..." }`. See [Embedding Models](embedding-models.md) for other providers.

These clients take the standard blocks. Some name the HTTP fields differently:

| Client | Where the configuration goes | HTTP entry |
|---|---|---|
| Cursor | `~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project | `"url"` |
| VS Code (GitHub Copilot) | `.mcp.json` in the workspace root | `"type": "http"` and `"url"` |
| Cline | `cline_mcp_settings.json`, opened from Cline's MCP Servers view | `"type": "streamableHttp"` and `"url"` |
| Roo Code | `.roo/mcp.json` in a project, or **Edit Global MCP** | `"type": "streamable-http"` and `"url"` |
| Windsurf (Devin Desktop) | `mcp_config.json`; see the [Cascade MCP docs](https://docs.windsurf.com/windsurf/cascade/mcp) for its location | `"serverUrl"` |
| Gemini CLI | `~/.gemini/settings.json` | `"httpUrl"` |
| JetBrains AI Assistant | **Settings → Tools → AI Assistant → Model Context Protocol (MCP)**, then **Add** | `"url"` |
| LM Studio | **Program** tab → **Install** → **Edit mcp.json** | `"url"` |

Cline needs the `type` field: without it, Cline uses the deprecated SSE transport.

## Claude Code

```bash
# A running server
claude mcp add --transport http docs-mcp-server http://localhost:6280/mcp

# Embedded server (stdio)
claude mcp add docs-mcp-server -- npx -y @arabold/docs-mcp-server@latest
```

Add `--scope user` to make the server available in all projects.

## Claude Desktop

Claude Desktop reads local stdio servers from its configuration file:

- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

Add the standard stdio block and restart Claude Desktop.

To use a server you run yourself, bridge it with the [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) package. Custom connectors in Claude's settings connect from Anthropic's cloud, so they cannot reach `localhost`.

```json
{
  "mcpServers": {
    "docs-mcp-server": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:6280/mcp"]
    }
  }
}
```

## Visual Studio

Visual Studio 2022 (17.14 or later) and Visual Studio 2026 read `%USERPROFILE%\.mcp.json` or `.mcp.json` in the solution folder, under a `servers` key:

```json
{
  "servers": {
    "docs-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@arabold/docs-mcp-server@latest"]
    }
  }
}
```

For a running server, use `"url": "http://localhost:6280/mcp"` in place of `type`, `command` and `args`.

## Zed

Add the server to `context_servers` in Zed's `settings.json`:

```json
{
  "context_servers": {
    "docs-mcp-server": {
      "command": "npx",
      "args": ["-y", "@arabold/docs-mcp-server@latest"]
    }
  }
}
```

For a running server, use `"url": "http://localhost:6280/mcp"` in place of `command` and `args`.

## Continue

Continue reads MCP servers from YAML, for example `.continue/mcpServers/docs-mcp-server.yaml` in the workspace. MCP tools are available in agent mode.

```yaml
name: Docs MCP Server
version: 0.0.1
schema: v1
mcpServers:
  - name: docs-mcp-server
    type: stdio
    command: npx
    args:
      - "-y"
      - "@arabold/docs-mcp-server@latest"
```

For a running server, use `type: streamable-http` and `url: http://localhost:6280/mcp` in place of `command` and `args`.

## opencode

In `opencode.json`:

```json
{
  "mcp": {
    "docs-mcp-server": {
      "type": "local",
      "command": ["npx", "-y", "@arabold/docs-mcp-server@latest"],
      "enabled": true
    }
  }
}
```

For a running server, use `"type": "remote"` and `"url": "http://localhost:6280/mcp"` in place of `command`.

## GitHub Copilot CLI

```bash
copilot mcp add --transport http docs-mcp-server http://localhost:6280/mcp
```

The command stores the server in `~/.copilot/mcp-config.json`. For an embedded server, add an entry there:

```json
{
  "mcpServers": {
    "docs-mcp-server": {
      "type": "local",
      "command": "npx",
      "args": ["-y", "@arabold/docs-mcp-server@latest"],
      "tools": ["*"]
    }
  }
}
```

## Docker over stdio

A client can start the Docker image as a stdio server. The image serves HTTP unless told otherwise, so pass `--protocol stdio` and keep stdin open with `-i`:

```json
{
  "mcpServers": {
    "docs-mcp-server": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm",
        "-v", "docs-mcp-data:/data",
        "ghcr.io/arabold/docs-mcp-server:latest",
        "--protocol", "stdio"
      ]
    }
  }
}
```

## Available Tools

| Tool | Purpose | Parameters (defaults) |
|---|---|---|
| `search_docs` | Search one library, several or all | `library`, `query`, `version`, `limit` (5), `perLibrary` |
| `read_page` | Read a whole indexed page, in parts for long pages, or only some of its lines | `library`, `pathOrUrl`, `version`, `startChunk` (0), `maxChars` (30000), `lineStart`, `lineEnd`, `contains`, `contextLines` (2) |
| `list_pages` | List the indexed pages of a version | `library`, `version`, `contains`, `limit` (50, at most 200), `offset` (0) |
| `list_libraries` | List indexed libraries | none |
| `find_version` | Resolve the best matching version | `library`, `targetVersion` |
| `fetch_url` | Fetch one URL as Markdown without indexing it | `url`, `followRedirects` (true) |
| `scrape_docs` | Index a library version | `url`, `library`, `version`, `maxPages` (1000), `maxDepth` (3), `scope` (`subpages`), `followRedirects` (true), `replace` (false), `preserveHashes`, `includePatterns`, `excludePatterns` |
| `refresh_version` | Re-index an existing version, skipping unchanged pages | `library`, `version` |
| `list_jobs` | List indexing jobs | `status` |
| `get_job_info` | Show one indexing job | `jobId` |
| `cancel_job` | Cancel a queued or running job | `jobId` |
| `remove_docs` | Remove a library version | `library`, `version` |

`search_docs`, `read_page`, `list_pages` and `find_version` resolve `version`: it accepts an exact version or a range such as `18.x`, an exact version also matches the closest older one, and an omitted version means the newest. `scrape_docs`, `refresh_version` and `remove_docs` take `version` as a literal label instead: `18.x` names a version called `18.x`, and an omitted version means the unversioned documentation.

`search_docs` takes one library name, a comma-separated list (`react,vue`), a prefix glob over library names (`@tanstack/*`, `react*`), or no `library` to search every library. Each result names its `library` when the search spans several, and the results of all libraries come back in one list ranked by how well they match. `perLibrary: 2` returns the top 2 of each library instead, grouped by library, and ignores `limit`. A `version` applies to every library: a library with neither a matching version nor unversioned documentation, or with nothing indexed yet, is left out. A name that matches no library makes the call fail.

`read_page` reads a page by line when `lineStart`, `lineEnd` or `contains` is set. `lineStart` and `lineEnd` (1-based, inclusive) return that range with each line numbered. `contains`, a plain text matched without regard to case, returns the lines that contain it with `contextLines` (0 to 20, default 2) lines around them, one block per match window under a `> Lines <start>-<end>` header, and says how many lines matched. Stored Markdown keeps backslash escapes (`MY_API_KEY` is stored as `MY\_API\_KEY`), so a line also matches when it contains the text once those escapes are removed; the response shows the line as stored. With `contains`, `lineStart` and `lineEnd` restrict the search to that range. Line numbers are those of the original file for source code; for other content, such as Markdown, plain text and JSON, they count lines of the page as stored. `maxChars` bounds the response in whole lines, a first line that is longer than `maxChars` is cut there and the response says so (a minified script is often one line, and the rest of a cut line cannot be read), and a cut response names the `lineStart` to continue from, with the `contains` text, `contextLines` and `lineEnd` to repeat. `startChunk` must be 0 in this mode.

`scrape_docs` and `refresh_version` start a background job and return its ID. Follow it with `get_job_info` or `list_jobs`. `scrape_docs` rejects a version that already exists unless `replace` is true.

The server also offers the resources `docs://libraries` and `docs://libraries/{library}/versions`, plus `docs://jobs` and `docs://jobs/{jobId}`.

In read-only mode (`--read-only` or `DOCS_MCP_READ_ONLY=true`), the server registers only `search_docs`, `read_page`, `list_pages`, `list_libraries`, `find_version` and `fetch_url`, and leaves out the job resources. With a local store, it also opens the database read-only, so it never writes to it; see [Scaling](../infrastructure/deployment-modes.md#scaling).

## Legacy SSE Transport (Deprecated)

Older clients that only speak the HTTP+SSE transport can connect at `http://localhost:6280/sse` (or the public URL plus `/sse`). The server offers this transport only while authentication is disabled, and a future major release removes it. Move these clients to `/mcp` or stdio. The server logs a deprecation warning when the first such client connects.
