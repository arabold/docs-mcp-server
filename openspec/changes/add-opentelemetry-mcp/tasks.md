# Tasks

## 1. Instrumentation

- [x] 1.1 Pass `openTelemetry: true` in the options of the `McpServer` that `createMcpServerInstance` creates in `src/mcp/mcpServer.ts`; verify in `src/mcp/mcpServer.test.ts` that a `tools/call` of `list_libraries` records `mcp.server.operation.duration` with the method `tools/call` and the tool name once a meter provider is registered, and that the test fails with the option off

## 2. Documentation

- [x] 2.1 Add `docs/infrastructure/opentelemetry.md` with the recorded data, a Prometheus example run with the Node.js auto-instrumentation, `OTEL_SERVICE_NAME`, the OTLP alternative and the `SIGTERM` caveat; verify the example against a built server: the Prometheus endpoint shows the tool-call, HTTP and runtime metrics
- [x] 2.2 Link the page from `README.md` and `ARCHITECTURE.md`
