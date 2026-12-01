import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** A deleted enrollment disables registration; never read symlinks or unbounded files. */
export function readFirstPublicationDescriptor(file = ".github/npm-first-publication.json") {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 2048) throw new Error("Invalid first-publication enrollment.");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

/** The legacy credential route is retired, even for previously valid enrollments. */
export async function verifyFirstPublication() {
  throw new Error("First-publication credential admission is retired; use the approved tokenless release workflow.");
}

/** Compatibility entrypoint: never read credentials or invoke injected admission. */
export async function runFirstPublication(...args) {
  const report = args[1]?.report ?? (message => process.stderr.write(message));
  report("First-publication verification failed; credential registration is retired.\n");
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runFirstPublication();
}
