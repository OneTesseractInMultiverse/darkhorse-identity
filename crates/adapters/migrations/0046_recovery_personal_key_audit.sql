-- Offline recovery has no actor session. Retain a signed batch reference
-- separately from the immutable per-key history of browser operations.
CREATE TABLE recovery_personal_key_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 operation uuid NOT NULL CHECK (operation <> '00000000-0000-0000-0000-000000000000'),
 completion_sha256 bytea NOT NULL CHECK (octet_length(completion_sha256) = 32),
 approval_sha256 bytea NOT NULL CHECK (octet_length(approval_sha256) = 32),
 personal_keys smallint NOT NULL CHECK (personal_keys BETWEEN 1 AND 100),
 occurred_ms bigint NOT NULL CHECK (occurred_ms >= 0)
);
CREATE TRIGGER recovery_personal_key_immutable BEFORE UPDATE OR DELETE
 ON recovery_personal_key_audit FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
