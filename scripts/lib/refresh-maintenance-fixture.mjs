import { randomUUID } from "node:crypto";

const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const owner = "current_database()='browser_test' AND current_user='postgres'";
const begin = `BEGIN;
SET LOCAL lock_timeout='7s';
SET LOCAL statement_timeout='8s';
DO $$ BEGIN IF NOT (${owner}) THEN RAISE EXCEPTION 'Unexpected fixture database'; END IF; END $$;`;

// The code binds the family's authentication time to an actual browser session.
// Copy the entire binding into expired history, keeping every trigger enabled.
function seed(client, family, code) {
  return `DO $seed$
DECLARE
  s browser_sessions%ROWTYPE;
  c authorization_codes%ROWTYPE;
  f refresh_families%ROWTYPE;
  r refresh_tokens%ROWTYPE;
  a access_tokens%ROWTYPE;
  age_ms CONSTANT bigint := 172800000;
  source uuid;
BEGIN
  SELECT h.* INTO STRICT f FROM refresh_families h
    JOIN authorization_codes k ON k.digest=h.code_digest
    WHERE k.client_id='${client}' AND h.revoked
      AND (SELECT count(*) FROM refresh_tokens WHERE code_digest=h.code_digest)=1;
  source := f.id;
  SELECT * INTO STRICT c FROM authorization_codes WHERE digest=f.code_digest AND consumed;
  SELECT * INTO STRICT s FROM browser_sessions WHERE digest=c.session_digest;
  SELECT * INTO STRICT r FROM refresh_tokens WHERE code_digest=c.digest AND generation=0 AND NOT consumed;
  SELECT * INTO STRICT a FROM access_tokens WHERE code_digest=c.digest AND refresh_generation=0;

  s.digest := sha256(uuid_send(gen_random_uuid()));
  s.public_id := gen_random_uuid();
  s.created_ms := s.created_ms-age_ms;
  s.seen_ms := s.seen_ms-age_ms;
  s.expires_ms := s.expires_ms-age_ms;
  s.revoked := true;
  INSERT INTO browser_sessions SELECT s.*;
  c.digest := ${code};
  c.request_digest := sha256(uuid_send(gen_random_uuid()));
  c.authenticated_ms := s.created_ms;
  c.session_digest := s.digest;
  c.created_ms := c.created_ms-age_ms;
  c.expires_ms := c.expires_ms-age_ms;
  INSERT INTO authorization_codes SELECT c.*;
  f.code_digest := c.digest;
  f.id := '${family}';
  f.created_ms := f.created_ms-age_ms;
  f.expires_ms := f.expires_ms-age_ms;
  f.revoked := false;
  INSERT INTO refresh_families SELECT f.*;
  r.code_digest := c.digest;
  r.digest := sha256(uuid_send(gen_random_uuid()));
  r.created_ms := r.created_ms-age_ms;
  r.expires_ms := r.expires_ms-age_ms;
  INSERT INTO refresh_tokens SELECT r.*;
  a.code_digest := c.digest;
  a.digest := sha256(uuid_send(gen_random_uuid()));
  a.credential_id := gen_random_uuid();
  a.created_ms := a.created_ms-age_ms;
  a.expires_ms := a.expires_ms-age_ms;
  INSERT INTO access_tokens SELECT a.*;
  UPDATE refresh_families SET revoked=true WHERE id=f.id;
  INSERT INTO token_audit(principal_id,client_id,event,occurred_ms,refresh_family_id,refresh_generation)
    SELECT principal_id,client_id,event,occurred_ms-age_ms,f.id,refresh_generation
    FROM token_audit WHERE refresh_family_id=source ORDER BY id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing refresh audit'; END IF;
END $seed$;`;
}

// Hash full rows in PostgreSQL. An orphaned child must remain visible even
// after its family and root code disappear, so never join back to those rows.
function snapshot(code) {
  const fingerprint = (condition) => `encode(sha256(convert_to(
    (jsonb_agg(data ORDER BY data) FILTER (WHERE ${condition}))::text,'UTF8')),'hex')`;
  return `WITH history(target,data) AS (
    SELECT code_digest=${code},to_jsonb(f) FROM refresh_families f
    UNION ALL SELECT code_digest=${code},to_jsonb(r) FROM refresh_tokens r
    UNION ALL SELECT code_digest=${code},to_jsonb(a) FROM access_tokens a WHERE refresh_generation IS NOT NULL
    UNION ALL SELECT false,to_jsonb(t) FROM token_audit t
  )
  SELECT count(*) FILTER (WHERE target),coalesce(${fingerprint("target")},'-'),
         ${fingerprint("NOT target")} FROM history HAVING ${owner}`;
}

export function refreshMaintenanceFixture(runSql, client) {
  if (typeof client !== "string" || !uuid.test(client))
    throw new Error("Invalid refresh client.");
  const family = randomUUID();
  const code = `sha256(uuid_send('${family}'::uuid))`;
  const probe = "browser_cleanup_" + family.replaceAll("-", "");
  let baseline;

  async function read(sql, signal) {
    return (await runSql(`COPY (${sql}) TO STDOUT`, { signal })).stdout;
  }
  async function state(signal) {
    const row = await read(snapshot(code), signal);
    const match = /^(3\t[a-f0-9]{64}|0\t-)\t([a-f0-9]{64})\n$/.exec(row);
    if (!match) throw new Error("Unexpected refresh history.");
    return { target: match[1], retained: match[2] };
  }
  async function swept(signal) {
    const current = await state(signal);
    if (
      !baseline ||
      current.retained !== baseline.retained ||
      (current.target !== baseline.target && current.target !== "0\t-")
    )
      throw new Error("Unexpected refresh history change.");
    return current.target !== baseline.target;
  }
  return {
    async prepare(signal) {
      // nextval survives rollback, including a disconnect during pg_sleep.
      await runSql(
        `${begin}
${seed(client, family, code)}
CREATE SEQUENCE ${probe};
CREATE FUNCTION ${probe}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  CASE nextval('${probe}')
    WHEN 1 THEN RAISE EXCEPTION 'Injected refresh cleanup failure';
    WHEN 2 THEN PERFORM pg_sleep(4);
    ELSE RAISE EXCEPTION 'Unexpected refresh cleanup attempt';
  END CASE;
  RETURN OLD;
END $$;
CREATE TRIGGER ${probe} AFTER DELETE ON refresh_families
  FOR EACH ROW WHEN (OLD.id='${family}') EXECUTE FUNCTION ${probe}();
COMMIT;`,
        { signal },
      );
      baseline = await state(signal);
      if (baseline.target === "0\t-")
        throw new Error("Missing expired refresh fixture.");
    },
    async attempts(signal) {
      const row = await read(
        `SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM ${probe} WHERE ${owner}`,
        signal,
      );
      if (!/^(0|[1-9]\d*)\n$/.test(row) || !Number.isSafeInteger(Number(row)))
        throw new Error("Invalid refresh attempt count.");
      return Number(row);
    },
    async paused(signal) {
      const row = await read(
        `SELECT count(*)=1 AND bool_and(clock_timestamp()-query_start < interval '1500 milliseconds')
         AND (SELECT is_called AND last_value=2 FROM ${probe})
         FROM pg_stat_activity WHERE datname=current_database() AND application_name='darkhorse'
            AND state='active' AND wait_event='PgSleep'
            AND query LIKE 'WITH expired AS (%DELETE FROM refresh_families %'
         HAVING ${owner}`,
        signal,
      );
      if (row !== "t\n" && row !== "f\n")
        throw new Error("Invalid refresh pause observation.");
      return row === "t\n";
    },
    async intact(signal) {
      if (await swept(signal))
        throw new Error("Refresh history was removed before retry.");
      return true;
    },
    async cleanup(signal) {
      await runSql(
        `${begin}
DROP TRIGGER IF EXISTS ${probe} ON refresh_families;
DROP FUNCTION IF EXISTS ${probe}();
DROP SEQUENCE IF EXISTS ${probe};
COMMIT;`,
        { signal },
      );
    },
    swept,
  };
}
