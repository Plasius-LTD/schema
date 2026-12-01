import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readVersionReservations, runReservationCommand, validateVersionReservations } from "../scripts/release-version-reservations.mjs";

const identity = { packageName: "@plasius/example", repository: "example/example" };
const reservation = {
  version: "0.1.0", reason: "npm-staged-registration",
  stageId: "cc72e0df-23fc-4611-a964-765954ccefad", sourceCommit: "a".repeat(40),
  workflowRunId: 123, workflowRunAttempt: 1, artifactId: 456, sha256: "b".repeat(64),
};
const descriptor = { schemaVersion: 1, ...identity, reservations: [reservation] };
const script = fileURLToPath(new URL("../scripts/release-version-reservations.mjs", import.meta.url));
const prepare = readFileSync(new URL("../.github/workflows/release-prepare.yml", import.meta.url), "utf8");
const cd = readFileSync(new URL("../.github/workflows/cd.yml", import.meta.url), "utf8");

function scratch(run) {
  const root = mkdtempSync(join(tmpdir(), "npm-reservation-test-"));
  const file = join(root, ".github/npm-version-reservations.json");
  mkdirSync(dirname(file));
  try { return run({ root, file }); } finally { rmSync(root, { recursive: true, force: true }); }
}

test("accepts only a complete reservation for the exact package and repository", () => {
  assert.deepEqual(validateVersionReservations(descriptor, identity), ["0.1.0"]);
  assert.deepEqual(validateVersionReservations({ ...descriptor, reservations: [] }, identity), []);
  assert.deepEqual(validateVersionReservations({ ...descriptor, reservations: [{ ...reservation, version: "1.2.3-beta.0+build.12" }] }, identity), ["1.2.3-beta.0"]);
});

for (const invalid of [null, [], {}, { ...descriptor, extra: true }, { ...descriptor, schemaVersion: 2 },
  { ...descriptor, packageName: "@plasius/other" }, { ...descriptor, repository: "other/example" },
  { ...descriptor, reservations: null }, { ...descriptor, reservations: [reservation, reservation] },
  { ...descriptor, reservations: Array.from({ length: 33 }, (_, i) => ({ ...reservation, version: `1.0.${i}` })) },
]) test("rejects malformed, mismatched or duplicate reservation metadata", () => {
  assert.throws(() => validateVersionReservations(invalid, identity), /Invalid npm version reservation metadata/u);
});

for (const override of [null, [], { extra: true }, { version: "01.0.0" }, { version: "1.0" },
  { version: "1.0.0-01" }, { version: "1.0.0; echo private" }, { version: "9007199254740992.0.0" },
  { reason: "manual-override" }, { stageId: "bad" }, { sourceCommit: "short" }, { sha256: "not-a-digest" },
  { workflowRunId: 0 }, { workflowRunAttempt: -1 }, { artifactId: "456" }, { artifactId: Number.MAX_SAFE_INTEGER + 1 },
]) test("rejects incomplete or invalid stage/artifact identity", () => {
  assert.throws(() => validateVersionReservations({ ...descriptor, reservations: [override === null || Array.isArray(override) ? override : { ...reservation, ...override }] }, identity), /Invalid npm version reservation metadata/u);
});

test("rejects invalid expected identities and bounds version length", () => {
  for (const expected of [null, {}, { ...identity, packageName: "../private" }, { ...identity, repository: "../private" }]) {
    assert.throws(() => validateVersionReservations(descriptor, expected));
  }
  assert.throws(() => validateVersionReservations({ ...descriptor, reservations: [{ ...reservation, version: `1.0.0-${"a".repeat(256)}` }] }, identity));
});

test("absence preserves ordinary releases while unreadable, oversized and symlink files fail closed", () => scratch(({ root, file }) => {
  assert.deepEqual(readVersionReservations(file, identity), []);
  writeFileSync(file, JSON.stringify(descriptor));
  assert.deepEqual(readVersionReservations(file, identity), ["0.1.0"]);
  writeFileSync(file, "{");
  assert.throws(() => readVersionReservations(file, identity), /Unable to read valid npm version reservation metadata/u);
  writeFileSync(file, " ".repeat(16_385));
  assert.throws(() => readVersionReservations(file, identity));
  rmSync(file); symlinkSync(join(root, "absent"), file);
  assert.throws(() => readVersionReservations(file, identity));
  rmSync(file); mkdirSync(file);
  assert.throws(() => readVersionReservations(file, identity));
  assert.throws(() => readVersionReservations(file, identity, { open: () => { throw new Error("private file failure"); } }));
}));

test("command boundary exposes only a decision and never file contents or private errors", () => scratch(({ file }) => {
  writeFileSync(file, JSON.stringify(descriptor));
  const invoke = (args, overrides = {}) => {
    const output = [], errors = [];
    const status = runReservationCommand(args, { file, output: line => output.push(line), error: line => errors.push(line), ...overrides });
    return { status, output, errors };
  };
  assert.deepEqual(invoke(["is-reserved", identity.packageName, "0.1.0", identity.repository]), { status: 0, output: ["true\n"], errors: [] });
  assert.deepEqual(invoke(["is-reserved", identity.packageName, "0.1.1", identity.repository]), { status: 0, output: ["false\n"], errors: [] });
  assert.equal(invoke(["assert-publishable", identity.packageName, "0.1.1", identity.repository]).status, 0);
  assert.equal(invoke(["assert-publishable", identity.packageName, "0.1.0", identity.repository]).status, 1);
  for (const args of [[], ["other"], ["is-reserved", identity.packageName, "bad", identity.repository], ["is-reserved", identity.packageName, "0.1.0", identity.repository, "extra"]]) {
    assert.equal(invoke(args).status, 1);
  }
  const failed = invoke(["is-reserved", identity.packageName, "0.1.0", identity.repository], { read: () => { throw new Error("private response"); } });
  assert.equal(failed.status, 1); assert.equal(JSON.stringify(failed).includes("private response"), false);
}));

function workflowSelection({ current = "0.1.0", bump = "patch", reserved = [reservation], prepared = true }) {
  return scratch(({ root, file }) => {
    writeFileSync(file, JSON.stringify({ ...descriptor, reservations: reserved }));
    mkdirSync(join(root, "scripts")); writeFileSync(join(root, "scripts/release-version-reservations.mjs"), readFileSync(script));
    writeFileSync(join(root, "CHANGELOG.md"), prepared ? `## [${current}] - 2026-12-01\n- Actual notes.\n` : "## [Unreleased]\n- Actual notes.\n");
    const start = prepare.indexOf("          CURRENT_RESERVED=");
    const end = prepare.indexOf('          TAG="${TAG_PREFIX}${TARGET_VER}"', start);
    assert.ok(start > 0 && end > start, "Preparation must inspect reserved versions before deciding reuse.");
    const body = prepare.slice(start, end).split("\n").map(line => line.replace(/^ {10}/u, "")).join("\n");
    return spawnSync("bash", ["-c", 'set -euo pipefail\nnpm() { [ "$1" = version ] || return 90; printf "%s" "$2" > version-write; }\n' + body + '\nprintf "TARGET=%s\\n" "$TARGET_VER"'], {
      cwd: root, encoding: "utf8", timeout: 10_000, env: { PATH: process.env.PATH,
        NAME: identity.packageName, GITHUB_REPOSITORY: identity.repository, CURRENT_VER: current,
        BUMP: bump, PREID: "", FILE: "CHANGELOG.md", REGISTRY_VER: "0.0.0-stage", TAG_VER: "",
        CURRENT_PUBLISHED: "false", CURRENT_RELEASE_STATE: "missing", CURRENT_TAG_COMMIT: "",
        CURRENT_SOURCE_COMMIT: "a".repeat(40), PACKAGE_DIRECTORY: ".",
      },
    });
  });
}

test("actual preparation shell bumps a staged current version, but preserves unreserved retries", () => {
  const staged = workflowSelection({}); assert.equal(staged.status, 0, staged.stderr); assert.match(staged.stdout, /TARGET=0\.1\.1/u);
  const retry = workflowSelection({ current: "0.1.1" }); assert.equal(retry.status, 0, retry.stderr); assert.match(retry.stdout, /TARGET=0\.1\.1/u);
  const ordinary = workflowSelection({ current: "2.0.0", reserved: [] }); assert.equal(ordinary.status, 0, ordinary.stderr); assert.match(ordinary.stdout, /TARGET=2\.0\.0/u);
  const bump = workflowSelection({ current: "2.0.0", reserved: [], prepared: false }); assert.equal(bump.status, 0, bump.stderr); assert.match(bump.stdout, /TARGET=2\.0\.1/u);
});

test("actual preparation shell rejects reserved none and a reserved target", () => {
  assert.equal(workflowSelection({ bump: "none" }).status, 1);
  assert.equal(workflowSelection({ reserved: [reservation, { ...reservation, version: "0.1.1" }] }).status, 1);
  const retry = workflowSelection({ current: "0.1.1", bump: "none" }); assert.equal(retry.status, 0, retry.stderr);
});

test("direct publish validates reservations before build and the privileged publisher; pack stays read-only", () => scratch(({ root, file }) => {
  const validation = cd.split("\n  validate_and_pack:\n")[1].split("\n  publish:\n")[0];
  const marker = "      - name: Reject reserved publication version\n";
  const step = validation.split(marker)[1]?.split("\n      - name:")[0];
  assert.ok(step); assert.match(step, /if: inputs.phase == 'publish'/u);
  assert.ok(validation.indexOf(marker) < validation.indexOf("      - name: Run validation"));
  assert.doesNotMatch(validation, /id-token: write|environment: production/u);
  const body = step.split("        run: |\n")[1].split("\n").map(line => line.replace(/^ {10}/u, "")).join("\n");
  mkdirSync(join(root, "scripts")); writeFileSync(join(root, "scripts/release-version-reservations.mjs"), readFileSync(script));
  writeFileSync(file, JSON.stringify(descriptor));
  for (const [version, status] of [["0.1.0", 1], ["0.1.1", 0]]) {
    const result = spawnSync("bash", ["-c", body], { cwd: root, encoding: "utf8", timeout: 10_000,
      env: { PATH: process.env.PATH, PACKAGE_NAME: identity.packageName, PACKAGE_VERSION: version, GITHUB_REPOSITORY: identity.repository } });
    assert.equal(result.status, status, result.stderr);
  }
}));

test("actual CLI rejects invalid input without exposing metadata", () => {
  const result = spawnSync(process.execPath, [script, "unknown"], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 1); assert.equal(result.stdout, "");
  assert.equal(result.stderr, "npm version reservation check failed.\n");
});


test("uses npm's canonical version identity for build metadata and duplicate reservations", () => scratch(({ file }) => {
  const aliased = { ...descriptor, reservations: [{ ...reservation, version: "0.1.0+build.1" }] };
  assert.deepEqual(validateVersionReservations(aliased, identity), ["0.1.0"]);
  assert.throws(() => validateVersionReservations({ ...descriptor, reservations: [reservation, { ...reservation, version: "0.1.0+build.2" }] }, identity));
  writeFileSync(file, JSON.stringify(aliased));
  for (const version of ["0.1.0", "0.1.0+build.1", "0.1.0+build.2"]) {
    assert.equal(runReservationCommand(["assert-publishable", identity.packageName, version, identity.repository], { file, error: () => {} }), 1);
    const output = [];
    assert.equal(runReservationCommand(["is-reserved", identity.packageName, version, identity.repository], { file, output: line => output.push(line) }), 0);
    assert.deepEqual(output, ["true\n"]);
  }
  assert.equal(runReservationCommand(["assert-publishable", identity.packageName, "0.1.0-beta.0+build.1", identity.repository], { file }), 0);
}));
