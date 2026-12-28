-- The version of the CLI a backend drives (claude, codex), as it reports it,
-- so that Core can say when a newer one is published (decided 2026-12-28).
ALTER TABLE backend_instances ADD COLUMN provider_version TEXT NOT NULL DEFAULT '';
