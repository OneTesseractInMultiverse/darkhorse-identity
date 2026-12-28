import { readdir, readFile } from "node:fs/promises";
import {
  migrationDirectory,
  migrationInventoryErrors,
} from "./lib/migration-inventory.mjs";

const inventory = "docs/implementation-status.md";
try {
  const [document, entries] = await Promise.all([
    readFile(inventory, "utf8"),
    readdir(migrationDirectory, { withFileTypes: true }),
  ]);
  const files = entries
    .filter((entry) => entry.name.endsWith(".sql"))
    .map((entry) => {
      if (!entry.isFile())
        throw new Error(`Expected a regular migration file: ${entry.name}.`);
      return entry.name;
    });
  const errors = migrationInventoryErrors(files, document);
  if (errors.length) throw new Error(errors.join("\n"));
  console.log(
    `Migration inventory matches all ${files.length} forward migrations.`,
  );
} catch (error) {
  console.error(
    `Migration inventory check failed (${inventory}).\n${error.message}`,
  );
  process.exitCode = 1;
}
