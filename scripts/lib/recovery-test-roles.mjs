import assert from "node:assert/strict";
import { createHash, randomUUID, sign } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// Keep each role below 256 capabilities. Only the total number of distinct
// (role, capability) pairs in this second application exceeds the review bound.
async function seedOverflowScope(query, principal) {
  const application = randomUUID();
  const first = randomUUID();
  const second = randomUUID();
  await query(`BEGIN;
    SELECT singleton FROM security_state WHERE singleton FOR UPDATE;
    INSERT INTO applications(id,name,owner_id,active)
      VALUES ('${application}','Oversized role review','${principal}',true);
    INSERT INTO roles(id,name) VALUES
      ('${first}','First overflow role'), ('${second}','Second overflow role');
    INSERT INTO role_applications(application_id,role_id) VALUES
      ('${application}','${first}'), ('${application}','${second}');
    -- Saturate the inventory without granting any additional capabilities.
    -- Only the first 129 are bound to the overflow application below.
    INSERT INTO capabilities(id,permission_key,meaning)
      SELECT gen_random_uuid(), 'recovery.overflow.' || n, 'Overflow fixture'
      FROM generate_series(1,10000) AS fixture(n);
    INSERT INTO capability_applications(application_id,capability_id)
      SELECT '${application}', c.id FROM generate_series(1,129) AS fixture(n)
      JOIN capabilities c ON c.permission_key = 'recovery.overflow.' || n;
    INSERT INTO role_capabilities(role_id,capability_id)
      SELECT '${first}'::uuid, capability_id FROM capability_applications
      WHERE application_id='${application}'
      UNION ALL
      (SELECT '${second}'::uuid, capability_id FROM capability_applications
       WHERE application_id='${application}' ORDER BY capability_id LIMIT 128);
    INSERT INTO principal_roles(principal_id,application_id,role_id) VALUES
      ('${principal}','${application}','${first}'),
      ('${principal}','${application}','${second}');
    COMMIT;`);
  async function assertRows(database) {
    assert.equal(
      await query(
        `SELECT count(DISTINCT role_id), count(DISTINCT capability_id), count(*)
         FROM public.principal_roles
         JOIN public.role_applications USING (application_id, role_id)
         JOIN public.role_capabilities USING (role_id)
         JOIN public.capability_applications USING (application_id, capability_id)
         WHERE principal_id='${principal}' AND application_id='${application}'`,
        database,
      ),
      "2|129|257",
      "all 257 assigned pairs must be bound to the selected application",
    );
  }
  await assertRows("darkhorse");
  return {
    selectors: {
      RECOVERY_REVIEW_PRINCIPAL: principal,
      RECOVERY_REVIEW_APPLICATION: application,
    },
    assertRows,
  };
}

export async function seedRecoveryRoles(query) {
  // This member has no credentials. The bootstrap administrator stays eligible.
  const principal = randomUUID();
  const application = randomUUID();
  const [approved, withdrawn] = [randomUUID(), randomUUID()].sort();
  const [readId, writeId] = [randomUUID(), randomUUID()].sort();
  const retained = { role_id: approved, capability_id: readId };
  const removed = { role_id: approved, capability_id: writeId };
  const shared = { role_id: withdrawn, capability_id: readId };
  const assignmentScope = `principal_id='${principal}' AND application_id='${application}'`;
  await query(`BEGIN;
    SELECT singleton FROM security_state WHERE singleton FOR UPDATE;
    INSERT INTO principals(id,email,first_name,last_name,active)
      VALUES ('${principal}','recovery-${principal}@example.invalid','Recovery','Fixture',true);
    INSERT INTO platform_administrators(principal_id) VALUES ('${principal}');
    INSERT INTO applications(id,name,owner_id,active)
      VALUES ('${application}','Role review fixture','${principal}',true);
    INSERT INTO roles(id,name) VALUES
      ('${approved}','Retained assignment'), ('${withdrawn}','Withdrawn assignment');
    INSERT INTO role_applications(application_id,role_id) VALUES
      ('${application}','${approved}'), ('${application}','${withdrawn}');
    INSERT INTO capabilities(id,permission_key,meaning) VALUES
      ('${readId}','recovery.read','Read fixture'), ('${writeId}','recovery.write','Write fixture');
    INSERT INTO capability_applications(application_id,capability_id) VALUES
      ('${application}','${readId}'), ('${application}','${writeId}');
    INSERT INTO role_capabilities(role_id,capability_id) VALUES
      ('${approved}','${readId}'), ('${approved}','${writeId}'), ('${withdrawn}','${readId}');
    INSERT INTO principal_roles(principal_id,application_id,role_id) VALUES
      ('${principal}','${application}','${approved}'),
      ('${principal}','${application}','${withdrawn}');
    COMMIT;`);
  const read = async (database) =>
    JSON.parse(
      await query(
        `SELECT json_build_object(
      'principal_revision', p.revision::text, 'policy_revision', s.policy_revision::text,
      'principal_active', p.active, 'application_active', a.active,
      'platform_administrator', EXISTS(SELECT FROM public.platform_administrators WHERE principal_id=p.id),
      'role_ids', ARRAY(SELECT role_id FROM public.principal_roles WHERE ${assignmentScope} ORDER BY role_id),
      'role_capabilities', ARRAY(
        SELECT json_build_object('role_id', role_id, 'capability_id', capability_id)
        FROM public.principal_roles JOIN public.role_capabilities USING (role_id)
        WHERE ${assignmentScope} ORDER BY role_id, capability_id))
      FROM public.principals p CROSS JOIN public.applications a CROSS JOIN public.security_state s
      WHERE p.id='${principal}' AND a.id='${application}' AND s.singleton`,
        database,
      ),
    );
  const overflow = await seedOverflowScope(query, principal);
  const archived = await read("darkhorse");
  assert.deepEqual(archived.role_ids, [approved, withdrawn]);
  assert.deepEqual(archived.role_capabilities, [retained, removed, shared]);
  assert.equal(archived.principal_active, true);
  assert.equal(archived.application_active, true);
  assert.equal(archived.platform_administrator, true);
  let current;
  return {
    principal,
    application,
    approved,
    withdrawn,
    retained,
    removed,
    shared,
    archived,
    overflow,
    async withdrawAfterBackup() {
      await query(`BEGIN;
        SELECT singleton FROM security_state WHERE singleton FOR UPDATE;
        DELETE FROM principal_roles WHERE ${assignmentScope} AND role_id='${withdrawn}';
        DELETE FROM role_capabilities WHERE role_id='${approved}' AND capability_id='${writeId}';
        DELETE FROM platform_administrators WHERE principal_id='${principal}';
        UPDATE principals SET active=false, revision=revision+1, credential_epoch=credential_epoch+1
          WHERE id='${principal}';
        COMMIT;`);
      current = await read("darkhorse");
      assert.deepEqual(current.role_ids, [approved]);
      assert.deepEqual(current.role_capabilities, [retained]);
      assert.equal(current.principal_active, false);
      assert.equal(current.application_active, true);
      assert.equal(current.platform_administrator, false);
      assert.notEqual(current.principal_revision, archived.principal_revision);
      assert.notEqual(current.policy_revision, archived.policy_revision);
    },
    async assertRows(database, revisionAdvances = 0) {
      assert.deepEqual(
        await read(database),
        {
          ...archived,
          policy_revision: String(
            BigInt(archived.policy_revision) + BigInt(revisionAdvances),
          ),
        },
        "only committed key and secret retirements advance the restored policy revision",
      );
      assert.deepEqual(
        await read("darkhorse"),
        current,
        "review preserves the source's later withdrawals and deactivation",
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
  const { approved, withdrawn, retained, removed, shared } = roles;
  const binding = {
    deployment,
    issuer,
    operation,
    archive_sha256,
    principal_id: roles.principal,
    application_id: roles.application,
  };
  // Construct each independent decision from the fixture IDs, never from a
  // database read or the restore completion record.
  const issued_at = Math.floor(Date.now() / 1000);
  const legacy = {
    ...binding,
    action: "darkhorse.recovery.review-roles.v1",
    approved_role_ids: [approved],
    issued_at,
    expires_at: issued_at + 3600,
  };
  const evidence = {
    ...legacy,
    action: "darkhorse.recovery.review-roles.v2",
    principal_active: false,
    application_active: true,
    platform_administrator: false,
    approved_role_capabilities: [retained],
  };
  const exact = {
    ...evidence,
    principal_active: true,
    platform_administrator: true,
    approved_role_ids: [approved, withdrawn],
    approved_role_capabilities: [retained, removed, shared],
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
  async function compare(label, decision, expected) {
    const digest = await writeApproval(decision);
    const result = await review(paths);
    assert.equal(result.code, 0, label);
    assert.deepEqual(JSON.parse(result.stdout), {
      ...binding,
      principal_revision: roles.archived.principal_revision,
      policy_revision: roles.archived.policy_revision,
      evidence_sha256: digest,
      issued_at,
      expires_at: evidence.expires_at,
      restored_principal_active: true,
      approved_principal_active: decision.principal_active,
      restored_application_active: true,
      approved_application_active: decision.application_active,
      restored_platform_administrator: true,
      approved_platform_administrator: decision.platform_administrator,
      matching_role_ids: exact.approved_role_ids,
      restored_only_role_ids: [],
      approved_only_role_ids: [],
      matching_role_capabilities: exact.approved_role_capabilities,
      restored_only_role_capabilities: [],
      approved_only_role_capabilities: [],
      authority_matches: false,
      ...expected,
    });
    return result.stdout;
  }
  await writeApproval(evidence);
  return {
    selectors: {
      RECOVERY_REVIEW_PRINCIPAL: roles.principal,
      RECOVERY_REVIEW_APPLICATION: roles.application,
    },
    overflow: roles.overflow,
    assertDenied,
    async checkAfterInvalidation(database) {
      await compare("review still reports the sealed import revision", exact, {
        authority_matches: true,
      });
      // Three personal key statements, 201 client rows and three resource statements.
      await roles.assertRows(database, 3 + 201 + 3);
    },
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
      await writeApproval(legacy);
      await assertDenied("a signed role-only approval cannot downgrade review");
      const report = await compare(
        "review the sealed restore against the post-backup decision",
        evidence,
        {
          matching_role_ids: [approved],
          restored_only_role_ids: [withdrawn],
          matching_role_capabilities: [retained],
          restored_only_role_capabilities: [removed, shared],
        },
      );
      const repeated = await review(paths);
      assert.equal(repeated.code, 0);
      assert.equal(
        repeated.stdout,
        report,
        "a fresh process reproduces the exact comparison",
      );
      for (const field of [
        "principal_active",
        "application_active",
        "platform_administrator",
      ]) {
        await compare(`same roles and capabilities, different ${field}`, {
          ...exact,
          [field]: false,
        });
      }
      const extra = randomUUID();
      await compare(
        "an additional role matters even without capabilities",
        { ...exact, approved_role_ids: [approved, withdrawn, extra].sort() },
        { approved_only_role_ids: [extra] },
      );
      const moved = { ...removed, role_id: withdrawn };
      await compare(
        "moving a capability changes authority even with identical roles",
        { ...exact, approved_role_capabilities: [retained, shared, moved] },
        {
          matching_role_capabilities: [retained, shared],
          restored_only_role_capabilities: [removed],
          approved_only_role_capabilities: [moved],
        },
      );
      await compare("every authority field matches", exact, {
        authority_matches: true,
      });
      await roles.assertRows(database);
    },
  };
}
