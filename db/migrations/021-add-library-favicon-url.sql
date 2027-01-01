-- Stores the favicon resolved from a library's entry page at scrape time, so
-- the admin UI can render it without asking the browser to fetch each site.

-- @migration-step add library favicon url
ALTER TABLE libraries ADD COLUMN favicon_url TEXT;
