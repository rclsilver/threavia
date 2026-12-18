-- A trace of every deleted Run, for the backend it ran on (decided
-- 2026-12-18). A backend reports the Runs it keeps a scratch directory for, and
-- Core lets it delete one it no longer knows only if this trace says the Run was
-- deleted for that backend. A Run unknown without a trace may come from another
-- Core or from a restored database, and its session may still be active.
--
-- The trigger fills it for every way a Run goes, including the cascade from a
-- deleted Session or Project. Traces are kept indefinitely: two UUIDs per Run.
-- Runs deleted before this migration have none, so their scratch is kept.
CREATE TABLE deleted_runs (
    run_id              UUID        PRIMARY KEY,
    backend_instance_id UUID        NOT NULL REFERENCES backend_instances (id) ON DELETE CASCADE,
    deleted_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE FUNCTION trace_deleted_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO deleted_runs (run_id, backend_instance_id)
    VALUES (OLD.id, OLD.backend_instance_id)
    ON CONFLICT DO NOTHING;
    RETURN NULL;
END;
$$;

CREATE TRIGGER deleted_runs AFTER DELETE ON runs
FOR EACH ROW EXECUTE FUNCTION trace_deleted_run();
