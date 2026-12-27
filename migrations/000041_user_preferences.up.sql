-- What a person chose for how Threavia looks to them, on every client and
-- device (decided 2026-12-27). One row per owner, written on the first change;
-- without a row every preference has its default. JSONB so that a preference
-- added later needs no migration; Core validates what it accepts.
CREATE TABLE user_preferences (
    owner_id    TEXT        NOT NULL PRIMARY KEY,
    preferences JSONB       NOT NULL DEFAULT '{}'::jsonb,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
