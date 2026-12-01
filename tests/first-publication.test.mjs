import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readFirstPublicationDescriptor, runFirstPublication, verifyFirstPublication } from "../scripts/verify-first-publication.mjs";

const sha = "a".repeat(40);
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const organization = new URL(manifest.repository.url.replace(/^git\+/u, "")).pathname.split("/")[1];
const descriptor = { repository: `${organization}/glob`, packageName: "@plasius/glob", version: "1.0.2" };
const valid = { ...descriptor, descriptor, optIn: "true", credentialPresent: true,
  ref: "refs/heads/main", workflowRef: `${organization}/glob/.github/workflows/cd.yml@refs/heads/main`,
  eventName: "workflow_dispatch", expectedCommitSha: sha, checkedOutSha: sha, workflowSha: sha };
const environment = { GITHUB_REPOSITORY: valid.repository, PACKAGE_NAME: valid.packageName,
  PACKAGE_VERSION: valid.version, FIRST_PUBLICATION: "true", NPM_TOKEN: "synthetic-test-credential",
  GITHUB_REF: valid.ref, GITHUB_WORKFLOW_REF: valid.workflowRef, GITHUB_EVENT_NAME: valid.eventName,
  EXPECTED_SHA: sha, ACTUAL_SHA: sha, GITHUB_SHA: sha };

describe("tokenless release requirements", () => {
  it("refuses even a previously valid credential registration without contacting npm", async () => {
    let requested = false;
    await assert.rejects(verifyFirstPublication(valid, async () => { requested = true; return { status: 404 }; }), /retired/u);
    assert.equal(requested, false);
  });

  it("has no credential or legacy opt-in publishing path", () => {
    const cd = readFileSync(new URL("../.github/workflows/cd.yml", import.meta.url), "utf8");
    assert.doesNotMatch(cd, /first_publication|NPM_TOKEN|NPM_BOOTSTRAP|NODE_AUTH_TOKEN|_authToken/u);
    assert.equal((cd.match(/npm publish /gu) ?? []).length, 1);
  });

  it("builds pack artifacts with all validation but cannot enter publication", () => {
    const cd = readFileSync(new URL("../.github/workflows/cd.yml", import.meta.url), "utf8");
    assert.match(cd, /options:\n\s+- prepare\n\s+- publish\n\s+- pack/u);
    assert.match(cd, /validate_and_pack:\n\s+if: inputs.phase == 'publish' \|\| inputs.phase == 'pack'\n\s+runs-on: ubuntu-latest/u);
    assert.match(cd, /\n {2}publish:\n\s+if: inputs.phase == 'publish'\n\s+needs: validate_and_pack/u);
    const validation = cd.split("\n  validate_and_pack:\n")[1].split("\n  publish:\n")[0];
    assert.doesNotMatch(validation, /environment: production|id-token: write|contents: write|npm publish|gh release|git tag/u);
    for (const gate of ["Enforce exact-main release identity", "Run validation", "Build immutable publication bundle", "Upload immutable package tarball"]) assert.ok(validation.includes(gate));
  });
});

describe("shared first-registration admission", () => {
  for (const [name, version] of [["glob", "1.0.2"], ["learning-runtime", "0.1.2"],
    ["game-runtime", "0.1.0"], ["game-multiplayer", "0.1.0"], ["arcade-games", "0.1.0"]]) {
    it(`refuses the retired exact enrollment for ${name}, including an anonymous 404`, async () => {
      const enrollment = { repository: `${organization}/${name}`, packageName: `@plasius/${name}`, version };
      let requests = 0;
      await assert.rejects(verifyFirstPublication({ ...valid, ...enrollment, descriptor: enrollment,
        workflowRef: `${enrollment.repository}/.github/workflows/cd.yml@refs/heads/main` }, async (url, options) => {
        requests++;
        assert.equal(url, `https://registry.npmjs.org/@plasius%2f${name}`);
        assert.equal(options.redirect, "error");
        assert.deepEqual(options.headers, { accept: "application/json" });
        assert.ok(options.signal instanceof AbortSignal);
        assert.equal(options.signal.aborted, false);
        return { status: 404 };
      }), /retired/u);
      assert.equal(requests, 0);
    });
  }

  for (const override of [
    { descriptor: undefined }, { descriptor: null }, { descriptor: [] }, { descriptor: "bad" },
    { descriptor: {} }, { descriptor: { ...descriptor, extra: true } },
    { descriptor: { ...descriptor, repository: "another-owner/glob" } },
    { descriptor: { ...descriptor, repository: `${organization}/../glob` } },
    { descriptor: { ...descriptor, packageName: "@plasius/other" } },
    { descriptor: { ...descriptor, version: "1.0.3" } },
    { descriptor: { ...descriptor, version: "01.0.2" } },
    { descriptor: { ...descriptor, version: "1.0.2-beta.0" } },
    { repository: `${organization}/schema` }, { packageName: "@plasius/schema" }, { version: "1.0.3" },
    { optIn: "false" }, { optIn: true }, { credentialPresent: false }, { credentialPresent: "true" },
    { ref: "refs/heads/feature" }, { eventName: "push" }, { workflowRef: "other.yml" },
    { expectedCommitSha: "short" }, { expectedCommitSha: undefined },
    { checkedOutSha: "b".repeat(40) }, { workflowSha: "b".repeat(40) },
  ]) {
    it(`rejects invalid admission without a registry request: ${JSON.stringify(override)}`, async () => {
      let requested = false;
      await assert.rejects(verifyFirstPublication({ ...valid, ...override }, async () => {
        requested = true; return { status: 404 };
      }), /retired/u);
      assert.equal(requested, false);
    });
  }

  for (const status of [200, 301, 302, 401, 403, 410, 429, 500, undefined]) {
    it(`refuses registry status ${status}`, async () => {
      let requested = false;
      await assert.rejects(verifyFirstPublication(valid, async () => { requested = true; return { status }; }), /retired/u);
      assert.equal(requested, false);
    });
  }

  it("refuses before any network, redirect or timeout operation", async () => {
    const original = AbortSignal.timeout;
    const deadlines = [];
    AbortSignal.timeout = value => { deadlines.push(value); return original(value); };
    try {
      for (const error of [new TypeError("network"), new TypeError("redirect"), new DOMException("timeout", "TimeoutError")]) {
        await assert.rejects(verifyFirstPublication(valid, async () => { throw error; }));
      }
      assert.deepEqual(deadlines, []);
    } finally { AbortSignal.timeout = original; }
  });

  it("loads only a bounded regular enrollment file and closes it on failure", () => {
    const directory = mkdtempSync(join(tmpdir(), "first-publication-descriptor-"));
    const file = join(directory, "descriptor.json");
    try {
      assert.throws(() => readFirstPublicationDescriptor(file));
      writeFileSync(file, JSON.stringify(descriptor));
      assert.deepEqual(readFirstPublicationDescriptor(file), descriptor);
      symlinkSync(file, join(directory, "link.json"));
      assert.throws(() => readFirstPublicationDescriptor(join(directory, "link.json")));
      assert.throws(() => readFirstPublicationDescriptor(directory));
      writeFileSync(file, " ".repeat(2049));
      assert.throws(() => readFirstPublicationDescriptor(file));
      writeFileSync(file, "{");
      assert.throws(() => readFirstPublicationDescriptor(file));
      writeFileSync(file, JSON.stringify(descriptor));
      assert.deepEqual(readFirstPublicationDescriptor(file), descriptor);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("refuses without reading credentials, descriptors or injected admission", async () => {
    const reports = [];
    const forbidden = () => { throw new Error("synthetic private credential detail"); };
    const env = new Proxy({}, { get: forbidden });
    const options = { readDescriptor: forbidden, verify: forbidden, report: message => reports.push(message) };
    assert.equal(await runFirstPublication(env, options), 1);
    assert.equal(await runFirstPublication(environment, options), 1);
    assert.equal(await runFirstPublication({}, options), 1);
    assert.deepEqual(reports, Array(3).fill("First-publication verification failed; credential registration is retired.\n"));
  });

  it("actual CLI rejects an unenrolled package before network access", () => {
    const directory = mkdtempSync(join(tmpdir(), "first-publication-cli-"));
    try {
      const result = spawnSync(process.execPath, [new URL("../scripts/verify-first-publication.mjs", import.meta.url).pathname], {
        cwd: directory, encoding: "utf8", env: { PATH: process.env.PATH, NPM_TOKEN: "" },
      });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /^First-publication verification failed;/u);
      assert.doesNotMatch(result.stderr, /ENOENT|npmrc|synthetic/u);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

const workflow = readFileSync(new URL("../.github/workflows/cd.yml", import.meta.url), "utf8");
const stepName = "      - name: Publish package through npm OIDC\n";
const step = workflow.split(stepName)[1]?.split("\n      - name:")[0] ?? "";
const body = step.split("        run: |\n")[1]?.split("\n").map(line => line.replace(/^ {10}/u, "")).join("\n");

describe("shared registration workflow isolation", () => {
  it("allows only production OIDC and ignores runner owner-session configuration", () => {
    assert.ok(step.includes("if: steps.release.outputs.should_publish_npm == 'true'"));
    assert.ok(step.includes('NPM_CONFIG_USERCONFIG="${NPM_CONFIG_DIRECTORY}/user.npmrc"'));
    assert.ok(step.includes('NPM_CONFIG_GLOBALCONFIG="${NPM_CONFIG_DIRECTORY}/global.npmrc"'));
    assert.doesNotMatch(readFileSync(new URL("../.npmrc", import.meta.url), "utf8"), /_auth|password|username|token/iu);
    assert.doesNotMatch(step, /continue-on-error/u);
    assert.doesNotMatch(workflow, /first_publication|secrets\.NPM|_authToken|NODE_AUTH_TOKEN/u);
    assert.match(workflow, /publish:\n\s+if: inputs.phase == 'publish'\n\s+needs: validate_and_pack\n\s+runs-on: ubuntu-latest\n\s+environment: production/u);
    assert.match(workflow.split("\n  publish:\n")[1], /id-token: write/u);
  });

  for (const optIn of ["false", "true"]) {
    it(`never forwards obsolete opt-in ${optIn} through the actual dispatch shell`, () => {
      const dispatch = workflow.split("      - name: Dispatch exact-main publish run\n")[1]?.split("\n  validate_and_pack:")[0] ?? "";
      const script = dispatch.split("        run: |\n")[1]?.split("\n").map(line => line.replace(/^ {10}/u, "")).join("\n");
      assert.ok(script);
      const directory = mkdtempSync(join(tmpdir(), "first-publication-dispatch-"));
      const marker = join(directory, "dispatch.json");
      try {
        // Model jq's JSON-object/--arg boundary; execute the real shell forwarding
        // without requiring the hosted publisher's system jq on CI/test machines.
        // Resolve the actual expression rather than hard-coding a successful payload.
        const jsonTool = join(directory, "json-tool.cjs");
        writeFileSync(jsonTool, String.raw`
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
assert.equal(args.shift(), '-n');
const values = new Map();
while (args[0] === '--arg') {
  args.shift();
  const name = args.shift(), value = args.shift();
  assert.match(name, /^[a-z_]+$/u);
  assert.equal(values.has(name), false);
  assert.equal(typeof value, 'string');
  values.set(name, value);
}
assert.equal(args.length, 1);
const expression = args[0].replace(/\$([a-z_]+)/gu, (_, name) => {
  assert.equal(values.has(name), true);
  return JSON.stringify(values.get(name));
});
process.stdout.write(JSON.stringify(JSON.parse(expression)));
`);
        const mocks = `git() { if [ "$1" = fetch ]; then return 0; elif [ "$1" = rev-parse ]; then printf '%s' "$EXPECTED_SHA"; else return 99; fi; }\ngh() { [ "$1" = api ] && [ "$2" = -X ] && [ "$3" = POST ] || return 99; cat > "$DISPATCH_MARKER"; }\njq() { "$TEST_NODE" "$TEST_JSON_TOOL" "$@"; }\n`;
        const result = spawnSync("bash", ["-c", mocks + script], { encoding: "utf8", env: {
          PATH: process.env.PATH, EXPECTED_SHA: sha, RELEASE_TAG: "v1.0.2", PREID: "",
          FIRST_PUBLICATION: optIn, GITHUB_REPOSITORY: descriptor.repository, DISPATCH_MARKER: marker,
          TEST_NODE: process.execPath, TEST_JSON_TOOL: jsonTool,
        } });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), { ref: "main", inputs: {
          phase: "publish", bump: "none", preid: "",
          expected_commit_sha: sha, release_tag: "v1.0.2",
        } });
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });
  }

  for (const [fetch, publish, remote, status, published] of [
    ["0", "0", sha, 0, true], ["0", "17", sha, 17, true],
    ["1", "0", sha, 1, false], ["0", "0", "b".repeat(40), 1, false],
  ]) {
    it(`preserves OIDC shell failure handling for fetch=${fetch}, publish=${publish}, main=${remote}`, () => {
      assert.ok(body, "OIDC publish shell must exist");
      const revalidation = workflow.split("      - name: Revalidate exact main immediately before npm publication\n")[1].split("\n      - name:")[0];
      const revalidateBody = revalidation.split("        run: |\n")[1].split("\n").map(line => line.replace(/^ {10}/u, "")).join("\n");
      const directory = mkdtempSync(join(tmpdir(), "tokenless-publication-shell-"));
      const marker = join(directory, "published");
      const mocks = `
git() { if [ "$1" = fetch ]; then return "$FETCH_STATUS"; elif [ "$1" = rev-parse ]; then printf '%s' "$REMOTE_SHA"; else return 99; fi; }
npm() {
  [ "$1" = publish ] && [ "$2" = ./sealed.tgz ] && [ "$3" = --ignore-scripts ] || return 98
  [ "$NPM_CONFIG_USERCONFIG" != "$NPM_CONFIG_GLOBALCONFIG" ] || return 96
  [ -f "$NPM_CONFIG_USERCONFIG" ] && [ ! -s "$NPM_CONFIG_USERCONFIG" ] || return 95
  [ -f "$NPM_CONFIG_GLOBALCONFIG" ] && [ ! -s "$NPM_CONFIG_GLOBALCONFIG" ] || return 94
  command npm --version >/dev/null || return 93
  printf '%s' "$*" > "$PUBLISH_MARKER"
  return "$PUBLISH_STATUS"
}
`;
      try {
        const result = spawnSync("bash", ["-c", mocks + revalidateBody + "\n" + body], { encoding: "utf8", env: {
          PATH: process.env.PATH, EXPECTED_SHA: sha, REMOTE_SHA: remote,
          FETCH_STATUS: fetch, PUBLISH_STATUS: publish, RUNNER_TEMP: directory,
          ACTIONS_ID_TOKEN_REQUEST_URL: "https://synthetic.invalid/oidc", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-request",
          TARBALL: "sealed.tgz", DIST_TAG: "latest", PUBLISH_MARKER: marker,
        } });
        assert.equal(result.status, status, result.stderr);
        assert.equal(existsSync(marker), published);
        if (published) assert.match(readFileSync(marker, "utf8"), /--access public --provenance --registry https:\/\/registry\.npmjs\.org --tag latest/u);
        assert.deepEqual(readdirSync(directory).filter(name => name !== "published"), []);
        assert.doesNotMatch(result.stdout + result.stderr, /synthetic-test-credential/u);
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });
  }

  it("refuses obsolete enrollment even when the compatibility runner receives a successful verifier", async () => {
    let called = false;
    const reports = [];
    assert.equal(await runFirstPublication(environment, { readDescriptor: () => descriptor,
      verify: async () => { called = true; }, report: message => reports.push(message) }), 1);
    assert.equal(called, false);
    assert.equal(reports.length, 1);
  });

  for (const missing of ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) {
    it(`refuses publication when ${missing} is unavailable`, () => {
      const env = { PATH: process.env.PATH, ACTIONS_ID_TOKEN_REQUEST_URL: "https://synthetic.invalid/oidc", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-request" };
      delete env[missing];
      const result = spawnSync("bash", ["-c", 'npm() { echo "unexpected publish"; return 99; };\n' + body], { encoding: "utf8", env });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /OIDC is unavailable/u);
    });
  }
});
