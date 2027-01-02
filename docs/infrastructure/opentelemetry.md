# OpenTelemetry

The MCP server records the duration and errors of every MCP request through [OpenTelemetry](https://opentelemetry.io/), so you can watch tool calls in Prometheus, Grafana or any other OpenTelemetry backend. The server ships no OpenTelemetry SDK and sends nothing on its own: until you load an SDK in the process, nothing is recorded or exported.

This is separate from [Telemetry](./telemetry.md), which sends usage events to the maintainers. OpenTelemetry data goes only where you send it.

## What Is Recorded

The server asks its MCP library to instrument every MCP request it serves. The library records:

- the histogram `mcp.server.operation.duration`, in seconds, with the attributes `mcp.method.name` (for example `tools/call`), `gen_ai.tool.name` (the tool), `error.type` when the request failed, and, over HTTP, the transport;
- one span per request, named after the method and the tool.

A tool that returns an error result counts as an error. The library reads trace context from the `_meta` of incoming requests, so a server span continues the trace of a client that sends one. It adds its own trace context to requests and notifications that the server sends. Responses are unchanged.

Without extra code, the Node.js auto-instrumentation adds more metrics for the process: HTTP server request durations, event loop statistics, heap memory per space and garbage collection durations.

## Running With Prometheus

Install the server and the auto-instrumentation package in one directory. The auto-instrumentation package brings the SDK and the Prometheus exporter with it:

```bash
npm install @arabold/docs-mcp-server @opentelemetry/auto-instrumentations-node
```

Then start the server with the package's `register` module loaded, and choose the Prometheus exporter for metrics:

```bash
NODE_OPTIONS="--require @opentelemetry/auto-instrumentations-node/register" \
OTEL_METRICS_EXPORTER=prometheus \
OTEL_TRACES_EXPORTER=none \
OTEL_SERVICE_NAME=docs-mcp-server \
node node_modules/@arabold/docs-mcp-server/dist/index.js mcp --protocol http
```

Run it from the directory of the install, because `--require` resolves the module from the working directory. Start the server with `node` and not with `npx`: `NODE_OPTIONS` reaches every Node.js process the command starts, and `npx` would load the instrumentation itself.

The exporter serves the metrics at `http://localhost:9464/metrics`. `OTEL_EXPORTER_PROMETHEUS_HOST` and `OTEL_EXPORTER_PROMETHEUS_PORT` change the address. A second process on the same host needs its own port. Point a Prometheus scrape job at that address. A tool call then shows up like this:

```text
mcp_server_operation_duration_count{mcp_method_name="tools/call",gen_ai_tool_name="list_libraries",...} 1
```

`OTEL_SERVICE_NAME` sets the `service_name` label of `target_info`, which tells several processes apart, for example a `worker` and an `mcp` coordinator. Give each process its own name.

The published Docker image does not contain the OpenTelemetry packages. Install them in an image of your own and set `NODE_OPTIONS` to the absolute path of the `register` module. The Prometheus exporter listens on `localhost` by default, so in a container also set `OTEL_EXPORTER_PROMETHEUS_HOST=0.0.0.0` and publish port 9464. Otherwise Prometheus outside the container gets connection refused.

## Other Backends

To send metrics and traces to an OpenTelemetry collector instead, set `OTEL_EXPORTER_OTLP_ENDPOINT` and leave out `OTEL_METRICS_EXPORTER` and `OTEL_TRACES_EXPORTER`. The auto-instrumentation package documents every variable.

## Stopping the Server

The server shuts down cleanly on `SIGINT` (Ctrl+C) and on `SIGTERM`, the signal `docker stop` and most orchestrators send. With the `register` module loaded, its own `SIGTERM` handler shuts the OpenTelemetry SDK down while the server stops, and the process then exits with code 0. No `--stop-signal` setting is needed in a container.
