-- Adds the claim id of the enqueue that reserved a version as queued.
--
-- claimVersion mints a fresh id for every queued reservation and stores it
-- here. restoreVersionStatusIfQueued only puts the previous status back while
-- the row still carries the restoring claim's id, so a failed enqueue cannot
-- roll back a reservation a later claim has taken over. Job-driven status
-- writes clear the id: once a job owns the version, no restore may apply.

-- @migration-step add claim id to versions
ALTER TABLE versions ADD COLUMN claim_id TEXT;
