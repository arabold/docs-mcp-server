# embedding-generation Specification Delta

## ADDED Requirements

### Requirement: Optional Token Budget Per Minute
When `embeddings.maxTokensPerMinute`, a positive integer in estimated tokens per minute that is unset by default, is set, the system SHALL delay a document embedding call that would take the tokens of the last 60 seconds above the budget until enough have expired. Tokens SHALL be estimated from the text length. Queries SHALL count towards the budget. A batch larger than the budget SHALL run once no document call is left in the window. Each process SHALL apply its own budget.

#### Scenario: Budget reached
- **WHEN** `maxTokensPerMinute` is 100000 and 90000 estimated tokens were used in the last 60 seconds
- **AND** a batch of 20000 estimated tokens arrives
- **THEN** the batch SHALL wait until older tokens have expired

#### Scenario: Batch larger than the budget
- **WHEN** `maxTokensPerMinute` is 1000 and a batch of 2000 estimated tokens arrives
- **AND** a document call ran in the last 60 seconds, and queries keep arriving
- **THEN** the batch SHALL run once that document call has left the window

#### Scenario: Waiting calls keep their order
- **WHEN** a batch waits for the token budget and a smaller batch arrives behind it
- **THEN** the smaller batch SHALL NOT run before the first one

#### Scenario: No budget
- **WHEN** `maxTokensPerMinute` is unset
- **THEN** no call SHALL wait for a token budget, and document calls SHALL run at once unless a pause holds them

### Requirement: Rate Limit Retry
When the provider rate-limits a document embedding call, the system SHALL pause every document embedding request of the process, wait with exponential backoff and jitter, and retry the call first. A `Retry-After` the provider gives SHALL be a lower bound on the wait. After a pause, the system SHALL resume with a single request before it admits more.

#### Scenario: Pause and retry
- **WHEN** a document embedding call fails with HTTP 429
- **THEN** the system SHALL log one warning with the pause in seconds
- **AND** the call SHALL be retried after the pause

#### Scenario: Retry-After as a lower bound
- **WHEN** an embedding call fails with HTTP 429 and `Retry-After: 30`
- **THEN** the retry SHALL NOT start sooner than 30 seconds later

#### Scenario: Backoff grows
- **WHEN** a call is rate-limited several times in a row without `Retry-After`
- **THEN** each wait SHALL be longer than the one before, up to a fixed maximum

#### Scenario: Single request after a pause
- **WHEN** a pause ends and several calls are waiting
- **THEN** one call SHALL run first
- **AND** the others SHALL run once it has completed without a rate limit error

### Requirement: Rate Limit Retry Budget
A document call SHALL fail with its first rate limit error when its next wait would end later than `embeddings.rateLimitRetryBudgetMs` after that error. The setting is a positive integer in milliseconds and defaults to `300000`.

#### Scenario: Budget spent
- **WHEN** a call keeps failing with rate limit errors until its retry budget is spent
- **THEN** the call SHALL fail with its first rate limit error

### Requirement: Errors That Are Not Retried
Errors that are not rate limits, including size errors, billing errors, quota errors such as `insufficient_quota` and any error with an HTTP status other than 429, SHALL fail the call at once with the original error and SHALL NOT pause other calls.

#### Scenario: Size error
- **WHEN** an embedding call fails because the input is too large
- **THEN** the call SHALL fail with that error, so that the size error recovery runs

#### Scenario: Size error worded like a rate limit
- **WHEN** an embedding call fails with HTTP 400 and the message "Too many tokens overall"
- **THEN** the call SHALL fail with that error without a pause

#### Scenario: Exhausted quota
- **WHEN** an embedding call fails with HTTP 429 and `insufficient_quota`
- **THEN** the call SHALL fail with that error without a pause

### Requirement: Queries Fail Fast
A query embedding SHALL NOT wait for a pause after a rate limit, for the probe call, or for the token budget. A query that the provider rate-limits SHALL fail at once with the provider's error, SHALL NOT be retried by the system, and SHALL NOT start a pause. Other errors of a query SHALL pass through unchanged.

#### Scenario: Query during a pause
- **WHEN** a document call was rate-limited and the pause has not ended
- **AND** a query embedding arrives
- **THEN** the query SHALL run at once

#### Scenario: Rate-limited query
- **WHEN** a query embedding fails with HTTP 429
- **THEN** the query SHALL fail at once with that error, without a retry

#### Scenario: Startup dimension check
- **WHEN** the provider rate-limits the test embedding that detects the model's dimension
- **THEN** startup SHALL fail with the provider's rate limit error, not a connection timeout

#### Scenario: Token budget spent
- **WHEN** the token budget is spent and a query embedding arrives
- **THEN** the query SHALL run at once
