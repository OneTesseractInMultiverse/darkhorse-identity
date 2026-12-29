-- Each signed approval covers one kind of secret. Record only the batch
-- counts and recovery evidence, leaving registration history intact.
CREATE TABLE recovery_secret_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 operation uuid NOT NULL CHECK (operation <> '00000000-0000-0000-0000-000000000000'),
 completion_sha256 bytea NOT NULL CHECK (octet_length(completion_sha256) = 32),
 approval_sha256 bytea NOT NULL CHECK (octet_length(approval_sha256) = 32),
 client_secrets smallint NOT NULL,
 resource_secrets smallint NOT NULL,
 occurred_ms bigint NOT NULL CHECK (occurred_ms >= 0),
 CHECK ((client_secrets BETWEEN 1 AND 100 AND resource_secrets = 0)
     OR (resource_secrets BETWEEN 1 AND 100 AND client_secrets = 0))
);
CREATE TRIGGER recovery_secret_immutable BEFORE UPDATE OR DELETE
 ON recovery_secret_audit FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
