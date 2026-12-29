-- A recovery administrator has no browser session in the restored database.
-- Keep the signed batch context without impersonating users or storing handles.
CREATE TABLE recovery_invalidation_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 operation uuid NOT NULL CHECK (operation <> '00000000-0000-0000-0000-000000000000'),
 completion_sha256 bytea NOT NULL CHECK (octet_length(completion_sha256) = 32),
 approval_sha256 bytea NOT NULL CHECK (octet_length(approval_sha256) = 32),
 sessions smallint NOT NULL CHECK (sessions BETWEEN 0 AND 100),
 codes smallint NOT NULL CHECK (codes BETWEEN 0 AND 100),
 occurred_ms bigint NOT NULL CHECK (occurred_ms >= 0),
 CHECK (sessions + codes > 0)
);
CREATE TRIGGER recovery_invalidation_immutable BEFORE UPDATE OR DELETE
 ON recovery_invalidation_audit FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
