# Spec Delta

## Purpose

Makes a scrape or refresh job that finishes without searchable content visible as such to every caller, instead of reporting a plain success.

## ADDED Requirements

### Requirement: A job that leaves no searchable content completes with a warning

When a scrape or refresh job completes and its library version holds no searchable content, the job SHALL keep the status `completed` and SHALL carry a warning. The warning SHALL say the version is empty and SHALL name the most frequent reason links were rejected, with the matching pattern when an exclude pattern was the reason. A job whose version holds searchable content SHALL carry no warning.

#### Scenario: Every link excluded by a pattern
- **GIVEN** a scrape of `file:///docs` whose only file is `file:///docs/test/page.md`
- **AND** no `excludePatterns` are supplied
- **WHEN** the job completes
- **THEN** its status is `completed`
- **AND** its warning says no documents were stored and names the pattern `**/test/**`

#### Scenario: Refresh with unchanged pages
- **GIVEN** a refresh where every stored page answers "not modified"
- **WHEN** the job completes
- **THEN** it carries no warning, because the version still holds its content

#### Scenario: Failed or cancelled job
- **WHEN** a job fails or is cancelled
- **THEN** it carries no warning; its error or cancellation is reported as before

### Requirement: Job reports show the warning

The MCP `get_job_info` and `list_jobs` results SHALL include a completed job's warning. The CLI `scrape` command, when it waits for its job, SHALL print the warning instead of its success line.

#### Scenario: MCP client checks an empty job
- **GIVEN** a job that completed with a warning
- **WHEN** an MCP client calls `get_job_info` for it
- **THEN** the result contains the warning text

#### Scenario: CLI scrape of an empty folder
- **WHEN** `scrape inbox file:///docs-inbox/probe` completes with nothing indexed
- **THEN** the output shows the warning
- **AND** does not say the scrape succeeded
