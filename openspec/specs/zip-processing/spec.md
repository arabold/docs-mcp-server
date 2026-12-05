# zip-processing Specification

## Purpose
Defines how archive files (ZIP, TAR, TGZ) are traversed as directories during scraping, including local archive support, web root archive URLs, and nested archive exclusion.

## Requirements

### Requirement: Local Archive Directory Traversal
The system MUST treat local archives (ZIP, TAR, TGZ) as directories when encountered during file scraping. It MUST list the contents of the archive and allow processing of supported file types within it.

#### Scenario: Scraping a local ZIP file
- **GIVEN** a local file `archive.zip` containing `doc.md`
- **WHEN** the scraper processes `file:///path/to/archive.zip`
- **THEN** it should identify `archive.zip` as a directory
- **AND** it should produce a link to `doc.md`

#### Scenario: Scraping a local TAR.GZ file
- **GIVEN** a local file `data.tar.gz` containing `readme.txt`
- **WHEN** the scraper processes `file:///path/to/data.tar.gz`
- **THEN** it should identify `data.tar.gz` as a directory
- **AND** it should produce a link to `readme.txt`

### Requirement: Web Root Archive Processing
The system MUST support an archive file URL (ZIP, TAR, TGZ) as a valid Root URL for the Web Scraper. It MUST download the archive and process its contents.

#### Scenario: Scraping a Web Archive Root
- **GIVEN** a URL `https://example.com/docs.tgz`
- **WHEN** the scraper is started with this URL
- **THEN** it should download `docs.tgz`
- **AND** it should process the contents of the archive file

### Requirement: Web Nested Archive Exclusion
The system MUST NOT process archive files found as links within a web page.

#### Scenario: Ignoring archive links on web pages
- **GIVEN** a web page linking to `backup.tar.gz`
- **WHEN** the scraper crawls the page
- **THEN** it should NOT follow the link to `backup.tar.gz`
