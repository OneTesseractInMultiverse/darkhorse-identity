import assert from "node:assert/strict";
import { test } from "node:test";
import { migrationInventoryErrors } from "../../lib/migration-inventory.mjs";

const migrations = ["0003_last.sql", "0001_first.sql", "0002_next.sql"];
const inventory = `# Status

| Other table | Purpose |
| --- | --- |
| \`0099\` | Unrelated |

<!-- migration-inventory -->

| [3 versions](../crates/adapters/migrations) | Introduced state |
| --- | --- |
| \`0001\`–\`0002\` | First two versions |
| \`0003\` | Later changes |

Text about \`0004\` outside the table.`;

function errors(text, names = migrations) {
  return migrationInventoryErrors(names, text).join("\n");
}

test("checks only the marked table, independent of file order and descriptive text", () => {
  const edited = inventory
    .replace("First two versions", "New wording")
    .replaceAll("\n", "\r\n");
  assert.equal(errors(edited), "");
});

test("reports a missing migration by version and filename even with the right total", () => {
  const missing = inventory.replace("–`0002`", "");
  assert.match(errors(missing), /missing.*0002_next\.sql/i);
});

test("identifies overlapping ranges even when the total still matches", () => {
  const changed = inventory.replace("`0003`", "`0002`");
  assert.match(errors(changed), /duplicate.*0002/i);
  assert.match(errors(changed), /missing.*0003_last\.sql/i);
});

test("an undocumented gap inside a range is an unknown version", () => {
  const files = ["0001_first.sql", "0003_last.sql"];
  const changed = inventory.replace("3 versions", "2 versions");
  assert.match(errors(changed, files), /unknown.*0002/i);
});

test("rejects an outdated count or a link pointing outside the migrations directory", () => {
  assert.match(
    errors(inventory.replace("3 versions", "2 versions")),
    /count.*2.*3/i,
  );
  assert.match(
    errors(inventory.replace("/migrations)", "/migrations-old)")),
    /link.*crates\/adapters\/migrations/i,
  );
});

test("fails on ambiguous inventory markers, invalid version cells and descending ranges", () => {
  assert.match(errors(""), /marker/i);
  assert.match(errors(inventory + "\n" + inventory), /marker/i);
  assert.match(errors(inventory.replace("`0003`", "`3`")), /invalid.*row/i);
  assert.match(
    errors(inventory.replace("`0003`", "`0003`–`0002`")),
    /invalid.*row/i,
  );
});

test("reports malformed source names and both files for a duplicated SQL version", () => {
  const invalid = [
    ...migrations,
    "bad.sql",
    "0001_other.sql",
    "0003_last.down.sql",
    "0000_reserved.sql",
  ];
  assert.match(errors(inventory, invalid), /invalid.*bad\.sql/i);
  assert.match(errors(inventory, invalid), /invalid.*0000_reserved\.sql/i);
  assert.match(errors(inventory, invalid), /invalid.*0003_last\.down\.sql/i);
  assert.match(
    errors(inventory, invalid),
    /duplicate.*0001_first\.sql.*0001_other\.sql/i,
  );
});
