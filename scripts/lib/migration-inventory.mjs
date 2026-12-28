export const migrationDirectory = "crates/adapters/migrations";

// The linked column heading and version cells are the inventory. Descriptions
// and unrelated tables can change independently of the migration filenames.
export function migrationInventoryErrors(names, markdown) {
  const errors = [];
  const files = new Map();
  for (const name of names.toSorted()) {
    const version = /^(\d{4})_.+\.sql$/.exec(name)?.[1];
    if (!version || version === "0000" || name.endsWith(".down.sql")) {
      errors.push(`Invalid forward migration filename: ${name}.`);
    } else if (files.has(version)) {
      errors.push(
        `Duplicate migration version: ${files.get(version)} and ${name}.`,
      );
    } else files.set(version, name);
  }
  if (!files.size) errors.push("No forward migrations found.");

  const sections = markdown.split(/^<!-- migration-inventory -->\r?$/m);
  if (sections.length !== 2)
    return [...errors, "Expected one <!-- migration-inventory --> marker."];
  const [heading, divider, ...rows] = sections[1].trimStart().split(/\r?\n/);
  const link = /^\|\s*\[(\d+)\b[^\]]*\]\(([^)]+)\)\s*\|/.exec(heading);
  if (!link || link[2] !== `../${migrationDirectory}`) {
    errors.push(
      `Expected a version count linked to ../${migrationDirectory} in the table heading.`,
    );
  } else if (Number(link[1]) !== files.size) {
    errors.push(`Migration count is ${link[1]}, expected ${files.size}.`);
  }
  if (!/^\|\s*:?-+:?\s*\|\s*:?-+:?\s*\|$/.test(divider))
    errors.push("Expected a two-column migration table.");

  const listed = new Set();
  for (const row of rows) {
    if (!row.trim()) break;
    const match = /^\|\s*`(\d{4})`(?:–`(\d{4})`)?\s*\|.+\|$/.exec(row);
    if (!match || (match[2] && match[2] < match[1])) {
      errors.push(`Invalid migration row: ${row}`);
      continue;
    }
    const last = Number(match[2] ?? match[1]);
    for (let n = Number(match[1]); n <= last; n++) {
      const version = String(n).padStart(4, "0");
      if (listed.has(version))
        errors.push(`Duplicate inventory version ${version}.`);
      if (!files.has(version))
        errors.push(`Unknown inventory version ${version}.`);
      listed.add(version);
    }
  }
  for (const [version, name] of files) {
    if (!listed.has(version))
      errors.push(`Missing migration ${name} from inventory.`);
  }
  return errors;
}
