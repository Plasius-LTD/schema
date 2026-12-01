import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_FILE = fileURLToPath(new URL("../.github/npm-version-reservations.json", import.meta.url));
const MAX_BYTES = 16_384;
const INVALID = "Invalid npm version reservation metadata.";
const record = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;
const keys = (value, expected) => record(value) && Object.keys(value).length === expected.length
  && expected.every(key => Object.hasOwn(value, key));

function validVersion(value) {
  if (typeof value !== "string" || value.length > 256) return false;
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(value);
  if (!match || match.slice(1, 4).some(part => !Number.isSafeInteger(Number(part)))) return false;
  return !match[4] || match[4].split(".").every(part => !/^[0-9]+$/u.test(part) || /^(?:0|[1-9][0-9]*)$/u.test(part));
}

const versionIdentity = version => version.split("+", 1)[0];

function validIdentity(value) {
  return record(value) && typeof value.packageName === "string" && value.packageName.length <= 214
    && /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/u.test(value.packageName)
    && typeof value.repository === "string" && value.repository.length <= 200
    && /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(value.repository);
}

/** Validate a reviewed reservation record; it grants no registry authority. */
export function validateVersionReservations(document, identity) {
  if (!validIdentity(identity) || !keys(document, ["schemaVersion", "packageName", "repository", "reservations"])
    || document.schemaVersion !== 1 || document.packageName !== identity.packageName || document.repository !== identity.repository
    || !Array.isArray(document.reservations) || document.reservations.length > 32) throw new Error(INVALID);
  const versions = new Set();
  for (const item of document.reservations) {
    if (!keys(item, ["version", "reason", "stageId", "sourceCommit", "workflowRunId", "workflowRunAttempt", "artifactId", "sha256"])
      || !validVersion(item.version) || versions.has(versionIdentity(item.version)) || item.reason !== "npm-staged-registration"
      || typeof item.stageId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(item.stageId)
      || typeof item.sourceCommit !== "string" || !/^[a-f0-9]{40}$/u.test(item.sourceCommit)
      || typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(item.sha256)
      || [item.workflowRunId, item.workflowRunAttempt, item.artifactId].some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error(INVALID);
    versions.add(versionIdentity(item.version));
  }
  return [...versions];
}

/** Read bounded regular-file metadata. Only absence means no reservations. */
export function readVersionReservations(file, identity, { open = openSync } = {}) {
  let fd;
  try {
    try { fd = open(file, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (error) { if (error?.code === "ENOENT") return []; throw error; }
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error(INVALID);
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_BYTES) throw new Error(INVALID);
    return validateVersionReservations(JSON.parse(bytes.toString("utf8")), identity);
  } catch { throw new Error("Unable to read valid npm version reservation metadata."); }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** CLI result contains only the decision; errors never expose metadata or paths. */
export function runReservationCommand(args, { file = DEFAULT_FILE, read = readVersionReservations,
  output = line => process.stdout.write(line), error = line => process.stderr.write(line) } = {}) {
  try {
    const [command, packageName, version, repository] = args;
    const identity = { packageName, repository };
    if (args.length !== 4 || !["is-reserved", "assert-publishable"].includes(command) || !validIdentity(identity) || !validVersion(version)) throw new Error(INVALID);
    const reserved = read(file, identity).includes(versionIdentity(version));
    if (command === "is-reserved") output(`${reserved}\n`);
    else if (reserved) throw new Error(INVALID);
    return 0;
  } catch { error("npm version reservation check failed.\n"); return 1; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runReservationCommand(process.argv.slice(2));
}
