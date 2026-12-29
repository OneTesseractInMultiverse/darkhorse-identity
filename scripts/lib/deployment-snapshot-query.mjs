import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const target = /^dh_recovery_([0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15})$/;
const maxBytes = 24 * 1024;

// Bound both output streams while reading. Diagnostics can contain archive
// data and must never reach the operator. The container timeout survives a
// disconnected host Docker client.
async function query(stack, args, { input, signal }) {
  const process = execute("docker", [...stack.args, ...args], {
    env: stack.env,
    signal,
    maxBuffer: maxBytes,
    killSignal: "SIGKILL",
  });
  process.child.stdin.on("error", () => {});
  process.child.stdin.end(input);
  const { stdout } = await process;
  return { code: 0, stdout };
}

// Called only after pg_restore succeeds and before the existing login closes.
export async function readQuarantinedSnapshot(
  stack,
  database,
  options,
  connect = query,
  sql,
  decode,
  label,
) {
  const name = typeof database === "string" && target.exec(database);
  if (!name) throw new Error("Invalid recovery database name.");
  const owner = "dh_restore_" + name[1];
  const deadline = AbortSignal.timeout(40_000);
  const signal = options.signal ?? stack.signal;
  const cancellation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    cancellation.throwIfAborted();
    const { code, stdout } = await connect(
      stack,
      [
        "exec",
        "-T",
        "--user",
        "65534:65534",
        "-e",
        "PGCONNECT_TIMEOUT=5",
        "-e",
        "PGOPTIONS=-c search_path=pg_catalog,pg_temp -c default_transaction_read_only=on -c row_security=off -c constraint_exclusion=off -c lock_timeout=3s -c statement_timeout=15s -c transaction_timeout=25s",
        "postgres",
        "timeout",
        "--kill-after=3s",
        "30s",
        "psql",
        "-X",
        "-w",
        "-qAt",
        "-U",
        database,
        "-d",
        database,
        "-v",
        "ON_ERROR_STOP=1",
      ],
      {
        input: sql(owner),
        signal: cancellation,
      },
    );
    cancellation.throwIfAborted();
    if (
      code === 0 &&
      typeof stdout === "string" &&
      Buffer.byteLength(stdout) <= maxBytes
    )
      return decode(stdout);
  } catch {
    // Includes cancellation, timeout, oversized output and invalid fields.
  }
  throw new Error(`Cannot confirm ${label} for ${database}.`);
}
