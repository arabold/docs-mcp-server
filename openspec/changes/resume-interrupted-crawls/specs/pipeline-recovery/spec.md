## RENAMED Requirements

- FROM: `### Requirement: Job Recovery Using Refresh Mechanism`
- TO: `### Requirement: Job Recovery Resumes The Crawl`

## MODIFIED Requirements

### Requirement: Job Recovery Resumes The Crawl

When the PipelineManager starts set to recover interrupted jobs, it SHALL recover every interrupted version by continuing its crawl where it stopped. It SHALL keep the pages already stored, SHALL NOT fetch a page the interrupted job finished, and SHALL fetch every URL the interrupted job had found but not finished. Pages already indexed SHALL count toward the job's page limit. A version that is interrupted with no recorded crawl progress, because it was interrupted before its first page or before progress was recorded, SHALL be recovered by a full re-scrape.

#### Scenario: Recovered job fetches only what is left

- **GIVEN** a crawl of a site was interrupted after it stored some pages and found others it had not yet fetched
- **WHEN** PipelineManager starts set to recover interrupted jobs
- **THEN** the stored pages SHALL still be stored
- **AND** no stored page SHALL be fetched again
- **AND** every found page that was not yet fetched SHALL be fetched
- **AND** the version SHALL end COMPLETED with the same pages an uninterrupted crawl stores

#### Scenario: No page is lost wherever the crawl is interrupted

- **GIVEN** a crawl that is interrupted at any point while it stores a page and records the links that page found
- **WHEN** the job is recovered
- **THEN** every page an uninterrupted crawl reaches SHALL be stored by the end of the recovered job

#### Scenario: Pages already indexed count toward the page limit

- **GIVEN** a job limited to N pages was interrupted after it indexed M pages
- **WHEN** the job is recovered
- **THEN** the recovered job SHALL index at most N - M further pages

#### Scenario: Stored pages survive recovery of a job that clears the store

- **GIVEN** a job that clears its version before scraping was interrupted after it stored pages
- **WHEN** the job is recovered
- **THEN** the stored pages SHALL NOT be removed

#### Scenario: Interrupted job with no recorded progress is scraped again

- **GIVEN** an interrupted version with stored scraper options and no recorded crawl progress
- **WHEN** PipelineManager starts set to recover interrupted jobs
- **THEN** the version SHALL be scraped again from its start URL

#### Scenario: Recovery failure marks job as FAILED

- **GIVEN** an interrupted version exists with status RUNNING but has no stored scraper options
- **WHEN** PipelineManager starts set to recover interrupted jobs
- **AND** recovery fails with an error
- **THEN** the version status SHALL be updated to FAILED
- **AND** the error message SHALL contain the failure reason

## ADDED Requirements

### Requirement: Crawl Progress Is Kept Only For A Job That Can Resume

The system SHALL record a job's crawl progress while the job runs, and SHALL keep it only while the job can still be recovered. Recorded progress SHALL be discarded when the job completes, fails or is cancelled, when its version is removed, and when a new scrape of the version is started. A new scrape, a refresh of a completed version, and a manual retry of a failed or cancelled version SHALL start their crawl from the beginning of their own input, never from recorded progress.

#### Scenario: Completed job leaves no progress behind

- **GIVEN** a job that was interrupted, recovered and completed
- **WHEN** the version is next scraped or refreshed
- **THEN** the crawl SHALL start from its own input and SHALL NOT resume the earlier job

#### Scenario: New scrape after an interruption starts over

- **GIVEN** a version was interrupted with recorded crawl progress and not yet recovered
- **WHEN** a user starts a new scrape of the same version
- **THEN** the new scrape SHALL start from its start URL and SHALL NOT skip any page the interrupted job finished

#### Scenario: Removed version leaves no progress behind

- **GIVEN** a version with recorded crawl progress
- **WHEN** the version is removed
- **THEN** no progress recorded for it SHALL remain
