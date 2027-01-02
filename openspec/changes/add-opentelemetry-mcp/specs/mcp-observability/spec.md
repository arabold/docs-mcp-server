# Spec Delta

## Purpose

Defines what the MCP server records about the requests it serves, so operators can monitor tool calls with the OpenTelemetry tooling they already run.

## ADDED Requirements

### Requirement: MCP requests are recorded through OpenTelemetry

The MCP server SHALL record the duration of each MCP request it serves, including each tool call, and whether the request failed, through the global OpenTelemetry API. A tool call's record SHALL name the tool. When the process has no OpenTelemetry SDK registered, the server SHALL record and send nothing, and SHALL behave as without this requirement.

#### Scenario: Tool call with an SDK registered
- **GIVEN** an OpenTelemetry meter provider is registered in the process
- **WHEN** an MCP client calls the tool `list_libraries`
- **THEN** a request duration is recorded for the method `tools/call` and the tool `list_libraries`

#### Scenario: No SDK registered
- **GIVEN** no OpenTelemetry SDK is loaded in the process
- **WHEN** an MCP client calls a tool
- **THEN** the tool answers as usual
- **AND** nothing is recorded or exported
