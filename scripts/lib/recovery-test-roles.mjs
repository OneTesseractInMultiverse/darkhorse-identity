import assert from "node:assert/strict";
import { createHash, randomUUID, sign } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function seedRecoveryRoles(query, principal) {
  assert.match(principal, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const application = randomUUID();
  const approved = randomUUID();
  const withdrawn = randomUUID();
  const assignmentScope = `principal_id='${principal}' AND application_id='${application}'`;
  await query(`BEGIN;
    INSERT INTO applications(id,name,owner_id,active)
      VALUES ('${application}','Role review fixture','${principal}',true);
    INSERT INTO roles(id,name) VALUES
      ('${approved}','Retained assignment'), ('${withdrawn}','Withdrawn assignment');
    INSERT INTO role_applications(application_id,role_id) VALUES
      ('${application}','${approved}'), ('${application}','${withdrawn}');
    INSERT INTO principal_roles(principal_id,application_id,role_id) VALUES
      ('${principal}','${application}','${approved}'),
      ('${principal}','${application}','${withdrawn}');
    COMMIT;`);
  const read = async (database) =>
    JSON.parse(
      await query(
        `SELECT json_build_object(
      'principal_revision', p.revision::text, 'policy_revision', s.policy_revision::text,
      'role_ids', ARRAY(SELECT role_id FROM public.principal_roles WHERE ${assignmentScope} ORDER BY role_id))
      FROM public.principals p CROSS JOIN public.security_state s
      WHERE p.id='${principal}' AND s.singleton`,
        database,
      ),
    );
  const archived = await read("darkhorse");
  assert.deepEqual(archived.role_ids, [approved, withdrawn].sort());
  let current;
  return {
    principal,
    application,
    approved,
    withdrawn,
    archived,
    async withdrawAfterBackup() {
      await query(
        `DELETE FROM principal_roles WHERE ${assignmentScope} AND role_id='${withdrawn}'`,
      );
      current = await read("darkhorse");
      assert.deepEqual(current.role_ids, [approved]);
      assert.notEqual(current.policy_revision, archived.policy_revision);
    },
    async assertRows(database) {
      assert.deepEqual(
        await read(database),
        archived,
        "both restored tuples and their revisions survive review",
      );
      assert.deepEqual(
        await read("darkhorse"),
        current,
        "review preserves the source's later withdrawal",
      );
    },
  };
}

export async function prepareRecoveryRoleReview(
  fixture,
  request,
  roles,
  review,
) {
  const { deployment, issuer, operation, archive_sha256 } = request;
  const binding = {
    deployment,
    issuer,
    operation,
    archive_sha256,
    principal_id: roles.principal,
    application_id: roles.application,
  };
  // The enrolled administrator makes this complete decision after backup.
  // Derive its approved IDs from the fixture's decision independently of either DB.
  const issued_at = Math.floor(Date.now() / 1000);
  const evidence = {
    action: "darkhorse.recovery.review-roles.v1",
    ...binding,
    approved_role_ids: [roles.approved],
    issued_at,
    expires_at: issued_at + 3600,
  };
  const paths = {
    RECOVERY_ROLE_APPROVAL: join(fixture.directory, "role-approval.json"),
    RECOVERY_ROLE_SIGNATURE: join(fixture.directory, "role-approval.sig"),
  };
  async function writeApproval(value, key = fixture.privateKey) {
    const bytes = Buffer.from(JSON.stringify(value) + "\n");
    await writeFile(paths.RECOVERY_ROLE_APPROVAL, bytes, { mode: 0o600 });
    await writeFile(paths.RECOVERY_ROLE_SIGNATURE, sign(null, bytes, key), {
      mode: 0o600,
    });
    return createHash("sha256").update(bytes).digest("hex");
  }
  async function assertDenied(label, overrides) {
    const result = await review({ ...paths, ...overrides });
    assert.ok(Number.isInteger(result.code) && result.code > 0, label);
    assert.equal(result.stdout, "", label);
  }
  const digest = await writeApproval(evidence);
  return {
    selectors: {
      RECOVERY_REVIEW_PRINCIPAL: roles.principal,
      RECOVERY_REVIEW_APPLICATION: roles.application,
    },
    assertDenied,
    async qualify(database) {
      await roles.assertRows(database);
      await assertDenied("missing independent decision", {
        RECOVERY_ROLE_APPROVAL: undefined,
      });
      await assertDenied("missing detached approval signature", {
        RECOVERY_ROLE_SIGNATURE: undefined,
      });
      await assertDenied("the original admission needs its own signature", {
        RECOVERY_SIGNATURE: paths.RECOVERY_ROLE_SIGNATURE,
      });
      await writeApproval(evidence, fixture.other);
      await assertDenied(
        "only the enrolled administrator can approve this scope",
      );
      await writeApproval({ ...evidence, application_id: randomUUID() });
      await assertDenied(
        "another signed application cannot select this snapshot",
      );
      await writeApproval(evidence);
      const result = await review(paths);
      assert.equal(
        result.code,
        0,
        "review the sealed restore with the independent decision",
      );
      assert.deepEqual(JSON.parse(result.stdout), {
        ...binding,
        principal_revision: roles.archived.principal_revision,
        policy_revision: roles.archived.policy_revision,
        evidence_sha256: digest,
        issued_at,
        expires_at: evidence.expires_at,
        matching_role_ids: [roles.approved],
        restored_only_role_ids: [roles.withdrawn],
        approved_only_role_ids: [],
      });
      const repeated = await review(paths);
      assert.equal(repeated.code, 0);
      assert.equal(
        repeated.stdout,
        result.stdout,
        "a fresh process reproduces the exact comparison",
      );
      await roles.assertRows(database);
    },
  };
}
