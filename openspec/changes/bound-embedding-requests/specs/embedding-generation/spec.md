# embedding-generation Specification Delta

## ADDED Requirements

### Requirement: Bounded Texts In Flight
The system SHALL bound the number of texts being embedded at the same time in one process, queries and documents together, by `embeddings.maxConcurrentTexts`, a positive integer that defaults to `10000`. A document call that does not fit SHALL run once no other call is running, and SHALL NOT wait forever. A run that stays below the bound SHALL see no added delay.

#### Scenario: Calls wait for capacity
- **WHEN** `maxConcurrentTexts` is 1000 and 900 document texts are being embedded
- **AND** a batch of 200 document texts arrives
- **THEN** the batch SHALL wait until enough running texts have finished

#### Scenario: Oversized batch runs
- **WHEN** `maxConcurrentTexts` is 100 and a single batch has 150 texts
- **THEN** the batch SHALL run once no other call is running

#### Scenario: Queries count towards the bound
- **WHEN** `maxConcurrentTexts` is 10 and 10 query texts are being embedded
- **AND** a batch of 2 document texts arrives
- **THEN** the batch SHALL wait until query texts have finished

#### Scenario: Default settings add no delay
- **WHEN** default settings put 900 texts in flight
- **THEN** no call SHALL wait for capacity

### Requirement: Query Reserve
The system SHALL keep capacity for query embeddings, set by `embeddings.queryReservedTexts`, a non-negative integer lower than `embeddings.maxConcurrentTexts` that defaults to `1`. A query within the reserve SHALL NOT wait for running document calls, including a batch that runs alone, or for the token budget. The system SHALL refuse to start with a reserve that is not lower than the bound.

#### Scenario: Query during indexing
- **WHEN** document calls use all of the capacity open to documents
- **AND** a query embedding arrives
- **THEN** the query SHALL run without waiting for them

#### Scenario: Reserve equal to the bound
- **WHEN** `queryReservedTexts` equals `maxConcurrentTexts`
- **THEN** startup SHALL fail with an error naming `embeddings.queryReservedTexts`

### Requirement: Optional Token Budget Per Minute
When `embeddings.maxTokensPerMinute`, a positive integer that is unset by default, is set, the system SHALL delay a document embedding call that would take the tokens of the last 60 seconds above the budget, until enough have expired. Tokens SHALL be estimated from the text length. Queries SHALL count towards the budget. Each process SHALL apply its own budget.

#### Scenario: Budget reached
- **WHEN** `maxTokensPerMinute` is 100000 and 90000 estimated tokens were used in the last 60 seconds
- **AND** a batch of 20000 estimated tokens arrives
- **THEN** the batch SHALL wait until older tokens have expired

#### Scenario: No budget
- **WHEN** `maxTokensPerMinute` is unset
- **THEN** no call SHALL wait for a token budget

### Requirement: Rate Limit Retry
When the provider rate-limits an embedding call, the system SHALL pause every embedding request of the process, wait with exponential backoff and jitter, and retry the call first. A `Retry-After` the provider gives SHALL be a lower bound on the wait. After a pause, the system SHALL resume with a single request before it admits more.

#### Scenario: Pause and retry
- **WHEN** an embedding call fails with HTTP 429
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
A call SHALL fail with its first rate limit error when its next wait would end later than `embeddings.rateLimitRetryBudgetMs` after that error. The setting is a positive integer in milliseconds and defaults to `300000`.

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
