# Proposal

## Why

Operators who run the server for a team cannot see how often each MCP tool is called, how long calls take, or how many fail (issue #703). The MCP library the server is built on can record this through OpenTelemetry, and it costs nothing when no OpenTelemetry SDK is loaded.

## What Changes

- The MCP server records the duration and errors of each MCP request, including each tool call, through the global OpenTelemetry API. Without an OpenTelemetry SDK in the process, nothing is recorded and nothing is sent.
- A new page, `docs/infrastructure/opentelemetry.md`, explains how to run the server with the Node.js auto-instrumentation and Prometheus, and how to tell several processes apart with `OTEL_SERVICE_NAME`.
- No new runtime dependency. Operators install the OpenTelemetry SDK and exporters themselves.

## Capabilities

### New Capabilities
- `mcp-observability`: the MCP server records the duration and errors of each MCP request through OpenTelemetry when the operator loads an SDK.

### Modified Capabilities

None.

## Impact

- `src/mcp/mcpServer.ts`: turns on the library's OpenTelemetry option when it creates a server.
- `src/mcp/mcpServer.test.ts`: a test that a tool call records a duration metric.
- `docs/infrastructure/opentelemetry.md`, `README.md`, `ARCHITECTURE.md`: the new page and links to it.
- No schema migration, no new dependency, no change for a server that runs without an OpenTelemetry SDK.
