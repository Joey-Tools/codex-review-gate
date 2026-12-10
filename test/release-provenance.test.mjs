import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify as verifyBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  buildCandidate,
  canonicalReleaseAssetSnapshot,
  canonicalReleaseBoundarySnapshot,
  canonicalReleaseInventorySnapshot,
  compareSemver,
  createGitHubAppJwt,
  createPublicationPlan,
  createReleasePlan,
  discoverV2RuntimeModulePaths,
  encodeCanonicalReleaseArchive,
  extractCandidateTransport,
  finalizeProvenance,
  parseSemver,
  parseVerifiedOpenPgpStatus,
  publisherRulesetDiagnosticProjection,
  readGitHubAppInstallation,
  readGitHubAppInstallationRepositories,
  readReleaseManifest,
  validatePublicationPlan,
  validateGitHubSigningKeyInventory,
  validateActionMetadata,
  validatePublisherRulesets,
  validatePublisherRuntimeRulesets,
  validateReleaseBoundaryAdvancement,
  validateReleaseInventoryAdvancement,
  validateDraftPublicationBoundaryTransition,
  validateSigningKeyHome,
  validateTargetReleaseObjects,
  verifyCandidate,
  verifyPublishedAssets,
  writeManifest,
} from "../scripts/generate-action-release-provenance.mjs";

const PRIMARY = "AD403DAB5377F9FA0F7D775EC2844D3367B8A71B";
const SUBKEY = "4DD48552DDEAF6D961769DD4A49827EC48984E2C";
const TARGET_HEAD = "59eeda2af2a7baab3f3f15a59fbbaee015fa6c01";
const WORKFLOW_REF =
  "Joey-Tools/codex-review-gate/.github/workflows/sync-action-subtree.yml@refs/heads/master";
const ACTION_METADATA = readFileSync(new URL("../packages/action/action.yml", import.meta.url), "utf8");
const PUBLISHER_WORKFLOW = readFileSync(
  new URL("../.github/workflows/sync-action-subtree.yml", import.meta.url),
  "utf8",
);
const PROVENANCE_GENERATOR = readFileSync(
  new URL("../scripts/generate-action-release-provenance.mjs", import.meta.url),
  "utf8",
);
const RELEASE_SIGNING_PUBLIC_KEY = `-----BEGIN PGP PUBLIC KEY BLOCK-----

mDMEaowbyBYJKwYBBAHaRw8BAQdAY29ZomqF1Ca0db1zFK6QQSB5UR2wK+mh77cC
6i+Zobu0V0pvZXlUZW5nLUNvZGV4IChGb3IgSm9leS1Ub29scy9jb2RleC1yZXZp
ZXctZ2F0ZS1hY3Rpb24gcmVsZWFzZSBvbmx5KSA8Y29kZXhAbWFoYW5lLm1lPoiT
BBMWCgA7FiEErUA9q1N3+foPfXdewoRNM2e4pxsFAmqMG8gCGwMFCwkIBwICIgIG
FQoJCAsCBBYCAwECHgcCF4AACgkQwoRNM2e4pxtVLAD/UOjJDnO309VsRcwYlbi1
pPP0P+NZkR3HmrLN1bXd3wwA/3vjaTbZtEQGFifJCMbUDDPczkfXWa48wEbzyjif
3j8PtFVKb2V5VGVuZy1Db2RleCAoRm9yIEpvZXlUZW5nL2NvZGV4LXJldmlldy1n
YXRlLWFjdGlvbiByZWxlYXNlIG9ubHkpIDxjb2RleEBtYWhhbmUubWU+iJYEExYK
AD4CGwMFCwkIBwICIgIGFQoJCAsCBBYCAwECHgcCF4AWIQStQD2rU3f5+g99d17C
hE0zZ7inGwUCaow2kwIZAQAKCRDChE0zZ7inGyvAAQDUmwztSXWn+ImXcOWmmjKK
YY7zT3X6nbdLCeFPZO18nwD/ZTVvo5ge7Du/I2U6epsdq7DL0GsBfedO6l4pr8EC
9QG4OARqjBvIEgorBgEEAZdVAQUBAQdAlnj5jeGelfwd8nowsU4u2mN0634NiYdg
fvQVBu4mHHQDAQgHiHgEGBYKACAWIQStQD2rU3f5+g99d17ChE0zZ7inGwUCaowb
yAIbDAAKCRDChE0zZ7inG3R1AQDqu+hYRTHAevMyZ/iooJiYvkLMEk4ceDp7kq8y
oL/X6AEA5QgLb5O1yzywP2LZwr3h4EJ5JGomiqLg1i7pH/OIvwK4MwRqjCK+Fgkr
BgEEAdpHDwEBB0B6uJCtDIMdB8Ts7f2b6ZQ3tGoDJ0BF1DqNL3nbhTm4Z4jvBBgW
CgAgFiEErUA9q1N3+foPfXdewoRNM2e4pxsFAmqMIr4CGwIAgQkQwoRNM2e4pxt2
IAQZFgoAHRYhBE3UhVLd6vbZYXad1KSYJ+xImE4sBQJqjCK+AAoJEKSYJ+xImE4s
0e0A/1XDBldzpvb802mkYdXXzTdwUz8qLDuIYZFvzvLpLwo/AQCIY/AzytqOKItd
CipWc2AK9P8q4CxCSQgoEWLsh3JACfTSAP92wbpsxFL6QR++Z4EI1t0kePBYE2Uz
o9vhFyL26ME6bAEAi0DEqdr3gczrcwfU8JLBtGDNjLoX+yQjvBcZIJ6rgAs=
=sJtz
-----END PGP PUBLIC KEY BLOCK-----`;
const APP_BYPASS = [{
  actor_id: 4700530,
  actor_type: "Integration",
  bypass_mode: "always",
}];

const CONTRACT_FIXTURES = Object.freeze({
  v2_0: Object.freeze({
    manifest_schema: "urn:joey-tools:codex-review-gate:release-manifest:2",
    schema_version: 2,
    release_contract: "codex-review-gate-action-v2.0-contract-v1",
    plan_schema: "codex-review-gate-action-release-plan-v2",
    candidate_schema: "codex-review-gate-action-candidate-v2",
    publication_plan_schema: "codex-review-gate-action-publication-plan-v2",
    provenance_schema: "codex-review-gate-action-release-provenance-v2",
    toolchain: "node20",
    release_schema: 2,
    action_inputs: Object.freeze([]),
  }),
  v2_1: Object.freeze({
    manifest_schema: "urn:joey-tools:codex-review-gate:release-manifest:3",
    schema_version: 3,
    release_contract: "codex-review-gate-action-v2.1-contract-v1",
    plan_schema: "codex-review-gate-action-release-plan-v3",
    candidate_schema: "codex-review-gate-action-candidate-v3",
    publication_plan_schema: "codex-review-gate-action-publication-plan-v3",
    provenance_schema: "codex-review-gate-action-release-provenance-v3",
    toolchain: "node24",
    release_schema: 3,
    action_inputs: Object.freeze([]),
  }),
});

function contractFixture(version) {
  const fixture = CONTRACT_FIXTURES[version];
  assert.ok(fixture, `unknown release contract fixture: ${version}`);
  return fixture;
}

function actionMetadataForToolchain(toolchain) {
  assert.match(ACTION_METADATA, /^  using: node(?:20|24)$/mu, "action metadata fixture must declare a supported Node runtime");
  const rewritten = ACTION_METADATA.replace(/^  using: node(?:20|24)$/mu, `  using: ${toolchain}`);
  return rewritten;
}

const REVIEW_REQUEST_TOKEN_INPUT_PATTERN = /^  review_request_token:\n(?:    [^\n]*\n)+/mu;

function actionMetadataForContract(contract) {
  const policy = contractFixture(contract);
  let metadata = actionMetadataForToolchain(policy.toolchain);
  const tokenInput = metadata.match(REVIEW_REQUEST_TOKEN_INPUT_PATTERN);
  assert.ok(tokenInput, "current Action metadata fixture must declare review_request_token");
  if (!policy.action_inputs.includes("review_request_token")) {
    metadata = metadata.replace(REVIEW_REQUEST_TOKEN_INPUT_PATTERN, "");
  }
  return metadata;
}

test("publisher identity preflight creates a short-lived RS256 App JWT", () => {
  const now = 1_800_000_000;
  const clientId = "Iv23liSyntheticPublisher";
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const token = createGitHubAppJwt({ clientId, privateKey, now });
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  assert.deepEqual(JSON.parse(Buffer.from(parts[0], "base64url")), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(parts[1], "base64url")), {
    iat: now - 60,
    exp: now + 540,
    iss: clientId,
  });
  assert.equal(
    verifyBytes(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      publicKey,
      Buffer.from(parts[2], "base64url"),
    ),
    true,
  );
  const changedClaims = Buffer.from(JSON.stringify({
    iat: now - 60,
    exp: now + 541,
    iss: clientId,
  })).toString("base64url");
  assert.equal(
    verifyBytes(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${changedClaims}`),
      publicKey,
      Buffer.from(parts[2], "base64url"),
    ),
    false,
  );
  const escapedNewlineToken = createGitHubAppJwt({
    clientId,
    privateKey: privateKey.replace(/\n/gu, "\\n"),
    now,
  });
  const escapedParts = escapedNewlineToken.split(".");
  assert.equal(
    verifyBytes(
      "RSA-SHA256",
      Buffer.from(`${escapedParts[0]}.${escapedParts[1]}`),
      publicKey,
      Buffer.from(escapedParts[2], "base64url"),
    ),
    true,
  );
});

test("publisher identity preflight requests installation detail with an in-memory Bearer JWT", async () => {
  const now = 1_800_000_000;
  const clientId = "Iv23liSyntheticPublisher";
  const installationId = "12345678";
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let observed;
  const installation = await readGitHubAppInstallation({
    clientId,
    privateKey,
    installationId,
    now,
    fetchImpl: async (url, options) => {
      observed = { url, options };
      return {
        status: 200,
        text: async () => JSON.stringify({ id: Number(installationId), app_slug: "publisher" }),
      };
    },
  });
  assert.deepEqual(installation, { id: Number(installationId), app_slug: "publisher" });
  assert.equal(observed.url, `https://api.github.com/app/installations/${installationId}`);
  assert.equal(observed.options.method, "GET");
  assert.equal(observed.options.redirect, "error");
  assert.match(observed.options.headers.Authorization, /^Bearer [^.]+\.[^.]+\.[^.]+$/u);
  assert.doesNotMatch(observed.options.headers.Authorization, /^token /u);
  assert.equal(observed.options.headers["X-GitHub-Api-Version"], "2022-11-28");
});

test("publisher identity preflight reports only closed HTTP diagnostics and never reads an error body", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let issuedJwt = null;
  let errorBodyRead = false;
  await assert.rejects(
    readGitHubAppInstallation({
      clientId: "Iv23liSyntheticPublisher",
      privateKey,
      installationId: "12345678",
      now: 1_800_000_000,
      fetchImpl: async (_url, options) => {
        issuedJwt = options.headers.Authorization;
        return {
          status: 401,
          headers: { get: (name) => name === "x-github-request-id" ? issuedJwt : null },
          text: async () => {
            errorBodyRead = true;
            return JSON.stringify({
              message: `rejected ${privateKey} ${issuedJwt} synthetic-installation-token`,
            });
          },
        };
      },
    }),
    (error) => {
      assert.match(
        error.message,
        /failure_code=unauthorized; http_status=401; request_id_present=true/u,
      );
      assert.equal(error.message.includes(privateKey), false);
      assert.equal(error.message.includes(issuedJwt), false);
      assert.equal(error.message.includes(issuedJwt.slice("Bearer ".length)), false);
      assert.equal(error.message.includes("synthetic-installation-token"), false);
      return true;
    },
  );
  assert.equal(errorBodyRead, false);
});

test("publisher identity preflight maps transport errors to a closed failure code", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const errorName = "synthetic-installation-token";
  await assert.rejects(
    readGitHubAppInstallation({
      clientId: "Iv23liSyntheticPublisher",
      privateKey,
      installationId: "12345678",
      now: 1_800_000_000,
      fetchImpl: async () => {
        const error = new Error("not for logs");
        error.name = errorName;
        throw error;
      },
    }),
    (error) => {
      assert.equal(
        error.message,
        "GitHub App installation request failed before an HTTP response (failure_code=transport_error)",
      );
      assert.equal(error.message.includes(errorName), false);
      return true;
    },
  );
});

test("publisher installation repository scope persists only a fixed safe projection", async () => {
  const installationToken = "synthetic-installation-token";
  const expectedRepositoryId = "1239944216";
  const expectedRepository = "JoeyTeng/codex-review-gate-action";
  const temporaryCloneToken = "synthetic-temporary-clone-token";
  const unknownCanary = "synthetic-unknown-repository-field";
  let observed;
  const repositoryScope = await readGitHubAppInstallationRepositories({
    installationToken,
    expectedRepositoryId,
    expectedRepository,
    fetchImpl: async (url, options) => {
      observed = { url, options };
      return {
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({
          total_count: 2,
          repositories: [
            {
              id: 1239944216,
              full_name: expectedRepository,
              temp_clone_token: temporaryCloneToken,
              unknown_canary: unknownCanary,
            },
            {
              id: 1239944217,
              full_name: "JoeyTeng/another-installation-repository",
              temp_clone_token: `${temporaryCloneToken}-second`,
            },
          ],
          unknown_top_level_canary: unknownCanary,
        }),
      };
    },
  });
  assert.deepEqual(repositoryScope, {
    total_count: 2,
    returned_count: 2,
    target_shape_matches_expected: true,
    target_id_matches_expected: true,
    target_full_name_matches_expected: true,
  });
  const persistedProjection = JSON.stringify(repositoryScope);
  for (const secretOrUnknownValue of [
    installationToken,
    temporaryCloneToken,
    unknownCanary,
    "JoeyTeng/another-installation-repository",
  ]) {
    assert.equal(persistedProjection.includes(secretOrUnknownValue), false);
  }
  assert.equal(observed.url, "https://api.github.com/installation/repositories");
  assert.equal(observed.options.headers.Authorization, `Bearer ${installationToken}`);

  let errorBodyRead = false;
  await assert.rejects(
    readGitHubAppInstallationRepositories({
      installationToken,
      expectedRepositoryId,
      expectedRepository,
      fetchImpl: async () => ({
        status: 403,
        headers: { get: (name) => name === "x-github-request-id" ? installationToken : null },
        text: async () => {
          errorBodyRead = true;
          return `forbidden ${installationToken}`;
        },
      }),
    }),
    (error) => {
      assert.equal(
        error.message,
        "GitHub App installation repository scope request failed (failure_code=forbidden; http_status=403; request_id_present=true)",
      );
      assert.equal(error.message.includes(installationToken), false);
      return true;
    },
  );
  assert.equal(errorBodyRead, false);
});

test("publisher installation repository scope reports target mismatches fail closed", async () => {
  const expectedRepositoryId = "1239944216";
  const expectedRepository = "JoeyTeng/codex-review-gate-action";
  for (const {
    label,
    firstRepository,
    targetShapeMatchesExpected,
    targetIdMatchesExpected,
    targetFullNameMatchesExpected,
  } of [
    {
      label: "wrong repository ID",
      firstRepository: { id: 1239944217, full_name: expectedRepository },
      targetShapeMatchesExpected: true,
      targetIdMatchesExpected: false,
      targetFullNameMatchesExpected: true,
    },
    {
      label: "wrong repository full_name",
      firstRepository: { id: 1239944216, full_name: "JoeyTeng/not-the-release-target" },
      targetShapeMatchesExpected: true,
      targetIdMatchesExpected: true,
      targetFullNameMatchesExpected: false,
    },
    {
      label: "malformed first repository",
      firstRepository: [1239944216, expectedRepository],
      targetShapeMatchesExpected: false,
      targetIdMatchesExpected: false,
      targetFullNameMatchesExpected: false,
    },
  ]) {
    const repositoryScope = await readGitHubAppInstallationRepositories({
      installationToken: "synthetic-installation-token",
      expectedRepositoryId,
      expectedRepository,
      fetchImpl: async () => ({
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({
          total_count: 1,
          repositories: [firstRepository],
        }),
      }),
    });
    assert.deepEqual(repositoryScope, {
      total_count: 1,
      returned_count: 1,
      target_shape_matches_expected: targetShapeMatchesExpected,
      target_id_matches_expected: targetIdMatchesExpected,
      target_full_name_matches_expected: targetFullNameMatchesExpected,
    }, label);
  }
});

test("publisher installation repository scope represents malformed and oversized counts fail closed", async () => {
  const expectedRepositoryId = "1239944216";
  const expectedRepository = "JoeyTeng/codex-review-gate-action";
  const repositoryScope = await readGitHubAppInstallationRepositories({
    installationToken: "synthetic-installation-token",
    expectedRepositoryId,
    expectedRepository,
    fetchImpl: async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({
        total_count: 1.5,
        repositories: Array.from({ length: 101 }, (_, index) => ({
          id: index === 0 ? 1239944216 : 1239944217 + index,
          full_name: index === 0 ? expectedRepository : `JoeyTeng/extra-${index}`,
        })),
      }),
    }),
  });
  assert.deepEqual(repositoryScope, {
    total_count: 101,
    returned_count: 101,
    target_shape_matches_expected: true,
    target_id_matches_expected: true,
    target_full_name_matches_expected: true,
  });
});

test("publisher installation repository scope validates expected target parameters before HTTP", async () => {
  let fetchCalled = false;
  const fetchImpl = async () => {
    fetchCalled = true;
    throw new Error("must not run");
  };
  await assert.rejects(
    readGitHubAppInstallationRepositories({
      installationToken: "synthetic-installation-token",
      expectedRepositoryId: "1239944216.0",
      expectedRepository: "JoeyTeng/codex-review-gate-action",
      fetchImpl,
    }),
    /expected repository ID is malformed/u,
  );
  await assert.rejects(
    readGitHubAppInstallationRepositories({
      installationToken: "synthetic-installation-token",
      expectedRepositoryId: "1239944216",
      expectedRepository: "JoeyTeng/codex-review-gate-action/extra",
      fetchImpl,
    }),
    /expected repository is malformed/u,
  );
  assert.equal(fetchCalled, false);
});

test("publisher installation CLI emits a closed JWT failure without creating output", () => {
  const root = mkdtempSync(join(tmpdir(), "release-app-installation-cli-"));
  const output = join(root, "installation.json");
  const malformedPrivateKey = "synthetic-private-key-material";
  try {
    assert.throws(
      () => execFileSync(
        process.execPath,
        [
          new URL("../scripts/generate-action-release-provenance.mjs", import.meta.url).pathname,
          "github-app-installation",
          "--client-id", "Iv23liSyntheticPublisher",
          "--installation-id", "12345678",
          "--output", output,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            RELEASE_PUBLISHER_APP_PRIVATE_KEY: malformedPrivateKey,
          },
        },
      ),
      (error) => {
        assert.equal(error.status, 1);
        assert.equal(error.stdout, "");
        assert.equal(error.stderr, "error: GitHub App JWT generation failed (failure_code=app_jwt_invalid)\n");
        assert.equal(error.stderr.includes(malformedPrivateKey), false);
        return true;
      },
    );
    assert.equal(existsSync(output), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("publisher installation repository scope CLI requires the explicit target before HTTP", () => {
  const root = mkdtempSync(join(tmpdir(), "release-app-installation-scope-cli-"));
  const output = join(root, "repository-scope.json");
  try {
    assert.throws(
      () => execFileSync(
        process.execPath,
        [
          new URL("../scripts/generate-action-release-provenance.mjs", import.meta.url).pathname,
          "github-app-installation-repository-scope",
          "--expected-repository", "JoeyTeng/codex-review-gate-action",
          "--output", output,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            RELEASE_PUBLISHER_APP_INSTALLATION_TOKEN: "synthetic-installation-token",
          },
        },
      ),
      (error) => {
        assert.equal(error.status, 1);
        assert.equal(error.stdout, "");
        assert.equal(error.stderr, "error: --expected-repository-id is required\n");
        return true;
      },
    );
    assert.equal(existsSync(output), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("publisher identity preflight normalizes escaped PEM newlines and closes JWT-construction failures", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const installation = await readGitHubAppInstallation({
    clientId: "Iv23liSyntheticPublisher",
    privateKey: privateKey.replace(/\n/gu, "\\n"),
    installationId: "12345678",
    now: 1_800_000_000,
    fetchImpl: async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ id: 12345678 }),
    }),
  });
  assert.deepEqual(installation, { id: 12345678 });

  const malformedPrivateKey = "synthetic-private-key-material";
  await assert.rejects(
    readGitHubAppInstallation({
      clientId: "Iv23liSyntheticPublisher",
      privateKey: malformedPrivateKey,
      installationId: "12345678",
      now: 1_800_000_000,
      fetchImpl: async () => {
        throw new Error("fetch must not be called for an invalid private key");
      },
    }),
    (error) => {
      assert.equal(
        error.message,
        "GitHub App JWT generation failed (failure_code=app_jwt_invalid)",
      );
      assert.equal(error.message.includes(malformedPrivateKey), false);
      return true;
    },
  );
});

test("publisher identity preflight maps a hostile successful-response body failure to a closed code", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const bodyFailure = new Error(`response stream rejected ${privateKey} synthetic-installation-token`);
  bodyFailure.name = "synthetic-installation-token";
  await assert.rejects(
    readGitHubAppInstallation({
      clientId: "Iv23liSyntheticPublisher",
      privateKey,
      installationId: "12345678",
      now: 1_800_000_000,
      fetchImpl: async () => ({
        status: 200,
        headers: { get: () => null },
        text: async () => { throw bodyFailure; },
      }),
    }),
    (error) => {
      assert.equal(
        error.message,
        "GitHub App installation response could not be read (failure_code=response_body_unreadable)",
      );
      assert.equal(error.message.includes(privateKey), false);
      assert.equal(error.message.includes("synthetic-installation-token"), false);
      return true;
    },
  );
});

test("publisher identity preflight preserves the safe response-size policy diagnostic", async () => {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let bodyRead = false;
  await assert.rejects(
    readGitHubAppInstallation({
      clientId: "Iv23liSyntheticPublisher",
      privateKey,
      installationId: "12345678",
      now: 1_800_000_000,
      fetchImpl: async () => ({
        status: 200,
        headers: { get: (name) => name === "content-length" ? "1048577" : null },
        text: async () => {
          bodyRead = true;
          return "{}";
        },
      }),
    }),
    /GitHub App installation response exceeds the byte limit/u,
  );
  assert.equal(bodyRead, false);

  let cancelCalled = false;
  await assert.rejects(
    readGitHubAppInstallation({
      clientId: "Iv23liSyntheticPublisher",
      privateKey,
      installationId: "12345678",
      now: 1_800_000_000,
      fetchImpl: async () => ({
        status: 200,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => ({ done: false, value: new Uint8Array(1_048_577) }),
            cancel: async () => {
              cancelCalled = true;
              throw new Error("synthetic cancel failure");
            },
          }),
        },
      }),
    }),
    /GitHub App installation response exceeds the byte limit/u,
  );
  assert.equal(cancelCalled, true);
});

test("publisher identity preflight rejects malformed App JWT inputs", () => {
  const { privateKey: rsaPrivateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const { privateKey: ecPrivateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  for (const clientId of ["short", "invalid client id", "x".repeat(129)]) {
    assert.throws(
      () => createGitHubAppJwt({ clientId, privateKey: rsaPrivateKey, now: 1_800_000_000 }),
      /client ID is malformed/u,
    );
  }
  for (const now of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => createGitHubAppJwt({ clientId: "Iv23liSyntheticPublisher", privateKey: rsaPrivateKey, now }),
      /JWT time is invalid/u,
    );
  }
  assert.throws(
    () => createGitHubAppJwt({
      clientId: "Iv23liSyntheticPublisher",
      privateKey: ecPrivateKey,
      now: 1_800_000_000,
    }),
    /private key must be RSA/u,
  );
});

test("publisher workflow inventories the full installation before minting a target-scoped token", () => {
  const extractStep = (name) => PUBLISHER_WORKFLOW.match(
    new RegExp(`      - name: ${name}\\n(?<body>[\\s\\S]*?)(?=\\n      - name: )`, "u"),
  )?.groups?.body;
  const workflowTransitionStep = extractStep("Determine frozen target workflow-transition permission");
  const preInventoryConfigurationStep = extractStep("Validate Publisher App static configuration before inventory");
  const inventoryStep = extractStep("Create inventory-only Publisher App token");
  const identityStep = extractStep("Validate Publisher App identity and full installation scope");
  const tokenStep = extractStep("Create target-scoped publisher token");
  const bindingStep = extractStep("Bind and validate target-scoped publisher token");
  const configureAuthenticationStep = extractStep("Configure target-scoped ephemeral Git authentication");
  const reconcileStep = extractStep("Reconcile release publication");
  assert.ok(workflowTransitionStep, "workflow-transition step must remain present");
  assert.ok(preInventoryConfigurationStep, "pre-inventory configuration step must remain present");
  assert.ok(inventoryStep, "inventory token step must remain present");
  assert.ok(identityStep, "publisher identity step must remain present");
  assert.ok(tokenStep, "target-scoped publisher token step must remain present");
  assert.ok(bindingStep, "target-scoped publisher token binding step must remain present");
  assert.ok(configureAuthenticationStep, "target-scoped Git authentication step must remain present");
  assert.ok(reconcileStep, "publisher reconcile step must remain present");
  assert.ok(
    PUBLISHER_WORKFLOW.indexOf("Determine frozen target workflow-transition permission") <
      PUBLISHER_WORKFLOW.indexOf("Validate Publisher App static configuration before inventory") &&
      PUBLISHER_WORKFLOW.indexOf("Validate Publisher App static configuration before inventory") <
      PUBLISHER_WORKFLOW.indexOf("Create inventory-only Publisher App token") &&
      PUBLISHER_WORKFLOW.indexOf("Create inventory-only Publisher App token") <
      PUBLISHER_WORKFLOW.indexOf("Validate Publisher App identity and full installation scope") &&
      PUBLISHER_WORKFLOW.indexOf("Validate Publisher App identity and full installation scope") <
        PUBLISHER_WORKFLOW.indexOf("Create target-scoped publisher token") &&
      PUBLISHER_WORKFLOW.indexOf("Create target-scoped publisher token") <
        PUBLISHER_WORKFLOW.indexOf("Bind and validate target-scoped publisher token") &&
      PUBLISHER_WORKFLOW.indexOf("Bind and validate target-scoped publisher token") <
        PUBLISHER_WORKFLOW.indexOf("Configure target-scoped ephemeral Git authentication") &&
      PUBLISHER_WORKFLOW.indexOf("Bind and validate target-scoped publisher token") <
        PUBLISHER_WORKFLOW.indexOf("Reconcile release publication"),
    "inventory and post-mint writer scope must pass before target Git authentication or reconciliation",
  );
  assert.match(workflowTransitionStep, /candidate_json="\$RUNNER_TEMP\/release-candidate\/candidate\.json"/u);
  assert.match(workflowTransitionStep, /baseline="docs\/release\/action-v2-repository-baselines\.json"/u);
  assert.match(workflowTransitionStep, /jq -er '\.plan\.target_master_before \| strings' "\$candidate_json"/u);
  assert.match(workflowTransitionStep, /jq -er '\.initial_target_master \| strings' "\$baseline"/u);
  assert.doesNotMatch(workflowTransitionStep, /publication_plan="\$RUNNER_TEMP\/publication-plan\.json"/u);
  assert.doesNotMatch(workflowTransitionStep, /jq -er '\.target_master_before'/u);
  assert.match(workflowTransitionStep, /assembled candidate has no valid frozen target master/u);
  assert.match(workflowTransitionStep, /repository baseline has no valid initial target master/u);
  assert.match(workflowTransitionStep, /requires_workflows_write=true/u);
  assert.match(workflowTransitionStep, /requires_workflows_write=false/u);
  assert.match(workflowTransitionStep, /target commit identities must be full SHA-1 values/u);
  assert.match(preInventoryConfigurationStep, /APP_OWNER: \$\{\{ vars\.RELEASE_PUBLISHER_APP_OWNER \}\}/u);
  assert.match(preInventoryConfigurationStep, /APP_SLUG: \$\{\{ vars\.RELEASE_PUBLISHER_APP_SLUG \}\}/u);
  assert.match(preInventoryConfigurationStep, /static configuration check passed before inventory token minting/u);
  assert.doesNotMatch(preInventoryConfigurationStep, /(?:PRIVATE_KEY|TOKEN|GITHUB_ENV|GITHUB_OUTPUT|GITHUB_STEP_SUMMARY)/u);
  assert.match(inventoryStep, /uses: actions\/create-github-app-token@v3/u);
  assert.match(inventoryStep, /client-id: \$\{\{ vars\.RELEASE_PUBLISHER_APP_CLIENT_ID \}\}/u);
  assert.match(inventoryStep, /^          owner: JoeyTeng$/mu);
  assert.match(inventoryStep, /^          permission-metadata: read$/mu);
  assert.match(inventoryStep, /^          skip-token-revoke: false$/mu);
  assert.doesNotMatch(inventoryStep, /^          repositories:/mu);
  assert.doesNotMatch(inventoryStep, /^          permission-(?:administration|contents):/mu);
  assert.match(tokenStep, /uses: actions\/create-github-app-token@v3/u);
  assert.match(tokenStep, /client-id: \$\{\{ vars\.RELEASE_PUBLISHER_APP_CLIENT_ID \}\}/u);
  assert.match(tokenStep, /^          owner: JoeyTeng$/mu);
  assert.match(tokenStep, /^          repositories: codex-review-gate-action$/mu);
  assert.deepEqual(
    [...tokenStep.matchAll(/^          (permission-[^:]+): (\S+)$/gmu)]
      .map((match) => [match[1], match[2]]),
    [
      ["permission-administration", "read"],
      ["permission-contents", "write"],
      ["permission-metadata", "read"],
    ],
  );
  assert.match(
    tokenStep,
    /permission-workflows: \$\{\{ steps\.publisher-workflow-transition\.outputs\.requires_workflows_write == 'true' && 'write' \|\| '' \}\}/u,
  );
  assert.doesNotMatch(tokenStep, /^          permission-workflows: write$/mu);
  assert.match(tokenStep, /^          skip-token-revoke: false$/mu);
  const identityLines = identityStep.split("\n");
  const appCommandIndex = identityLines.findIndex((line) =>
    line.includes("node scripts/generate-action-release-provenance.mjs github-app-installation"));
  assert.ok(appCommandIndex > 0, "bounded App-JWT command must remain present");
  assert.equal(
    identityLines[appCommandIndex - 1],
    '          RELEASE_PUBLISHER_APP_PRIVATE_KEY="$app_private_key" \\',
  );
  assert.equal(
    identityLines[appCommandIndex],
    "            node scripts/generate-action-release-provenance.mjs github-app-installation \\",
  );
  const executableIdentityStep = identityLines
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  const firstSecretCapture = identityLines.findIndex((line) =>
    line.includes('app_private_key="$APP_PRIVATE_KEY"'));
  assert.ok(firstSecretCapture > 0, "publisher identity step must capture the private key locally");
  for (const command of ["set +x", "set +v", "set +a"]) {
    const commandIndex = identityLines.findIndex((line) => line.trim() === command);
    assert.ok(commandIndex >= 0 && commandIndex < firstSecretCapture, `${command} must precede secret capture`);
  }
  assert.match(identityStep, /Publisher App configuration invariant failed: expected owner JoeyTeng\./u);
  assert.match(identityStep, /Publisher App configuration invariant failed: expected canonical publisher slug\./u);
  assert.match(identityStep, /Publisher App token invariant failed: token app slug does not match the configured publisher slug\./u);
  assert.match(identityStep, /Publisher App token invariant failed: token output has no valid installation ID\./u);
  assert.match(identityStep, /PUBLISHER_WORKFLOW_TRANSITION: \$\{\{ steps\.publisher-workflow-transition\.outputs\.requires_workflows_write \}\}/u);
  assert.match(identityStep, /case "\$PUBLISHER_WORKFLOW_TRANSITION" in/u);
  assert.match(identityStep, /expected_permissions='\{"administration":"read","contents":"write","metadata":"read","workflows":"write"\}'/u);
  assert.match(identityStep, /expected_permissions='\{"administration":"read","contents":"write","metadata":"read"\}'/u);
  assert.match(identityStep, /Publisher App static configuration and token-output checks passed\./u);
  assert.match(identityStep, /--client-id "\$APP_CLIENT_ID"/u);
  assert.match(identityStep, /Publisher App installation fetch starting\./u);
  assert.match(identityStep, /Publisher App installation fetch completed\./u);
  assert.match(identityStep, /Publisher App installation observed \(non-secret\): \$observed_installation/u);
  assert.match(identityStep, /Publisher App installation invariant failed; inspect the non-secret observed identity above\./u);
  assert.match(identityStep, /Publisher App installation metadata check passed\./u);
  assert.match(identityStep, /installation_id_matches_token_output: \(\.id == \$installation_id\)/u);
  assert.match(identityStep, /account_login_matches_configured_owner:/u);
  assert.match(identityStep, /permission_workflows: permission_value\("workflows"\),/u);
  assert.match(identityStep, /workflow_transition_requires_write: \(\$requires_workflows_write == "true"\),/u);
  assert.match(identityStep, /permission_shape_matches_expected: \(\.permissions == \$expected_permissions\)/u);
  assert.match(identityStep, /--argjson expected_permissions "\$expected_permissions"/u);
  assert.match(identityStep, /Publisher App non-transition policy expects no Workflows permission after completed RC readback\./u);
  assert.match(identityStep, /def bounded_event_count:/u);
  assert.match(identityStep, /suspension_state:\s*\(\s*if[\s\S]*?end\s*\),/u);
  const installationSummaryStart = identityStep.indexOf('          observed_installation="$(jq -c \\\n');
  assert.ok(installationSummaryStart >= 0, "publisher installation summary must remain present");
  const installationFilterOpening = "\n            '";
  const installationFilterStart = identityStep.indexOf(
    installationFilterOpening,
    installationSummaryStart,
  );
  assert.ok(installationFilterStart >= 0, "publisher installation summary filter must open");
  const installationFilterEndMarker = "\n            ' \"$installation_file\")\"";
  const installationFilterEnd = identityStep.indexOf(
    installationFilterEndMarker,
    installationFilterStart + installationFilterOpening.length,
  );
  assert.ok(installationFilterEnd >= 0, "publisher installation summary filter must close");
  const installationSummaryFilter = identityStep.slice(
    installationFilterStart + installationFilterOpening.length,
    installationFilterEnd,
  );
  for (const { fixture, expected } of [
    { fixture: {}, expected: "missing" },
    { fixture: { suspended_at: null }, expected: "not_suspended" },
    { fixture: { suspended_at: "2026-09-02T00:00:00Z" }, expected: "suspended" },
  ]) {
    const observed = JSON.parse(execFileSync(
      "jq",
      [
        "-c",
        "--arg", "slug", "codex-review-gate-action-publisher",
        "--arg", "owner", "JoeyTeng",
        "--argjson", "installation_id", "156186692",
        "--argjson", "expected_permissions", JSON.stringify({
          administration: "read",
          contents: "write",
          metadata: "read",
          workflows: "write",
        }),
        "--arg", "requires_workflows_write", "true",
        installationSummaryFilter,
      ],
      { input: `${JSON.stringify(fixture)}\n`, encoding: "utf8" },
    ));
    assert.equal(observed.suspension_state, expected);
  }
  const installationGuardStart = identityStep.indexOf("          if ! jq -e \\\n");
  assert.ok(installationGuardStart >= 0, "publisher installation guard must remain present");
  const installationGuardFilterStart = identityStep.indexOf(
    installationFilterOpening,
    installationGuardStart,
  );
  assert.ok(installationGuardFilterStart >= 0, "publisher installation guard filter must open");
  const installationGuardFileInvocation = identityStep.indexOf(
    "\n            \"$installation_file\" >/dev/null; then",
    installationGuardFilterStart + installationFilterOpening.length,
  );
  assert.ok(installationGuardFileInvocation >= 0, "publisher installation guard filter must close");
  const installationGuardSource = identityStep.slice(
    installationGuardFilterStart + installationFilterOpening.length,
    installationGuardFileInvocation,
  );
  assert.equal(installationGuardSource.at(-1), "\\");
  assert.equal(installationGuardSource.at(-2), " ");
  assert.equal(installationGuardSource.at(-3), "'");
  const installationGuardFilter = installationGuardSource.slice(0, -3);
  const exactThreePermissions = {
    administration: "read",
    contents: "write",
    metadata: "read",
  };
  const exactFourPermissions = { ...exactThreePermissions, workflows: "write" };
  const installationFixture = {
    id: 156186692,
    app_id: 4700530,
    app_slug: "codex-review-gate-action-publisher",
    account: { login: "JoeyTeng", type: "User" },
    repository_selection: "selected",
    suspended_at: null,
    permissions: exactFourPermissions,
    events: [],
  };
  const executeInstallationGuard = (fixture, expectedPermissions) => execFileSync(
    "jq",
    [
      "-e",
      "--arg", "slug", "codex-review-gate-action-publisher",
      "--arg", "owner", "JoeyTeng",
      "--argjson", "installation_id", "156186692",
      "--argjson", "expected_permissions", JSON.stringify(expectedPermissions),
      installationGuardFilter,
    ],
    { input: `${JSON.stringify(fixture)}\n`, encoding: "utf8" },
  );
  assert.equal(executeInstallationGuard(installationFixture, exactFourPermissions).trim(), "true");
  assert.equal(
    executeInstallationGuard(
      { ...installationFixture, permissions: exactThreePermissions },
      exactThreePermissions,
    ).trim(),
    "true",
  );
  for (const [label, permissions] of [
    ["missing workflows", exactThreePermissions],
    ["read workflows", { ...exactThreePermissions, workflows: "read" }],
    ["none workflows", { ...exactThreePermissions, workflows: "none" }],
    ["extra permission", { ...exactFourPermissions, actions: "read" }],
  ]) {
    assert.throws(
      () => executeInstallationGuard({ ...installationFixture, permissions }, exactFourPermissions),
      label,
    );
  }
  assert.doesNotMatch(identityStep, /permission_keys:|events: \(if/u);
  assert.match(identityStep, /Publisher App repository scope query starting\./u);
  assert.match(
    identityStep,
    /github-app-installation-repository-scope[\s\S]*--expected-repository-id 1239944216[\s\S]*--expected-repository "JoeyTeng\/codex-review-gate-action"[\s\S]*--output "\$repository_scope_file"/u,
  );
  assert.match(identityStep, /RELEASE_PUBLISHER_APP_INSTALLATION_TOKEN="\$inventory_installation_token"/u);
  assert.match(identityStep, /keys == \[\s*"returned_count",\s*"target_full_name_matches_expected",\s*"target_id_matches_expected",\s*"target_shape_matches_expected",\s*"total_count"\s*\]/u);
  for (const field of [
    "total_count",
    "returned_count",
    "target_shape_matches_expected",
    "target_id_matches_expected",
    "target_full_name_matches_expected",
  ]) {
    assert.match(identityStep, new RegExp(`\\.${field}`, "u"));
  }
  assert.doesNotMatch(identityStep, /\.repositories\b|\.full_name\b|temp_clone_token/u);
  assert.match(identityStep, /Publisher App repository scope observed \(non-secret\): \$observed_repository_scope/u);
  assert.match(identityStep, /Publisher App repository scope query completed\./u);
  assert.match(identityStep, /Publisher App repository scope invariant failed; inspect the non-secret observed scope above\./u);
  assert.match(identityStep, /Publisher App repository scope check passed\./u);
  assert.doesNotMatch(executableIdentityStep, /app\/installations/u);
  assert.doesNotMatch(executableIdentityStep, /\bgh api\b/u);
  assert.doesNotMatch(executableIdentityStep, /RELEASE_PUBLISHER_APP_INSTALLATION_TOKEN.*GITHUB_ENV/u);
  assert.match(identityStep, /ACTUAL_APP_SLUG: \$\{\{ steps\.publisher-inventory-token\.outputs\.app-slug \}\}/u);
  assert.match(identityStep, /ACTUAL_INSTALLATION_ID: \$\{\{ steps\.publisher-inventory-token\.outputs\.installation-id \}\}/u);
  assert.match(identityStep, /INVENTORY_INSTALLATION_TOKEN: \$\{\{ steps\.publisher-inventory-token\.outputs\.token \}\}/u);
  assert.match(bindingStep, /INVENTORY_APP_SLUG: \$\{\{ steps\.publisher-inventory-token\.outputs\.app-slug \}\}/u);
  assert.match(bindingStep, /INVENTORY_INSTALLATION_ID: \$\{\{ steps\.publisher-inventory-token\.outputs\.installation-id \}\}/u);
  assert.match(bindingStep, /SCOPED_APP_SLUG: \$\{\{ steps\.publisher-token\.outputs\.app-slug \}\}/u);
  assert.match(bindingStep, /SCOPED_INSTALLATION_ID: \$\{\{ steps\.publisher-token\.outputs\.installation-id \}\}/u);
  assert.match(bindingStep, /SCOPED_INSTALLATION_TOKEN: \$\{\{ steps\.publisher-token\.outputs\.token \}\}/u);
  assert.match(bindingStep, /Publisher App scoped-token binding check passed\./u);
  const bindingLines = bindingStep.split("\n");
  const scopedTokenCapture = bindingLines.findIndex((line) =>
    line.includes('scoped_installation_token="$SCOPED_INSTALLATION_TOKEN"'));
  assert.ok(scopedTokenCapture > 0, "binding step must capture the target-scoped token locally");
  for (const command of ["set +x", "set +v", "set +a"]) {
    const commandIndex = bindingLines.findIndex((line) => line.trim() === command);
    assert.ok(commandIndex >= 0 && commandIndex < scopedTokenCapture, `${command} must precede scoped-token capture`);
  }
  assert.match(bindingStep, /unset SCOPED_INSTALLATION_TOKEN/u);
  assert.match(bindingStep, /RELEASE_PUBLISHER_APP_INSTALLATION_TOKEN="\$scoped_installation_token"/u);
  assert.match(
    bindingStep,
    /github-app-installation-repository-scope[\s\S]*--expected-repository-id 1239944216[\s\S]*--expected-repository "JoeyTeng\/codex-review-gate-action"[\s\S]*--output "\$scoped_repository_scope_file"/u,
  );
  assert.match(bindingStep, /unset scoped_installation_token/u);
  assert.match(bindingStep, /Publisher App target-scoped repository scope observed \(non-secret\): \$observed_scoped_repository_scope/u);
  assert.match(bindingStep, /keys == \[\s*"returned_count",\s*"target_full_name_matches_expected",\s*"target_id_matches_expected",\s*"target_shape_matches_expected",\s*"total_count"\s*\]/u);
  assert.match(bindingStep, /\.total_count == 1[\s\S]*\.returned_count == 1[\s\S]*\.target_shape_matches_expected == true[\s\S]*\.target_id_matches_expected == true[\s\S]*\.target_full_name_matches_expected == true/u);
  assert.match(bindingStep, /Publisher App target-scoped repository scope invariant failed; inspect the non-secret observed scope above\./u);
  assert.match(bindingStep, /Publisher App target-scoped repository scope check passed\./u);
  assert.doesNotMatch(bindingStep, /\.repositories\b|\.full_name\b|temp_clone_token/u);
  assert.doesNotMatch(bindingStep, /\bGITHUB_(?:ENV|OUTPUT|STEP_SUMMARY)\b/u);
  assert.match(reconcileStep, /RELEASE_PUBLISHER_TOKEN: \$\{\{ steps\.publisher-token\.outputs\.token \}\}/u);
  assert.match(
    reconcileStep,
    /if \[\[ -n "\$RELEASE_EXISTING_DRAFT_RELEASE_ID" \]\]; then[\s\S]*publish_args\+=\(--existing-draft-release-id "\$RELEASE_EXISTING_DRAFT_RELEASE_ID"\)[\s\S]*release-action-subtree\.sh "\$\{publish_args\[@\]\}"/u,
  );
  assert.doesNotMatch(
    reconcileStep,
    /(?:INVENTORY_INSTALLATION_TOKEN|SCOPED_INSTALLATION_TOKEN|RELEASE_PUBLISHER_APP_INSTALLATION_TOKEN)/u,
  );
});

test("publisher workflow transition reads the frozen candidate receipt rather than the redacted publication plan", () => {
  const workflowTransitionStep = PUBLISHER_WORKFLOW.match(
    /      - name: Determine frozen target workflow-transition permission\n(?<body>[\s\S]*?)(?=\n      - name: )/u,
  )?.groups?.body;
  assert.ok(workflowTransitionStep, "workflow-transition step must remain present");
  const runMarker = "        run: |\n";
  const runStart = workflowTransitionStep.indexOf(runMarker);
  assert.notEqual(runStart, -1, "workflow-transition step must contain a literal run script");
  const transitionScript = workflowTransitionStep
    .slice(runStart + runMarker.length)
    .split("\n")
    .map((line) => line.startsWith("          ") ? line.slice(10) : line)
    .join("\n");

  const runTransition = ({ candidate, baseline }) => {
    const root = mkdtempSync(join(tmpdir(), "release-workflow-transition-"));
    const output = join(root, "github-output");
    try {
      writeJson(join(root, "publication-plan.json"), {
        schema: "codex-review-gate-action-publication-plan-v2",
        candidate: { archive_sha256: "a".repeat(64) },
      });
      writeJson(join(root, "release-candidate", "candidate.json"), candidate);
      writeJson(join(root, "docs", "release", "action-v2-repository-baselines.json"), baseline);
      const stdout = execFileSync("bash", ["-c", transitionScript], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, RUNNER_TEMP: root, GITHUB_OUTPUT: output },
      });
      return { output: readFileSync(output, "utf8"), stdout };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  const candidate = { plan: { target_master_before: TARGET_HEAD } };
  const baseline = { initial_target_master: TARGET_HEAD };
  const initialTransition = runTransition({ candidate, baseline });
  assert.equal(initialTransition.output, "requires_workflows_write=true\n");
  assert.match(initialTransition.stdout, /transition requires Workflows write/u);

  const laterTransition = runTransition({
    candidate: { plan: { target_master_before: "a".repeat(40) } },
    baseline,
  });
  assert.equal(laterTransition.output, "requires_workflows_write=false\n");
  assert.match(laterTransition.stdout, /does not require Workflows write/u);

  assert.throws(
    () => runTransition({ candidate: { plan: {} }, baseline }),
    /assembled candidate has no valid frozen target master/u,
  );
  assert.throws(
    () => runTransition({ candidate, baseline: {} }),
    /repository baseline has no valid initial target master/u,
  );
});

test("publisher dispatch reuses exact push admission and can bind one reviewed Draft id", () => {
  assert.match(PUBLISHER_WORKFLOW, /admission_run_id:[\s\S]*?required: true/u);
  assert.match(PUBLISHER_WORKFLOW, /admission_run_attempt:[\s\S]*?required: true/u);
  assert.match(
    PUBLISHER_WORKFLOW,
    /existing_draft_release_id:[\s\S]*?required: false[\s\S]*?type: string/u,
  );
  assert.match(
    PUBLISHER_WORKFLOW,
    /RELEASE_EXISTING_DRAFT_RELEASE_ID: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.existing_draft_release_id \|\| '' \}\}/u,
  );
  assert.match(
    PUBLISHER_WORKFLOW,
    /if \[\[ -n "\$EXISTING_DRAFT_RELEASE_ID" \]\]; then[\s\S]*existing_draft_release_id must be a safe positive numeric GitHub Release ID when supplied/u,
  );
  assert.match(
    PUBLISHER_WORKFLOW,
    /# shellcheck disable=SC2071 # Fixed-width decimal strings avoid arithmetic overflow\./u,
  );
  assert.match(
    PUBLISHER_WORKFLOW,
    /repos\/\$EXPECTED_REPOSITORY\/actions\/runs\/\$ADMISSION_RUN_ID\/attempts\/\$ADMISSION_RUN_ATTEMPT/u,
  );
  assert.match(PUBLISHER_WORKFLOW, /\.event, \.head_branch, \.head_sha, \.path, \.run_attempt/u);
  assert.match(PUBLISHER_WORKFLOW, /\$run_event" == "push"/u);
  assert.match(PUBLISHER_WORKFLOW, /\$run_head" == "\$SOURCE_SHA"/u);
  assert.match(PUBLISHER_WORKFLOW, /\$run_attempt" == "\$ADMISSION_RUN_ATTEMPT"/u);
  assert.match(
    PUBLISHER_WORKFLOW,
    /actions\/runs\/\$ADMISSION_RUN_ID\/artifacts\?name=\$artifact_name/u,
  );
  assert.match(PUBLISHER_WORKFLOW, /\$artifact_digest" =~ \^sha256:\[0-9a-f\]\{64\}\$/u);
  assert.match(PUBLISHER_WORKFLOW, /artifact-ids: \$\{\{ steps\.dispatch-boundary\.outputs\.artifact-id \}\}/u);
  assert.match(PUBLISHER_WORKFLOW, /run-id: \$\{\{ inputs\.admission_run_id \}\}/u);
  assert.match(PUBLISHER_WORKFLOW, /merge-multiple: true/u);
  assert.match(PUBLISHER_WORKFLOW, /digest-mismatch: error/u);
  assert.match(
    PUBLISHER_WORKFLOW,
    /actual_artifact_digest="sha256:\$\(sha256sum "\$persisted_plan" \| cut -d ' ' -f 1\)"/u,
  );
  assert.match(PUBLISHER_WORKFLOW, /\$actual_artifact_digest" == "\$EXPECTED_ADMISSION_ARTIFACT_DIGEST"/u);
  assert.match(PUBLISHER_WORKFLOW, /name: release-plan-\$\{\{ github\.run_attempt \}\}\.json/u);
  assert.match(PUBLISHER_WORKFLOW, /--admission-before "\$RELEASE_ADMISSION_BEFORE_SHA"/u);
  assert.match(PUBLISHER_WORKFLOW, /--admission-plan "\$persisted_plan"/u);
  assert.match(PUBLISHER_WORKFLOW, /retention-days: 90/u);
});

function ruleset({
  name,
  target = "branch",
  include,
  exclude = [],
  bypass = [],
  ruleTypes,
}) {
  return {
    name,
    enforcement: "active",
    target,
    conditions: { ref_name: { include, exclude } },
    bypass_actors: bypass,
    rules: ruleTypes.map((type) => ({ type })),
  };
}

function productionRulesets() {
  return [
    ruleset({
      name: "publisher-master-update",
      include: ["refs/heads/master"],
      bypass: APP_BYPASS,
      ruleTypes: ["update"],
    }),
    ruleset({
      name: "master-integrity",
      include: ["refs/heads/master"],
      ruleTypes: [
        "deletion",
        "non_fast_forward",
        "required_linear_history",
        "required_signatures",
      ],
    }),
    ruleset({
      name: "freeze-v1-tags",
      target: "tag",
      include: ["refs/tags/v1", "refs/tags/v1.*"],
      ruleTypes: ["creation", "update", "deletion", "non_fast_forward"],
    }),
    ruleset({
      name: "publisher-v2-plus-tags",
      target: "tag",
      include: ["refs/tags/v*"],
      exclude: ["refs/tags/v1", "refs/tags/v1.*"],
      bypass: APP_BYPASS,
      ruleTypes: ["creation", "update", "deletion", "non_fast_forward"],
    }),
  ];
}

function inventoryRecord(path, sha256, size, mode = "100644") {
  return { path, type: "file", mode, size, sha256 };
}

function manifest({
  version = "2.0.0",
  tree = "a".repeat(40),
  files,
  expectedHead = TARGET_HEAD,
  contract = "v2_0",
} = {}) {
  const policy = contractFixture(contract);
  const payloadFiles = files ?? [
    inventoryRecord("action.yml", "b".repeat(64), 85),
    inventoryRecord("package.json", "c".repeat(64), 180),
    inventoryRecord("src/v2/gate-runtime.mjs", "d".repeat(64), 32),
  ];
  return {
    $schema: policy.manifest_schema,
    schema_version: policy.schema_version,
    version,
    contract_versions: {
      toolchain: policy.toolchain,
      release_schema: policy.release_schema,
      status: 2,
      template: 2,
      baseline: 3,
    },
    source: {
      repository: "Joey-Tools/codex-review-gate",
      path: "packages/action",
      tree,
    },
    target: {
      repository: "JoeyTeng/codex-review-gate-action",
      ref: "refs/heads/master",
      expected_head: expectedHead,
      previous_version: "1.5.1",
    },
    files: payloadFiles,
    entrypoint: {
      metadata_path: "action.yml",
      using: policy.toolchain,
      main: "src/v2/gate-runtime.mjs",
    },
    signer: {
      name: "JoeyTeng-Codex",
      email: "codex@mahane.me",
      primary_fingerprint: PRIMARY,
      signing_subkey_fingerprint: SUBKEY,
    },
  };
}

function releaseAsset(id, overrides = {}) {
  return {
    id,
    node_id: `RA_${id}`,
    name: "release-provenance.json",
    state: "uploaded",
    content_type: "application/json",
    size: 123,
    digest: `sha256:${"a".repeat(64)}`,
    created_at: "2026-08-25T12:00:00Z",
    updated_at: "2026-08-25T12:00:00Z",
    url: `https://api.github.com/repos/JoeyTeng/codex-review-gate-action/releases/assets/${id}`,
    browser_download_url:
      "https://github.com/JoeyTeng/codex-review-gate-action/releases/download/v2.0.0/release-provenance.json",
    uploader: {
      id: 4700530,
      node_id: "MDM6QXBwNDcwMDUzMA==",
      login: "codex-review-gate-action-publisher[bot]",
      type: "Bot",
    },
    ...overrides,
  };
}

function publicationBoundary({
  draft,
  immutable,
  targetCommitish = "master",
  assetDigest = `sha256:${"a".repeat(64)}`,
  assetOverrides = {},
  tagObject = "b".repeat(40),
  releaseCommit = "c".repeat(40),
}) {
  const tag = "v2.0.0-rc.2";
  const body = "Signed release of Joey-Tools/codex-review-gate@" + "d".repeat(40) + ".";
  const boundary = JSON.parse(canonicalReleaseBoundarySnapshot({
    id: 101,
    node_id: "RE_101",
    tag_name: tag,
    name: tag,
    body,
    target_commitish: targetCommitish,
    prerelease: true,
    draft,
    immutable,
    author: {
      id: 4700530,
      node_id: "MDM6QXBwNDcwMDUzMA==",
      login: "codex-review-gate-action-publisher[bot]",
      type: "Bot",
    },
    assets: [releaseAsset(101, { digest: assetDigest, ...assetOverrides })],
  }, {
    tag,
    body,
    prerelease: true,
    draft,
    immutable,
  }));
  return {
    ...boundary,
    tag: {
      object: tagObject,
      commit: releaseCommit,
    },
  };
}

function gpg(home, args, options = {}) {
  return execFileSync("gpg", ["--batch", "--homedir", home, ...args], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

function keyFingerprints(home) {
  return gpg(home, ["--with-colons", "--with-subkey-fingerprint", "--list-secret-keys"])
    .split("\n")
    .filter((line) => line.startsWith("fpr:"))
    .map((line) => line.split(":")[9]);
}

function git(repo, args, options = {}) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  }).trim();
}

function gitObjectBytes(repo, type, objectId) {
  return execFileSync("git", ["-C", repo, "cat-file", type, objectId], {
    encoding: null,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function writeRawGitObject(repo, type, bytes) {
  return execFileSync("git", [
    "-C", repo,
    "hash-object",
    "--literally",
    "-w",
    "-t", type,
    "--stdin",
  ], {
    encoding: "utf8",
    input: bytes,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

function appendGitObjectHeader(source, header) {
  return source.replace("\n\n", `\n${header}\n\n`);
}

function duplicateGitObjectHeader(source, name) {
  const match = new RegExp(`^${name} .+$`, "mu").exec(source);
  assert.ok(match, `${name} header must be present in the fixture`);
  return source.replace(`${match[0]}\n`, `${match[0]}\n${match[0]}\n`);
}

function write(path, bytes) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

function writeJson(path, value) {
  write(path, `${JSON.stringify(value, null, 2)}\n`);
}

function replaceRootActionDescription(replacement, metadata = ACTION_METADATA) {
  const rootDescription = /^description:[^\r\n]*$/mu;
  assert.match(metadata, rootDescription, "root Action description fixture must exist");
  const replaced = metadata.replace(rootDescription, replacement);
  assert.notEqual(replaced, metadata, "root Action description fixture must change");
  return replaced;
}

function commit(repo, message) {
  git(repo, ["add", "--all"]);
  git(repo, ["commit", "-q", "-m", message]);
  return git(repo, ["rev-parse", "HEAD"]);
}

function payloadInventory(repo, ref) {
  const raw = execFileSync("git", [
    "-C", repo,
    "ls-tree",
    "-rz",
    "--full-tree",
    "--format=%(objectmode)%x09%(objecttype)%x09%(objectname)%x09%(path)",
    `${ref}:packages/action`,
  ], {
    encoding: null,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return raw
    .subarray(0, raw.at(-1) === 0 ? -1 : undefined)
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const [mode, objectType, objectId, path] = row.split("\t");
      assert.equal(objectType, "blob");
      const bytes = execFileSync("git", ["-C", repo, "cat-file", "blob", objectId], {
        encoding: null,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return inventoryRecord(
        path,
        createHash("sha256").update(bytes).digest("hex"),
        bytes.byteLength,
        mode,
      );
    })
    .sort((left, right) => Buffer.from(left.path).compare(Buffer.from(right.path)));
}

function nulInventoryDigest(records) {
  const hash = createHash("sha256");
  for (const record of records) {
    for (const field of [record.path, record.type, record.mode, String(record.size), record.sha256]) {
      hash.update(field, "utf8");
      hash.update("\0", "binary");
    }
  }
  return hash.digest("hex");
}

function releaseFixture(t, { version = "2.0.0", contract = "v2_0" } = {}) {
  const policy = contractFixture(contract);
  const root = mkdtempSync(join(tmpdir(), "release-provenance-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const targetRepo = join(root, "target");
  mkdirSync(targetRepo);
  git(targetRepo, ["init", "-q", "--initial-branch=master"]);
  git(targetRepo, ["config", "user.name", "JoeyTeng-Codex"]);
  git(targetRepo, ["config", "user.email", "codex@mahane.me"]);
  write(join(targetRepo, "action.yml"), "name: Legacy Action\n");
  const targetHead = commit(targetRepo, "Release codex-review-gate-action v1.5.1");
  git(targetRepo, ["tag", "-a", "v1.5.1", targetHead, "-m", "Release codex-review-gate-action v1.5.1"]);
  const repo = join(root, "source");
  mkdirSync(repo);
  git(repo, ["init", "-q", "--initial-branch=master"]);
  git(repo, ["config", "user.name", "Release Fixture"]);
  git(repo, ["config", "user.email", "release-fixture@example.invalid"]);
  write(join(repo, "packages", "action", "action.yml"), actionMetadataForContract(contract));
  writeJson(join(repo, "packages", "action", "package.json"), {
    name: "codex-review-gate-action",
    version,
    type: "module",
    repository: {
      type: "git",
      url: "git+https://github.com/JoeyTeng/codex-review-gate-action.git",
    },
  });
  write(
    join(repo, "packages", "action", "src", "v2", "gate-runtime.mjs"),
    `export const version = ${JSON.stringify(version)};\n`,
  );
  const payloadCommit = commit(repo, "Install release payload");
  const tree = git(repo, ["rev-parse", `${payloadCommit}:packages/action`]);
  const files = payloadInventory(repo, payloadCommit);
  writeJson(join(repo, "release-manifest.json"), manifest({
    version,
    tree,
    files,
    expectedHead: targetHead,
    contract,
  }));
  const sourceCommit = commit(repo, `Release intent ${version}`);
  const admissionBefore = git(repo, ["rev-parse", `${sourceCommit}^`]);
  const plan = createReleasePlan({
    repo,
    sourceRef: sourceCommit,
    controlRef: sourceCommit,
    admissionBeforeRef: admissionBefore,
  });
  const planPath = join(root, "release-plan.json");
  writeJson(planPath, plan);
  const candidateDir = join(root, "candidate");
  const candidate = buildCandidate({
    repo,
    sourceRef: sourceCommit,
    controlRef: sourceCommit,
    planPath,
    outputDir: candidateDir,
  });
  return {
    root,
    repo,
    targetRepo,
    targetHead,
    sourceCommit,
    plan,
    candidateDir,
    candidate,
    tree,
    files,
    contract,
    policy,
  };
}

function materializeTargetRelease(state, {
  tree = state.tree,
  parent = state.targetHead,
  sourceCommit = state.sourceCommit,
  manifestDigest = state.plan.manifest_sha256,
  tagTarget,
} = {}) {
  git(state.targetRepo, ["fetch", "-q", state.repo, state.sourceCommit]);
  const subject = `Release codex-review-gate-action ${state.plan.immutable_tag}`;
  const message = `${subject}\n\nSource: Joey-Tools/codex-review-gate@${sourceCommit}\nManifest-SHA256: ${manifestDigest}\n`;
  const releaseCommit = execFileSync("git", [
    "-C", state.targetRepo,
    "commit-tree", tree,
    "-p", parent,
  ], {
    encoding: "utf8",
    input: message,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "JoeyTeng-Codex",
      GIT_AUTHOR_EMAIL: "codex@mahane.me",
      GIT_COMMITTER_NAME: "JoeyTeng-Codex",
      GIT_COMMITTER_EMAIL: "codex@mahane.me",
    },
  }).trim();
  git(state.targetRepo, ["tag", "-f", "-a", state.plan.immutable_tag, tagTarget ?? releaseCommit, "-m", subject]);
  return {
    releaseCommit,
    fullTagObject: git(state.targetRepo, ["rev-parse", `refs/tags/${state.plan.immutable_tag}`]),
  };
}

function createCandidateTransport(state, path) {
  execFileSync("tar", [
    "--format=ustar",
    "-cf", path,
    "-C", state.candidateDir,
    "candidate.json",
    state.candidate.archive.name,
  ], { stdio: ["ignore", "pipe", "pipe"] });
}

test("SemVer policy emits only an immutable tag for prereleases", () => {
  assert.deepEqual(parseSemver("2.0.0-rc.1"), {
    version: "2.0.0-rc.1",
    major: 2,
    minor: 0,
    patch: 0,
    prerelease: "rc.1",
    immutableTag: "v2.0.0-rc.1",
    majorAlias: null,
  });
});

test("SemVer policy emits one floating alias for every future stable major", () => {
  assert.equal(parseSemver("3.4.5").majorAlias, "v3");
  assert.equal(parseSemver("10.0.0").majorAlias, "v10");
  assert.throws(() => parseSemver("1.9.0"), /new v1 releases are forbidden/u);
  assert.throws(() => parseSemver("v2.0.0"), /canonical SemVer/u);
});

test("SemVer comparison preserves huge canonical numeric components and aliases", () => {
  const lower = "9007199254740992";
  const higher = "9007199254740993";
  assert.equal(compareSemver(`${lower}.0.0`, `${higher}.0.0`), -1);
  assert.equal(compareSemver(`${higher}.0.0`, `${lower}.0.0`), 1);
  assert.equal(compareSemver(`2.${lower}.0`, `2.${higher}.0`), -1);
  assert.equal(compareSemver(`2.0.${lower}`, `2.0.${higher}`), -1);
  assert.equal(compareSemver(`2.0.0-${lower}`, `2.0.0-${higher}`), -1);
  assert.equal(parseSemver(`${higher}.0.0`).majorAlias, `v${higher}`);
});

test("publisher rulesets match the four-rule production contract", () => {
  assert.equal(validatePublisherRulesets(productionRulesets()), true);
  const unexpected = productionRulesets();
  unexpected.push(ruleset({
    name: "unexpected-active-rule",
    include: ["refs/heads/release"],
    ruleTypes: ["update"],
  }));
  assert.throws(() => validatePublisherRulesets(unexpected), /exactly the four adopted/u);
});

test("publisher ruleset diagnostic projects only fixed predicates and bounded counts", () => {
  const matchingEntry = {
    active_match_count: 1,
    target_matches: true,
    ref_condition_matches: true,
    bypass_observation: "matched",
    rule_types_match: true,
  };
  assert.deepEqual(publisherRulesetDiagnosticProjection(productionRulesets()), {
    schema: "codex-review-gate-action-publisher-ruleset-diagnostic-v2",
    count_cap: 5,
    snapshot_is_array: true,
    active_count: 4,
    unexpected_active_count: 0,
    active_inventory_matches: true,
    adopted_rulesets: {
      publisher_master_update: matchingEntry,
      master_integrity: matchingEntry,
      freeze_v1_tags: matchingEntry,
      publisher_v2_plus_tags: matchingEntry,
    },
  });

  const tooMany = productionRulesets();
  for (let index = 0; index < 4; index += 1) {
    tooMany.push(ruleset({
      name: `unexpected-${index}`,
      include: ["refs/heads/release"],
      ruleTypes: ["update"],
    }));
  }
  const capped = publisherRulesetDiagnosticProjection(tooMany);
  assert.equal(capped.active_count, capped.count_cap);
  assert.equal(capped.unexpected_active_count, 4);
  assert.equal(capped.active_inventory_matches, false);
});

test("publisher ruleset diagnostic isolates each publisher-master predicate", () => {
  const cases = [
    {
      field: "target_matches",
      mutate: (ruleset) => { ruleset.target = "tag"; },
    },
    {
      field: "ref_condition_matches",
      mutate: (ruleset) => { ruleset.conditions.ref_name.include = ["~DEFAULT_BRANCH"]; },
    },
    {
      field: "bypass_observation",
      expected: "mismatched",
      mutate: (ruleset) => { ruleset.bypass_actors = []; },
    },
    {
      field: "rule_types_match",
      mutate: (ruleset) => { ruleset.rules = [{ type: "required_status_checks" }]; },
    },
  ];
  for (const { field, expected = false, mutate } of cases) {
    const observed = productionRulesets();
    mutate(observed[0]);
    const projection = publisherRulesetDiagnosticProjection(observed);
    const publisherMaster = projection.adopted_rulesets.publisher_master_update;
    assert.equal(publisherMaster[field], expected, `${field} must identify the drift`);
    assert.equal(publisherMaster.active_match_count, 1);
    assert.equal(projection.active_inventory_matches, true);
    assert.throws(() => validatePublisherRulesets(observed), /publisher-master-update/u);
  }
});

test("publisher runtime treats only an omitted bypass field as documented redaction", () => {
  const redacted = productionRulesets().map(({ bypass_actors: _bypassActors, ...ruleset }) => ruleset);
  assert.equal(validatePublisherRuntimeRulesets(redacted), true);
  assert.throws(() => validatePublisherRulesets(redacted), /publisher-master-update/u);
  const diagnostic = publisherRulesetDiagnosticProjection(redacted);
  for (const entry of Object.values(diagnostic.adopted_rulesets)) {
    assert.equal(entry.bypass_observation, "redacted");
  }

  const extraVisibleActor = productionRulesets();
  extraVisibleActor[0].bypass_actors = [...APP_BYPASS, {
    actor_id: 123456789,
    actor_type: "Integration",
    bypass_mode: "always",
  }];
  assert.throws(
    () => validatePublisherRuntimeRulesets(extraVisibleActor),
    /publisher-master-update/u,
  );

  const nullBypassActors = productionRulesets();
  nullBypassActors[1].bypass_actors = null;
  assert.throws(() => validatePublisherRuntimeRulesets(nullBypassActors), /master-integrity/u);
});

test("publisher ruleset diagnostic never reflects hostile remote strings or identifiers", () => {
  const hostile = "REMOTE_SECRET_CANARY_DO_NOT_REFLECT";
  const observed = productionRulesets();
  observed[0] = {
    ...observed[0],
    id: 987654321,
    target: hostile,
    conditions: { ref_name: { include: [hostile], exclude: [hostile] } },
    bypass_actors: [{
      actor_id: 987654321,
      actor_type: hostile,
      bypass_mode: hostile,
    }],
    rules: [{ type: hostile, parameters: { message: hostile } }],
    message: hostile,
  };
  observed.push({
    name: hostile,
    enforcement: "active",
    target: hostile,
    message: hostile,
  });

  const serialized = JSON.stringify(publisherRulesetDiagnosticProjection(observed));
  assert.equal(serialized.includes(hostile), false);
  assert.equal(serialized.includes("987654321"), false);
});

test("master integrity cannot grant a bypass or omit a required protection", () => {
  const withBypass = productionRulesets();
  withBypass[1].bypass_actors = APP_BYPASS;
  assert.throws(() => validatePublisherRulesets(withBypass), /master-integrity/u);
  const withoutSignatures = productionRulesets();
  withoutSignatures[1].rules = withoutSignatures[1].rules.filter(
    (rule) => rule.type !== "required_signatures",
  );
  assert.throws(() => validatePublisherRulesets(withoutSignatures), /master-integrity/u);
});

test("publisher master bypass is limited to default-branch updates", () => {
  const withoutUpdate = productionRulesets();
  withoutUpdate[0].rules = [];
  assert.throws(() => validatePublisherRulesets(withoutUpdate), /publisher-master-update/u);
  const withExtraRule = productionRulesets();
  withExtraRule[0].rules.push({ type: "required_status_checks" });
  assert.throws(() => validatePublisherRulesets(withExtraRule), /publisher-master-update/u);
  const defaultBranchToken = productionRulesets();
  defaultBranchToken[0].conditions.ref_name.include = ["~DEFAULT_BRANCH"];
  assert.throws(() => validatePublisherRulesets(defaultBranchToken), /publisher-master-update/u);
});

test("v1 is frozen without bypass while only v2-plus tags grant the App bypass", () => {
  const v1Bypass = productionRulesets();
  v1Bypass[2].bypass_actors = APP_BYPASS;
  assert.throws(() => validatePublisherRulesets(v1Bypass), /freeze-v1-tags/u);
  const missingV1Exclusion = productionRulesets();
  missingV1Exclusion[3].conditions.ref_name.exclude = [];
  assert.throws(() => validatePublisherRulesets(missingV1Exclusion), /publisher-v2-plus-tags/u);
  const broadV1Pattern = productionRulesets();
  broadV1Pattern[2].conditions.ref_name.include = ["refs/tags/v1*"];
  assert.throws(() => validatePublisherRulesets(broadV1Pattern), /freeze-v1-tags/u);
});

test("repository baseline v3 records the split tag protections", () => {
  const baseline = JSON.parse(readFileSync(
    new URL("../docs/release/action-v2-repository-baselines.json", import.meta.url),
    "utf8",
  ));
  assert.equal(baseline.schema_version, 3);
  assert.deepEqual(Object.keys(baseline.required_rulesets).sort(), [
    "freeze_v1_tags",
    "master_integrity",
    "publisher_master_update",
    "publisher_v2_plus_tags",
  ]);
  assert.equal(baseline.observed_ids_are_execution_dependencies, false);
});

test("manifest v2 binds baseline v3, exact inventory, signer, and Node.js entrypoint", () => {
  const root = mkdtempSync(join(tmpdir(), "release-manifest-v2-"));
  try {
    const path = join(root, "release-manifest.json");
    writeJson(path, manifest());
    const parsed = readReleaseManifest(path);
    assert.equal(parsed.release.majorAlias, "v2");
    assert.equal(parsed.contract_versions.baseline, 3);
    assert.deepEqual(parsed.entrypoint, {
      metadata_path: "action.yml",
      using: "node20",
      main: "src/v2/gate-runtime.mjs",
    });
    const composite = manifest();
    composite.entrypoint.using = "composite";
    writeJson(path, composite);
    assert.throws(() => readReleaseManifest(path), /action entrypoint differs/u);
    const changedTarget = manifest();
    changedTarget.target.repository = "Joey-Tools/codex-review-gate-action";
    writeJson(path, changedTarget);
    assert.throws(() => readReleaseManifest(path), /target repository\/ref/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release payload rejects every workflow definition path", () => {
  const root = mkdtempSync(join(tmpdir(), "release-workflow-payload-"));
  try {
    const path = join(root, "release-manifest.json");
    const candidate = manifest();
    candidate.files.push(inventoryRecord(
      ".github/workflows/nested/publisher.yaml",
      "e".repeat(64),
      12,
    ));
    candidate.files.sort((left, right) => Buffer.from(left.path).compare(Buffer.from(right.path)));
    writeJson(path, candidate);
    assert.throws(() => readReleaseManifest(path), /rejects workflow definitions/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("v2 runtime closure enumerates nested, underscored, and alternate-extension entries before rejection", () => {
  const paths = [
    "src/v2/gate-runtime.mjs",
    "src/v2/nested/helper.mjs",
    "src/v2/private_helper.mjs",
    "src/v2/sidecar.js",
  ];
  assert.deepEqual(discoverV2RuntimeModulePaths(Object.fromEntries(
    paths.map((path) => [path, {}]),
  )), paths);
  for (const unexpected of paths.slice(1)) {
    const root = mkdtempSync(join(tmpdir(), "release-runtime-closure-"));
    try {
      const path = join(root, "release-manifest.json");
      const candidate = manifest();
      candidate.files.push(inventoryRecord(unexpected, "e".repeat(64), 12));
      candidate.files.sort((left, right) => Buffer.from(left.path).compare(Buffer.from(right.path)));
      writeJson(path, candidate);
      assert.throws(() => readReleaseManifest(path), /runtime module closure differs/u, unexpected);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("release planning validates the real JavaScript Action and manifest tree", (t) => {
  const state = releaseFixture(t);
  assert.equal(state.plan.schema, "codex-review-gate-action-release-plan-v2");
  assert.equal(state.plan.release_contract, "codex-review-gate-action-v2.0-contract-v1");
  assert.equal(state.plan.push_admission.before_commit, git(state.repo, ["rev-parse", `${state.sourceCommit}^`]));
  assert.equal(state.plan.push_admission.after_commit, state.sourceCommit);
  assert.deepEqual(state.plan.push_admission.landing_commits, [state.sourceCommit]);
  assert.equal(state.plan.source_tree, state.tree);
  assert.deepEqual(state.candidate.payload.files, state.files);
  assert.equal(state.candidate.payload.inventory_sha256, nulInventoryDigest(state.files));
});

test("push admission rejects a two-commit landing that changes publisher controls", (t) => {
  const state = releaseFixture(t);
  write(join(state.repo, ".github", "workflows", "required-ci.yml"), "name: Changed control\n");
  writeJson(join(state.repo, "packages", "action", "package.json"), {
    name: "codex-review-gate-action",
    version: "2.0.1",
    type: "module",
    repository: {
      type: "git",
      url: "git+https://github.com/JoeyTeng/codex-review-gate-action.git",
    },
  });
  write(join(state.repo, "packages", "action", "src", "v2", "gate-runtime.mjs"),
    "export const version = \"2.0.1\";\n");
  const payloadAndControl = commit(state.repo, "Land publisher control and payload");
  const tree = git(state.repo, ["rev-parse", `${payloadAndControl}:packages/action`]);
  const files = payloadInventory(state.repo, payloadAndControl);
  writeJson(join(state.repo, "release-manifest.json"), manifest({
    version: "2.0.1",
    tree,
    files,
    expectedHead: state.targetHead,
  }));
  const releaseIntent = commit(state.repo, "Release intent 2.0.1");
  assert.equal(git(state.repo, ["rev-list", "--count", `${state.sourceCommit}..${releaseIntent}`]), "2");
  assert.throws(() => createReleasePlan({
    repo: state.repo,
    sourceRef: releaseIntent,
    controlRef: releaseIntent,
    admissionBeforeRef: state.sourceCommit,
  }), /recovery_code=publisher-control-landing/u);
});

test("smoke-test helper is treated as a protected publisher control path across admission and live drift", (t) => {
  const state = releaseFixture(t);
  write(join(state.repo, "scripts", "smoke-test-action-candidate.mjs"), "// altered smoke gate\n");
  const liveMaster = commit(state.repo, "Modify candidate smoke gate");
  const publicationPlan = createPublicationPlan({
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    liveMasterRef: liveMaster,
    candidateDir: state.candidateDir,
  });
  assert.equal(publicationPlan.write_eligible, false);
  assert.equal(publicationPlan.recovery_code, "publisher-control-drift");

  const coChangeState = releaseFixture(t);
  write(join(coChangeState.repo, "scripts", "smoke-test-action-candidate.mjs"), "// weakened smoke gate\n");
  writeJson(join(coChangeState.repo, "packages", "action", "package.json"), {
    name: "codex-review-gate-action",
    version: "2.0.1",
    type: "module",
    repository: {
      type: "git",
      url: "git+https://github.com/JoeyTeng/codex-review-gate-action.git",
    },
  });
  const coTree = git(coChangeState.repo, ["rev-parse", `${coChangeState.sourceCommit}:packages/action`]);
  writeJson(join(coChangeState.repo, "release-manifest.json"), manifest({
    version: "2.0.1",
    tree: coTree,
    files: payloadInventory(coChangeState.repo, coChangeState.sourceCommit),
    expectedHead: coChangeState.targetHead,
  }));
  const coChangeCommit = commit(coChangeState.repo, "Co-change release intent and smoke gate");
  assert.throws(() => createReleasePlan({
    repo: coChangeState.repo,
    sourceRef: coChangeCommit,
    controlRef: coChangeCommit,
    admissionBeforeRef: coChangeState.sourceCommit,
  }), /recovery_code=publisher-control-landing/u);
});

test("push admission rejects a rebase-style range whose event.before is not an ancestor", (t) => {
  const state = releaseFixture(t);
  const sourceParent = git(state.repo, ["rev-parse", `${state.sourceCommit}^`]);
  git(state.repo, ["switch", "-q", "--detach", sourceParent]);
  write(join(state.repo, "sibling.txt"), "sibling landing\n");
  const sibling = commit(state.repo, "Create sibling landing");
  git(state.repo, ["switch", "-q", "master"]);
  assert.throws(() => createReleasePlan({
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    admissionBeforeRef: sibling,
  }), /recovery_code=source-not-current-master-ancestor/u);
});

test("workflow dispatch rebuilds only from a byte-exact persisted push admission plan", (t) => {
  const state = releaseFixture(t);
  const admittedPlanPath = join(state.root, "admitted-push-plan.json");
  writeJson(admittedPlanPath, state.plan);
  const recovered = createReleasePlan({
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    admissionPlanPath: admittedPlanPath,
  });
  assert.deepEqual(recovered, state.plan);
  const tampered = structuredClone(state.plan);
  tampered.push_admission.landing_commits = [tampered.push_admission.before_commit, state.sourceCommit];
  writeJson(admittedPlanPath, tampered);
  assert.throws(() => createReleasePlan({
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    admissionPlanPath: admittedPlanPath,
  }), /persisted push admission plan/u);

  const controlTampered = structuredClone(state.plan);
  controlTampered.control_files[0].present = !controlTampered.control_files[0].present;
  writeJson(admittedPlanPath, controlTampered);
  assert.throws(() => createReleasePlan({
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    admissionPlanPath: admittedPlanPath,
  }), /control inventory/u);
});

test("current Action metadata parser admits only the closed node24 JavaScript schema", () => {
  const metadata = actionMetadataForToolchain("node24");
  assert.equal(validateActionMetadata(Buffer.from(metadata)), true);
  const replaceDescription = (replacement) => replaceRootActionDescription(replacement, metadata);
  const invalid = new Map([
    ["malformed flow scalar", replaceDescription("description: [")],
    ["duplicate key", metadata.replace("author: JoeyTeng\n", "author: JoeyTeng\nauthor: Mallory\n")],
    ["duplicate runs", metadata.replace("runs:\n", "runs:\n  using: node24\n  main: src/v2/gate-runtime.mjs\nruns:\n")],
    ["duplicate runs using", metadata.replace("  using: node24", "  using: node24\n  using: node24")],
    ["duplicate runs main", metadata.replace("  main: src/v2/gate-runtime.mjs", "  main: src/v2/gate-runtime.mjs\n  main: src/v2/gate-runtime.mjs")],
    ["unknown top-level key", `${metadata}unexpected: value\n`],
    ["anchor", replaceDescription("description: &desc Reconcile evidence.")],
    ["alias", replaceDescription("description: *desc")],
    ["tag", replaceDescription("description: !str Reconcile evidence.")],
    ["merge key", metadata.replace("  icon: shield\n", "  <<: *branding\n  icon: shield\n")],
    ["multiple documents", `---\n${metadata}`],
    ["block scalar", replaceDescription("description: |\n  Reconcile evidence.")],
    ["flow mapping", metadata.replace("branding:\n  icon: shield\n  color: blue", "branding: {icon: shield, color: blue}")],
    ["tab indentation", metadata.replace("  using: node24", "\tusing: node24")],
    ["control character", metadata.replace("author: JoeyTeng", "author: JoeyTeng\u0001")],
    ["NEL structural injection", replaceRootActionDescription(
      "description: harmless\u0085  runs:\u0085    using: node24",
      metadata,
    )],
    ["Unicode line separator indentation", metadata.replace("  using: node24", "\u2028\u2028using: node24")],
    ["Unicode paragraph separator indentation", metadata.replace("  main: src/v2/gate-runtime.mjs", "\u2029\u2029main: src/v2/gate-runtime.mjs")],
    ["non-breaking-space indentation", metadata.replace("  using: node24", "\u00a0\u00a0using: node24")],
    ["non-ASCII scalar", metadata.replace("author: JoeyTeng", "author: JoeyTéng")],
    ["extra lifecycle hook", metadata.replace(
      "  main: src/v2/gate-runtime.mjs",
      "  main: src/v2/gate-runtime.mjs\n  post: cleanup.mjs",
    )],
    ["unknown input", metadata.replace("inputs:\n", "inputs:\n  unexpected:\n    description: Unknown.\n    required: false\n")],
  ]);
  for (const [label, source] of invalid) {
    assert.throws(
      () => validateActionMetadata(Buffer.from(source)),
      /root action\.yml|root Action/u,
      label,
    );
  }
});

test("YAML alternate line breaks cannot create a parser-equivalent metadata override", () => {
  for (const separator of ["\u0085", "\u2028", "\u2029"]) {
    const injected = replaceRootActionDescription(
      `description: harmless${separator}runs:${separator}  using: composite${separator}  main: attacker.mjs`,
    );
    const lineFeedEquivalent = injected.replaceAll(separator, "\n");
    assert.match(lineFeedEquivalent, /^runs:\n  using: composite\n  main: attacker\.mjs$/mu);
    assert.throws(
      () => validateActionMetadata(Buffer.from(injected)),
      /root action\.yml/u,
      `alternate YAML line break U+${separator.codePointAt(0).toString(16).toUpperCase()}`,
    );
    assert.throws(
      () => validateActionMetadata(Buffer.from(lineFeedEquivalent)),
      /duplicate key runs/u,
      "the LF-equivalent structure must also fail closed",
    );
  }
});

test("release planning rejects a composite Action even when its manifest claims node20", (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-composite-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "source");
  mkdirSync(repo);
  git(repo, ["init", "-q", "--initial-branch=master"]);
  git(repo, ["config", "user.name", "Release Fixture"]);
  git(repo, ["config", "user.email", "release-fixture@example.invalid"]);
  write(join(repo, "packages", "action", "action.yml"), [
    "name: Composite",
    "runs:",
    "  using: composite",
    "  steps:",
    "    - shell: bash",
    "      run: true",
    "",
  ].join("\n"));
  writeJson(join(repo, "packages", "action", "package.json"), {
    name: "codex-review-gate-action",
    version: "2.0.0",
    repository: {
      type: "git",
      url: "git+https://github.com/JoeyTeng/codex-review-gate-action.git",
    },
  });
  write(join(repo, "packages", "action", "src", "v2", "gate-runtime.mjs"), "export {};\n");
  const payloadCommit = commit(repo, "Install composite payload");
  writeJson(join(repo, "release-manifest.json"), manifest({
    tree: git(repo, ["rev-parse", `${payloadCommit}:packages/action`]),
    files: payloadInventory(repo, payloadCommit),
  }));
  const sourceCommit = commit(repo, "Release intent");
  assert.throws(
    () => createReleasePlan({
      repo,
      sourceRef: sourceCommit,
      controlRef: sourceCommit,
      admissionBeforeRef: git(repo, ["rev-parse", `${sourceCommit}^`]),
    }),
    /closed mapping-only subset|JavaScript Action policy/u,
  );
});

test("candidate verification binds the NUL-delimited inventory digest", (t) => {
  const state = releaseFixture(t);
  assert.equal(state.candidate.payload.inventory_sha256, nulInventoryDigest(state.candidate.payload.files));
  const candidatePath = join(state.candidateDir, "candidate.json");
  const original = readFileSync(candidatePath, "utf8");
  const tampered = JSON.parse(original);
  tampered.payload.inventory_sha256 = "f".repeat(64);
  writeJson(candidatePath, tampered);
  assert.throws(() => verifyCandidate(state.candidateDir), /NUL-delimited inventory digest/u);
  writeFileSync(candidatePath, original);
  assert.equal(verifyCandidate(state.candidateDir).payload.inventory_sha256, nulInventoryDigest(state.files));
});

test("repository-owned archive encoding is invariant to input order, umask, locale, and host archivers", () => {
  const files = [
    { path: "src/v2/gate-runtime.mjs", mode: "100644", bytes: Buffer.from("export {};\n") },
    { path: "package.json", mode: "100644", bytes: Buffer.from("{}\n") },
    { path: "action.yml", mode: "100644", bytes: Buffer.from("name: Test\n") },
  ];
  const previousUmask = process.umask();
  let first;
  let second;
  try {
    process.umask(0o022);
    first = encodeCanonicalReleaseArchive(files, "codex-review-gate-action-v2.0.0");
    process.umask(0o077);
    second = encodeCanonicalReleaseArchive([...files].reverse(), "codex-review-gate-action-v2.0.0");
  } finally {
    process.umask(previousUmask);
  }
  assert.deepEqual(second, first);
  assert.equal(first.byteLength, 4631);
  assert.equal(
    createHash("sha256").update(first).digest("hex"),
    "f2b71598a5d0bbad9f0ed384dafc84b658bcc6f677977a0cf1166bab07a08d22",
  );
  assert.doesNotMatch(PROVENANCE_GENERATOR, /execFileSync\("gzip"/u);
  assert.doesNotMatch(PROVENANCE_GENERATOR, /"archive",\s*"--format=tar"/u);
});

test("candidate transport extracts only the two exact root regular files", (t) => {
  const state = releaseFixture(t);
  const transport = join(state.root, "candidate.tar");
  createCandidateTransport(state, transport);
  const extracted = join(state.root, "extracted");
  assert.equal(extractCandidateTransport({ archivePath: transport, outputDir: extracted }), true);
  assert.deepEqual(readdirSync(extracted).sort(), [
    state.candidate.archive.name,
    "candidate.json",
  ].sort());
  const trailing = join(state.root, "candidate-trailing.tar");
  writeFileSync(trailing, Buffer.concat([readFileSync(transport), Buffer.from("unexpected")]), { flag: "wx" });
  assert.throws(
    () => extractCandidateTransport({ archivePath: trailing, outputDir: join(state.root, "trailing-output") }),
    /end marker|non-zero data/u,
  );
});

test("candidate transport rejects symlinks before reading their content", (t) => {
  const state = releaseFixture(t);
  const transportRoot = join(state.root, "symlink-transport");
  mkdirSync(transportRoot);
  symlinkSync(join(state.candidateDir, "candidate.json"), join(transportRoot, "candidate.json"));
  copyFileSync(join(state.candidateDir, state.candidate.archive.name), join(transportRoot, state.candidate.archive.name));
  chmodSync(join(transportRoot, state.candidate.archive.name), 0o600);
  const transport = join(state.root, "symlink-candidate.tar");
  execFileSync("tar", [
    "--format=ustar",
    "-cf", transport,
    "-C", transportRoot,
    "candidate.json",
    state.candidate.archive.name,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  assert.throws(
    () => extractCandidateTransport({ archivePath: transport, outputDir: join(state.root, "symlink-output") }),
    /must contain exactly two root regular files|rejects links and special entries/u,
  );
});

test("publication plan rebinds the candidate and exact live source closure", (t) => {
  const state = releaseFixture(t);
  write(join(state.repo, "docs", "operator-note.md"), "Documentation-only recovery.\n");
  const liveMaster = commit(state.repo, "Document recovery");
  const publicationPlan = createPublicationPlan({
    candidateDir: state.candidateDir,
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    liveMasterRef: liveMaster,
  });
  assert.equal(publicationPlan.schema, "codex-review-gate-action-publication-plan-v2");
  assert.equal(publicationPlan.live_source_master, liveMaster);
  assert.equal(publicationPlan.write_eligible, true);
  assert.equal(publicationPlan.candidate.archive_sha256, state.candidate.archive.sha256);
  const planPath = join(state.root, "publication-plan.json");
  writeJson(planPath, publicationPlan);
  assert.deepEqual(validatePublicationPlan({
    publicationPlanPath: planPath,
    candidateDir: state.candidateDir,
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    liveMasterRef: liveMaster,
  }), publicationPlan);
  publicationPlan.candidate.archive_sha256 = "f".repeat(64);
  writeJson(planPath, publicationPlan);
  assert.throws(() => validatePublicationPlan({
    publicationPlanPath: planPath,
    candidateDir: state.candidateDir,
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    liveMasterRef: liveMaster,
  }), /publication plan differs/u);
});

test("publication plan fails closed when live master changes publisher controls", (t) => {
  const state = releaseFixture(t);
  write(join(state.repo, "test", "release-provenance.test.mjs"), "// changed control\n");
  const liveMaster = commit(state.repo, "Change publisher control");
  const publicationPlan = createPublicationPlan({
    candidateDir: state.candidateDir,
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    liveMasterRef: liveMaster,
  });
  assert.equal(publicationPlan.write_eligible, false);
  assert.equal(publicationPlan.recovery_code, "publisher-control-drift");
  assert.match(publicationPlan.reason, /publisher-control-drift/u);
});

test("provenance binds workflow, release objects, signatures, and alias transition", (t) => {
  const state = releaseFixture(t);
  const outputDir = join(state.root, "release-assets");
  const { releaseCommit, fullTagObject } = materializeTargetRelease(state);
  const result = finalizeProvenance({
    candidateDir: state.candidateDir,
    releaseCommit,
    fullTagObject,
    releaseParent: state.targetHead,
    aliasName: "v2",
    aliasBefore: "none",
    aliasMode: "create",
    workflowRef: WORKFLOW_REF,
    workflowRunId: "123456",
    workflowRunAttempt: "2",
    outputDir,
  });
  assert.equal(result.provenance.schema, "codex-review-gate-action-release-provenance-v2");
  assert.equal(result.provenance.schema_version, 2);
  assert.equal(result.provenance.plan.release_contract, "codex-review-gate-action-v2.0-contract-v1");
  assert.equal(result.provenance.workflow.run_id, "123456");
  assert.equal(result.provenance.target.parent, state.targetHead);
  assert.deepEqual(result.provenance.alias_transition, {
    name: "v2",
    before: null,
    target_commit: releaseCommit,
    target_version: "2.0.0",
    mode: "create",
  });
  assert.deepEqual(result.provenance.signatures.provenance, {
    path: "release-provenance.json",
    detached_signature: "release-provenance.json.asc",
    primary_fingerprint: PRIMARY,
    signing_subkey_fingerprint: SUBKEY,
  });
  writeFileSync(join(outputDir, "release-provenance.json.asc"), "test-only detached signature\n", {
    flag: "wx",
    mode: 0o600,
  });
  assert.deepEqual(readdirSync(outputDir).sort(), [
    state.candidate.archive.name,
    "release-provenance.json",
    "release-provenance.json.asc",
  ].sort());
  assert.equal(verifyPublishedAssets({
    assetDir: outputDir,
    repo: state.repo,
    targetRepo: state.targetRepo,
    sourceRef: state.sourceCommit,
    releaseCommit,
    fullTagObject,
  }), true);
  const archivePath = join(outputDir, state.candidate.archive.name);
  const archiveBytes = readFileSync(archivePath);
  writeFileSync(archivePath, Buffer.concat([archiveBytes, Buffer.from("tampered")]), { flag: "w" });
  assert.throws(() => verifyPublishedAssets({
    assetDir: outputDir,
    repo: state.repo,
    targetRepo: state.targetRepo,
    sourceRef: state.sourceCommit,
    releaseCommit,
    fullTagObject,
  }), /deterministic archive/u);
  writeFileSync(archivePath, archiveBytes, { flag: "w" });
});

test("historical v2.0 Node20 provenance remains verifiable after the v2.1 Node24 contract is current", (t) => {
  const state = releaseFixture(t, { contract: "v2_0" });
  const outputDir = join(state.root, "historical-v2-0-release-assets");
  const parsedManifest = readReleaseManifest(join(state.repo, "release-manifest.json"));
  const historicalAction = git(state.repo, ["show", `${state.sourceCommit}:packages/action/action.yml`]);
  assert.doesNotMatch(historicalAction, /^  review_request_token:/mu);
  assert.equal(parsedManifest.$schema, CONTRACT_FIXTURES.v2_0.manifest_schema);
  assert.equal(parsedManifest.schema_version, 2);
  assert.deepEqual(parsedManifest.entrypoint, {
    metadata_path: "action.yml",
    using: "node20",
    main: "src/v2/gate-runtime.mjs",
  });
  assert.equal(state.plan.schema, CONTRACT_FIXTURES.v2_0.plan_schema);
  assert.equal(state.plan.release_contract, CONTRACT_FIXTURES.v2_0.release_contract);
  assert.equal(state.candidate.schema, CONTRACT_FIXTURES.v2_0.candidate_schema);
  const { releaseCommit, fullTagObject } = materializeTargetRelease(state);

  const finalized = finalizeProvenance({
    candidateDir: state.candidateDir,
    releaseCommit,
    fullTagObject,
    releaseParent: state.targetHead,
    aliasName: "v2",
    aliasBefore: "none",
    aliasMode: "create",
    workflowRef: WORKFLOW_REF,
    workflowRunId: "123456",
    workflowRunAttempt: "2",
    outputDir,
  });
  assert.equal(finalized.provenance.schema, "codex-review-gate-action-release-provenance-v2");
  assert.equal(finalized.provenance.schema_version, 2);
  writeFileSync(join(outputDir, "release-provenance.json.asc"), "test-only detached signature\n", {
    flag: "wx",
    mode: 0o600,
  });

  assert.equal(verifyPublishedAssets({
    assetDir: outputDir,
    repo: state.repo,
    targetRepo: state.targetRepo,
    sourceRef: state.sourceCommit,
    releaseCommit,
    fullTagObject,
  }), true);
});

test("v2.1 Node24 manifest selects v3 records and binds the v2 floating alias", (t) => {
  const state = releaseFixture(t, { version: "2.1.0", contract: "v2_1" });
  const parsedManifest = readReleaseManifest(join(state.repo, "release-manifest.json"));
  const historicalAction = git(state.repo, ["show", `${state.sourceCommit}:packages/action/action.yml`]);
  assert.doesNotMatch(historicalAction, /^  review_request_token:/mu);
  assert.equal(parsedManifest.$schema, CONTRACT_FIXTURES.v2_1.manifest_schema);
  assert.equal(parsedManifest.schema_version, 3);
  assert.deepEqual(parsedManifest.contract_versions, {
    toolchain: "node24",
    release_schema: 3,
    status: 2,
    template: 2,
    baseline: 3,
  });
  assert.deepEqual(parsedManifest.entrypoint, {
    metadata_path: "action.yml",
    using: "node24",
    main: "src/v2/gate-runtime.mjs",
  });
  assert.equal(state.plan.schema, CONTRACT_FIXTURES.v2_1.plan_schema);
  assert.equal(state.plan.schema_version, 3);
  assert.equal(state.plan.release_contract, CONTRACT_FIXTURES.v2_1.release_contract);
  assert.equal(state.plan.major_alias, "v2");
  assert.equal(state.candidate.schema, CONTRACT_FIXTURES.v2_1.candidate_schema);
  assert.equal(state.candidate.schema_version, 3);

  const admittedPlanPath = join(state.root, "v2-1-admitted-push-plan.json");
  writeJson(admittedPlanPath, state.plan);
  assert.deepEqual(createReleasePlan({
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    admissionPlanPath: admittedPlanPath,
  }), state.plan);

  const publicationPlan = createPublicationPlan({
    candidateDir: state.candidateDir,
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    liveMasterRef: state.sourceCommit,
  });
  assert.equal(publicationPlan.schema, CONTRACT_FIXTURES.v2_1.publication_plan_schema);
  assert.equal(publicationPlan.schema_version, 3);
  const publicationPlanPath = join(state.root, "v2-1-publication-plan.json");
  writeJson(publicationPlanPath, publicationPlan);
  assert.deepEqual(validatePublicationPlan({
    publicationPlanPath,
    candidateDir: state.candidateDir,
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    liveMasterRef: state.sourceCommit,
  }), publicationPlan);
  const mixedPublicationPlan = {
    ...publicationPlan,
    schema: CONTRACT_FIXTURES.v2_0.publication_plan_schema,
    schema_version: 2,
  };
  writeJson(publicationPlanPath, mixedPublicationPlan);
  assert.throws(() => validatePublicationPlan({
    publicationPlanPath,
    candidateDir: state.candidateDir,
    repo: state.repo,
    sourceRef: state.sourceCommit,
    controlRef: state.sourceCommit,
    liveMasterRef: state.sourceCommit,
  }), /publication plan contract differs/u);
  writeJson(publicationPlanPath, publicationPlan);

  const outputDir = join(state.root, "v2-1-release-assets");
  const { releaseCommit, fullTagObject } = materializeTargetRelease(state);
  const finalized = finalizeProvenance({
    candidateDir: state.candidateDir,
    releaseCommit,
    fullTagObject,
    releaseParent: state.targetHead,
    aliasName: "v2",
    aliasBefore: "none",
    aliasMode: "create",
    workflowRef: WORKFLOW_REF,
    workflowRunId: "123456",
    workflowRunAttempt: "2",
    outputDir,
  });
  assert.equal(finalized.provenance.schema, CONTRACT_FIXTURES.v2_1.provenance_schema);
  assert.equal(finalized.provenance.schema_version, 3);
  assert.equal(finalized.provenance.alias_transition.name, "v2");
  writeFileSync(join(outputDir, "release-provenance.json.asc"), "test-only detached signature\n", {
    flag: "wx",
    mode: 0o600,
  });
  assert.equal(verifyPublishedAssets({
    assetDir: outputDir,
    repo: state.repo,
    targetRepo: state.targetRepo,
    sourceRef: state.sourceCommit,
    releaseCommit,
    fullTagObject,
  }), true);
});

test("published provenance is cross-checked against actual wrapper and annotated tag objects", (t) => {
  const state = releaseFixture(t);
  const assertInvalid = (options, pattern) => {
    const objects = materializeTargetRelease(state, options);
    assert.throws(() => validateTargetReleaseObjects({
      targetRepo: state.targetRepo,
      plan: state.plan,
      ...objects,
    }), pattern);
  };

  assertInvalid({
    tree: git(state.targetRepo, ["rev-parse", `${state.targetHead}^{tree}`]),
  }, /tree, sole parent, or exact source\/manifest message/u);
  assertInvalid({
    parent: state.sourceCommit,
  }, /tree, sole parent, or exact source\/manifest message/u);
  assertInvalid({
    sourceCommit: "f".repeat(40),
  }, /tree, sole parent, or exact source\/manifest message/u);
  assertInvalid({
    manifestDigest: "e".repeat(64),
  }, /tree, sole parent, or exact source\/manifest message/u);

  const valid = materializeTargetRelease(state);
  const subject = `Release codex-review-gate-action ${state.plan.immutable_tag}`;
  git(state.targetRepo, ["tag", "-f", "-a", "nested-release-object", valid.releaseCommit, "-m", subject]);
  const nestedObject = git(state.targetRepo, ["rev-parse", "refs/tags/nested-release-object"]);
  git(state.targetRepo, ["tag", "-f", "-a", state.plan.immutable_tag, nestedObject, "-m", subject]);
  assert.throws(() => validateTargetReleaseObjects({
    targetRepo: state.targetRepo,
    plan: state.plan,
    releaseCommit: valid.releaseCommit,
    fullTagObject: git(state.targetRepo, ["rev-parse", `refs/tags/${state.plan.immutable_tag}`]),
  }), /tag object fields/u);
});

test("published release objects reject unknown or duplicate commit and tag headers", (t) => {
  const state = releaseFixture(t);
  const valid = materializeTargetRelease(state);
  const commitText = gitObjectBytes(
    state.targetRepo,
    "commit",
    valid.releaseCommit,
  ).toString("utf8");
  const tagText = gitObjectBytes(
    state.targetRepo,
    "tag",
    valid.fullTagObject,
  ).toString("utf8");
  const installTag = (source) => {
    const objectId = writeRawGitObject(state.targetRepo, "tag", Buffer.from(source));
    git(state.targetRepo, ["update-ref", `refs/tags/${state.plan.immutable_tag}`, objectId]);
    return objectId;
  };
  const tagForCommit = (commitId) => tagText.replace(
    /^object [0-9a-f]{40}$/mu,
    `object ${commitId}`,
  );
  const assertInvalidCommit = (source, pattern) => {
    const releaseCommit = writeRawGitObject(state.targetRepo, "commit", Buffer.from(source));
    const fullTagObject = installTag(tagForCommit(releaseCommit));
    assert.throws(() => validateTargetReleaseObjects({
      targetRepo: state.targetRepo,
      plan: state.plan,
      releaseCommit,
      fullTagObject,
    }), pattern);
  };

  assertInvalidCommit(
    appendGitObjectHeader(commitText, "encoding UTF-8"),
    /commit headers differ from the closed release-object policy/u,
  );
  assertInvalidCommit(
    duplicateGitObjectHeader(commitText, "author"),
    /duplicate author headers/u,
  );
  assertInvalidCommit(
    duplicateGitObjectHeader(commitText, "parent"),
    /duplicate parent headers/u,
  );

  const unknownTagObject = installTag(appendGitObjectHeader(tagText, "encoding UTF-8"));
  assert.throws(() => validateTargetReleaseObjects({
    targetRepo: state.targetRepo,
    plan: state.plan,
    releaseCommit: valid.releaseCommit,
    fullTagObject: unknownTagObject,
  }), /tag headers differ from the closed release-object policy/u);

  const duplicateTaggerObject = installTag(duplicateGitObjectHeader(tagText, "tagger"));
  assert.throws(() => validateTargetReleaseObjects({
    targetRepo: state.targetRepo,
    plan: state.plan,
    releaseCommit: valid.releaseCommit,
    fullTagObject: duplicateTaggerObject,
  }), /duplicate tagger headers/u);
});

test("published release object validation admits an attached annotated-tag signature block", (t) => {
  const state = releaseFixture(t);
  const valid = materializeTargetRelease(state);
  const tagText = gitObjectBytes(
    state.targetRepo,
    "tag",
    valid.fullTagObject,
  ).toString("utf8");
  const signedTagText = `${tagText}-----BEGIN PGP SIGNATURE-----\n\nsynthetic-test-signature\n-----END PGP SIGNATURE-----\n`;
  const fullTagObject = writeRawGitObject(
    state.targetRepo,
    "tag",
    Buffer.from(signedTagText),
  );
  git(state.targetRepo, [
    "update-ref",
    `refs/tags/${state.plan.immutable_tag}`,
    fullTagObject,
  ]);
  assert.equal(validateTargetReleaseObjects({
    targetRepo: state.targetRepo,
    plan: state.plan,
    releaseCommit: valid.releaseCommit,
    fullTagObject,
  }), true);
});

test("previous_version full-tag peel must equal the wrapper commit parent", (t) => {
  const state = releaseFixture(t);
  const valid = materializeTargetRelease(state);
  write(join(state.targetRepo, "legacy-drift.txt"), "unexpected prior release target\n");
  const driftedPrevious = commit(state.targetRepo, "Move historical release target");
  git(state.targetRepo, [
    "tag",
    "-f",
    "-a",
    `v${state.plan.previous_version}`,
    driftedPrevious,
    "-m",
    `Release codex-review-gate-action v${state.plan.previous_version}`,
  ]);
  assert.throws(() => validateTargetReleaseObjects({
    targetRepo: state.targetRepo,
    plan: state.plan,
    releaseCommit: valid.releaseCommit,
    fullTagObject: valid.fullTagObject,
  }), /previous_version tag does not identify the wrapper sole parent/u);
});

test("provenance rejects an invalid stable-alias transition", (t) => {
  const state = releaseFixture(t);
  assert.throws(() => finalizeProvenance({
    candidateDir: state.candidateDir,
    releaseCommit: "a".repeat(40),
    fullTagObject: "b".repeat(40),
    releaseParent: TARGET_HEAD,
    aliasName: "v2",
    aliasBefore: "none",
    aliasMode: "force-with-lease",
    workflowRef: WORKFLOW_REF,
    workflowRunId: "1",
    workflowRunAttempt: "1",
    outputDir: join(state.root, "bad-assets"),
  }), /mode\/object relationship/u);
});

test("public verification detects a same-name Release asset replacement", () => {
  const initial = canonicalReleaseAssetSnapshot({ assets: [releaseAsset(101)] });
  assert.equal(initial, canonicalReleaseAssetSnapshot({ assets: [releaseAsset(101)] }));
  assert.notEqual(initial, canonicalReleaseAssetSnapshot({
    assets: [releaseAsset(101, { digest: `sha256:${"f".repeat(64)}` })],
  }));
  const replacement = canonicalReleaseAssetSnapshot({
    assets: [releaseAsset(202, {
      node_id: "RA_202",
      created_at: "2026-08-25T12:05:00Z",
      updated_at: "2026-08-25T12:05:00Z",
      url: "https://api.github.com/repos/JoeyTeng/codex-review-gate-action/releases/assets/202",
    })],
  });
  assert.notEqual(initial, replacement);
  assert.throws(() => canonicalReleaseAssetSnapshot({
    assets: [releaseAsset(101, {
      uploader: { id: 1, node_id: "U_1", login: "other", type: "User" },
    })],
  }), /asset metadata differs from policy/u);
});

test("Draft publication boundary permits target_commitish, digest, and download URL derivation", () => {
  const draft = publicationBoundary({
    draft: true,
    immutable: false,
    targetCommitish: "master",
    assetDigest: null,
    assetOverrides: {
      browser_download_url:
        "https://github.com/JoeyTeng/codex-review-gate-action/releases/download/untagged-opaque/release-provenance.json",
    },
  });
  const published = publicationBoundary({
    draft: false,
    immutable: true,
    targetCommitish: "v2.0.0-rc.2",
    assetDigest: `sha256:${"f".repeat(64)}`,
    assetOverrides: {
      browser_download_url:
        "https://github.com/JoeyTeng/codex-review-gate-action/releases/download/v2.0.0-rc.2/release-provenance.json",
    },
  });

  assert.equal(validateDraftPublicationBoundaryTransition(draft, published), true);
  const unchangedUrl = structuredClone(published);
  unchangedUrl.assets[0].browser_download_url = draft.assets[0].browser_download_url;
  assert.equal(validateDraftPublicationBoundaryTransition(draft, unchangedUrl), true);
});

test("Draft publication boundary rejects asset, digest, and immutable-tag mutations", () => {
  const draft = publicationBoundary({ draft: true, immutable: false });
  const published = publicationBoundary({ draft: false, immutable: true });
  const urlBoundDraft = publicationBoundary({
    draft: true,
    immutable: false,
    assetOverrides: {
      browser_download_url:
        "https://github.com/JoeyTeng/codex-review-gate-action/releases/download/untagged-opaque/release-provenance.json",
    },
  });
  const urlBoundPublished = publicationBoundary({
    draft: false,
    immutable: true,
    assetOverrides: {
      browser_download_url:
        "https://github.com/JoeyTeng/codex-review-gate-action/releases/download/v2.0.0-rc.2/release-provenance.json",
    },
  });

  const digestMutation = structuredClone(published);
  digestMutation.assets[0].digest = `sha256:${"f".repeat(64)}`;
  assert.throws(
    () => validateDraftPublicationBoundaryTransition(draft, digestMutation),
    /asset digest differs/u,
  );

  const assetMutation = structuredClone(published);
  assetMutation.assets[0].size += 1;
  assert.throws(
    () => validateDraftPublicationBoundaryTransition(draft, assetMutation),
    /asset identity or metadata differs/u,
  );

  const apiUrlMutation = structuredClone(published);
  apiUrlMutation.assets[0].url += "?changed";
  assert.throws(
    () => validateDraftPublicationBoundaryTransition(draft, apiUrlMutation),
    /asset identity or metadata differs/u,
  );

  for (const browserDownloadUrl of [
    "https://github.com/JoeyTeng/other-action/releases/download/v2.0.0-rc.2/release-provenance.json",
    "https://github.com/JoeyTeng/codex-review-gate-action/releases/download/v2.0.0-rc.3/release-provenance.json",
    "https://github.com/JoeyTeng/codex-review-gate-action/releases/download/v2.0.0-rc.2/unexpected.json",
  ]) {
    const urlMutation = structuredClone(urlBoundPublished);
    urlMutation.assets[0].browser_download_url = browserDownloadUrl;
    assert.throws(
      () => validateDraftPublicationBoundaryTransition(urlBoundDraft, urlMutation),
      /browser download URL differs from the expected Draft-to-published derivation/u,
    );
  }
  const unexpectedDraftUrl = structuredClone(urlBoundDraft);
  unexpectedDraftUrl.assets[0].browser_download_url =
    "https://github.com/JoeyTeng/codex-review-gate-action/releases/download/v2.0.0-rc.1/release-provenance.json";
  assert.throws(
    () => validateDraftPublicationBoundaryTransition(unexpectedDraftUrl, urlBoundPublished),
    /browser download URL differs from the expected Draft-to-published derivation/u,
  );
  for (const opaqueDraftId of [
    "a%2Fb",
    "a\\b",
    "a b",
    "a%ZZ",
    "é",
    "a\n",
    "a\\..\\..\\OtherOwner\\other-action\\releases\\download\\untagged-b",
  ]) {
    const malformedDraftUrl = structuredClone(urlBoundDraft);
    malformedDraftUrl.assets[0].browser_download_url =
      "https://github.com/JoeyTeng/codex-review-gate-action/releases/download/untagged-" +
      `${opaqueDraftId}/release-provenance.json`;
    assert.throws(
      () => validateDraftPublicationBoundaryTransition(malformedDraftUrl, urlBoundPublished),
      /browser download URL differs from the expected Draft-to-published derivation/u,
    );
  }

  const tagMutation = structuredClone(published);
  tagMutation.tag.object = "e".repeat(40);
  assert.throws(
    () => validateDraftPublicationBoundaryTransition(draft, tagMutation),
    /immutable tag binding differs/u,
  );
});

test("Release boundary advancement permits only forward digest materialization", () => {
  const nullDigest = publicationBoundary({
    draft: false,
    immutable: true,
    targetCommitish: "master",
    assetDigest: null,
  });
  const stillNull = structuredClone(nullDigest);
  stillNull.release.target_commitish = "v2.0.0-rc.2";
  const materialized = structuredClone(stillNull);
  materialized.assets[0].digest = `sha256:${"f".repeat(64)}`;
  const unchanged = structuredClone(materialized);

  assert.equal(validateReleaseBoundaryAdvancement(nullDigest, stillNull), true);
  assert.equal(validateReleaseBoundaryAdvancement(stillNull, materialized), true);
  assert.equal(validateReleaseBoundaryAdvancement(materialized, unchanged), true);

  const digestCleared = structuredClone(materialized);
  digestCleared.assets[0].digest = null;
  assert.throws(
    () => validateReleaseBoundaryAdvancement(materialized, digestCleared),
    /asset digest differs/u,
  );
  const digestMutation = structuredClone(materialized);
  digestMutation.assets[0].digest = `sha256:${"e".repeat(64)}`;
  assert.throws(
    () => validateReleaseBoundaryAdvancement(materialized, digestMutation),
    /asset digest differs/u,
  );
  const browserDownloadUrlMutation = structuredClone(materialized);
  browserDownloadUrlMutation.assets[0].browser_download_url += "?changed";
  assert.throws(
    () => validateReleaseBoundaryAdvancement(materialized, browserDownloadUrlMutation),
    /asset identity or metadata differs/u,
  );
  const malformedDigest = structuredClone(nullDigest);
  malformedDigest.assets[0].digest = "sha256:BAD";
  assert.throws(
    () => validateReleaseBoundaryAdvancement(nullDigest, malformedDigest),
    /asset shape is invalid/u,
  );
});

test("release inventory fingerprints only decision-relevant stable metadata", () => {
  const release = {
    id: 11,
    node_id: "RE_11",
    tag_name: "v1.5.1",
    name: "v1.5.1",
    body: "legacy release",
    target_commitish: "master",
    prerelease: false,
    draft: false,
    immutable: true,
    author: { id: 7, node_id: "U_7", login: "JoeyTeng", type: "User" },
    assets: [releaseAsset(101, {
      uploader: { id: 7, node_id: "U_7", login: "JoeyTeng", type: "User" },
      download_count: 0,
    })],
  };
  const secondRelease = {
    ...structuredClone(release),
    id: 12,
    node_id: "RE_12",
    tag_name: "v2.0.0",
    name: "v2.0.0",
    body: "current release",
    author: {
      id: 4700530,
      node_id: "MDM6QXBwNDcwMDUzMA==",
      login: "codex-review-gate-action-publisher[bot]",
      type: "Bot",
    },
    assets: [
      releaseAsset(103, { name: "release-provenance.json.asc" }),
      releaseAsset(102),
    ],
  };
  const initial = canonicalReleaseInventorySnapshot([[release], [secondRelease]]);
  const observationalChange = structuredClone(release);
  observationalChange.assets[0].download_count = 999;
  observationalChange.assets[0].created_at = "2030-01-02T03:04:05Z";
  observationalChange.assets[0].updated_at = "2030-01-02T03:04:06Z";
  observationalChange.assets[0].uploader.avatar_url = "https://avatars.invalid/new";
  observationalChange.author.html_url = "https://github.com/JoeyTeng";
  assert.equal(
    initial,
    canonicalReleaseInventorySnapshot([[observationalChange], [secondRelease]]),
  );
  assert.equal(
    initial,
    canonicalReleaseInventorySnapshot([
      [
        { ...structuredClone(secondRelease), assets: [...secondRelease.assets].reverse() },
        structuredClone(observationalChange),
      ],
    ]),
  );
  const identityChange = structuredClone(release);
  identityChange.assets[0].id = 202;
  assert.notEqual(
    initial,
    canonicalReleaseInventorySnapshot([[identityChange], [secondRelease]]),
  );
  const policyChange = structuredClone(release);
  policyChange.draft = true;
  assert.notEqual(
    initial,
    canonicalReleaseInventorySnapshot([[policyChange], [secondRelease]]),
  );
  assert.throws(
    () => canonicalReleaseAssetSnapshot(release),
    /asset metadata differs from policy/u,
  );
});

test("Release inventory advancement permits only forward digest materialization", () => {
  const legacy = {
    id: 11,
    node_id: "RE_11",
    tag_name: "v1.5.1",
    name: "v1.5.1",
    body: "legacy release",
    target_commitish: "master",
    prerelease: false,
    draft: false,
    immutable: true,
    author: { id: 7, node_id: "U_7", login: "JoeyTeng", type: "User" },
    assets: [releaseAsset(101, {
      digest: null,
      uploader: { id: 7, node_id: "U_7", login: "JoeyTeng", type: "User" },
    })],
  };
  const current = {
    ...structuredClone(legacy),
    id: 12,
    node_id: "RE_12",
    tag_name: "v2.0.0",
    name: "v2.0.0",
    body: "current release",
    assets: [releaseAsset(102, { digest: null })],
  };
  const initial = JSON.parse(canonicalReleaseInventorySnapshot([[legacy], [current]]));
  const advanced = structuredClone(initial);
  advanced[0].target_commitish = "v1.5.1";
  advanced[0].assets[0].digest = `sha256:${"b".repeat(64)}`;
  advanced[1].target_commitish = "v2.0.0";
  advanced[1].assets[0].digest = `sha256:${"c".repeat(64)}`;

  assert.equal(validateReleaseInventoryAdvancement(initial, advanced), true);

  const digestMutation = structuredClone(advanced);
  digestMutation[0].assets[0].digest = `sha256:${"d".repeat(64)}`;
  assert.throws(
    () => validateReleaseInventoryAdvancement(advanced, digestMutation),
    /asset digest differs/u,
  );
  const missingAsset = structuredClone(advanced);
  missingAsset[0].assets = [];
  assert.throws(
    () => validateReleaseInventoryAdvancement(advanced, missingAsset),
    /asset inventory differs/u,
  );
  const releaseMutation = structuredClone(advanced);
  releaseMutation[0].body = "mutated";
  assert.throws(
    () => validateReleaseInventoryAdvancement(advanced, releaseMutation),
    /metadata or author differs/u,
  );
  const missingRelease = advanced.slice(1);
  assert.throws(
    () => validateReleaseInventoryAdvancement(advanced, missingRelease),
    /added or removed Release/u,
  );
});

test("OpenPGP status must bind the exact signing subkey and primary key", () => {
  const accepted = parseVerifiedOpenPgpStatus({
    status: 0,
    stdout: [
      `[GNUPG:] GOODSIG ${SUBKEY.slice(-16)} JoeyTeng-Codex`,
      `[GNUPG:] VALIDSIG ${SUBKEY} 2026-08-25 1800000000 0 4 0 22 8 00 ${PRIMARY}`,
      "",
    ].join("\n"),
  }, "release commit");
  assert.equal(accepted.primaryFingerprint, PRIMARY);
  assert.equal(accepted.signingFingerprint, SUBKEY);
  assert.throws(() => parseVerifiedOpenPgpStatus({
    status: 0,
    stdout: [
      `[GNUPG:] GOODSIG ${SUBKEY.slice(-16)} JoeyTeng-Codex`,
      `[GNUPG:] VALIDSIG ${PRIMARY} 2026-08-25 1800000000 0 4 0 22 8 00 ${PRIMARY}`,
      "",
    ].join("\n"),
  }, "tag"), /signer policy/u);
});

test("OpenPGP status rejects every negative signature state even with the expected VALIDSIG", () => {
  const good = `[GNUPG:] GOODSIG ${SUBKEY.slice(-16)} JoeyTeng-Codex`;
  const valid = `[GNUPG:] VALIDSIG ${SUBKEY} 2026-08-25 1800000000 0 4 0 22 8 00 ${PRIMARY}`;
  for (const negative of [
    `[GNUPG:] BADSIG ${SUBKEY.slice(-16)} JoeyTeng-Codex`,
    `[GNUPG:] ERRSIG ${SUBKEY.slice(-16)} 22 8 00 1800000000 9 ${SUBKEY}`,
    `[GNUPG:] REVKEYSIG ${SUBKEY} JoeyTeng-Codex`,
    `[GNUPG:] EXPKEYSIG ${SUBKEY} JoeyTeng-Codex`,
    `[GNUPG:] KEYEXPIRED 1800000000`,
    `[GNUPG:] KEYREVOKED`,
    `[GNUPG:] NO_PUBKEY ${SUBKEY.slice(-16)}`,
    `[GNUPG:] EXPSIG ${SUBKEY} JoeyTeng-Codex`,
    `[GNUPG:] FAILURE verify 33554433`,
    `[GNUPG:] ERROR verify 33554433`,
    `[GNUPG:] SIGEXPIRED 1800000000`,
  ]) {
    assert.throws(
      () => parseVerifiedOpenPgpStatus({
        status: 0,
        stdout: `${negative}\n${good}\n${valid}\n`,
      }, "detached provenance"),
      `must reject ${negative}`,
    );
  }
});

test("OpenPGP status accepts exactly one expected VALIDSIG", () => {
  const good = `[GNUPG:] GOODSIG ${SUBKEY.slice(-16)} JoeyTeng-Codex`;
  const valid = `[GNUPG:] VALIDSIG ${SUBKEY} 2026-08-25 1800000000 0 4 0 22 8 00 ${PRIMARY}`;
  assert.throws(() => parseVerifiedOpenPgpStatus({ status: 0, stdout: "" }, "release commit"),
    /exactly one GOODSIG and one VALIDSIG/u);
  assert.throws(() => parseVerifiedOpenPgpStatus({
    status: 0,
    stdout: `${good}\n${valid}\n${valid}\n`,
  }, "release commit"), /exactly one GOODSIG and one VALIDSIG/u);
  assert.throws(() => parseVerifiedOpenPgpStatus({
    status: 0,
    stdout: `${good}\n${valid}\n[GNUPG:] VALIDSIG ${PRIMARY} 2026-08-25 1800000000 0 4 0 22 8 00 ${PRIMARY}\n`,
  }, "release commit"), /exactly one GOODSIG and one VALIDSIG/u);
  assert.throws(() => parseVerifiedOpenPgpStatus({
    status: 0,
    stdout: `${good}\n${good}\n${valid}\n`,
  }, "release commit"), /exactly one GOODSIG and one VALIDSIG/u);
});

test("GitHub GPG inventory selects exactly one current pinned signing certificate", () => {
  const selected = {
    id: 5277815,
    primary_key_id: null,
    key_id: PRIMARY.slice(-16),
    raw_key: RELEASE_SIGNING_PUBLIC_KEY,
    revoked: false,
    expires_at: null,
    can_sign: true,
    subkeys: [{
      id: 5277817,
      primary_key_id: 5277815,
      key_id: SUBKEY.slice(-16),
      revoked: false,
      expires_at: null,
      can_sign: true,
    }],
  };
  const options = { primaryFingerprint: PRIMARY, signingFingerprint: SUBKEY };
  assert.equal(
    validateGitHubSigningKeyInventory([selected], options),
    RELEASE_SIGNING_PUBLIC_KEY,
  );

  for (const malformed of [null, {}, "unreadable", [null]]) {
    assert.throws(
      () => validateGitHubSigningKeyInventory(malformed, options),
      `must reject malformed GitHub GPG response: ${JSON.stringify(malformed)}`,
    );
  }
  assert.throws(() => validateGitHubSigningKeyInventory([], options));
  assert.throws(() => validateGitHubSigningKeyInventory([
    selected,
    { ...structuredClone(selected), id: 201 },
  ], options));

  const rejectMutation = (label, mutate) => {
    const inventory = [structuredClone(selected)];
    mutate(inventory[0]);
    assert.throws(
      () => validateGitHubSigningKeyInventory(inventory, options),
      `must reject GitHub GPG inventory with ${label}`,
    );
  };
  rejectMutation("revoked primary", (key) => { key.revoked = true; });
  rejectMutation("expiring primary", (key) => { key.expires_at = "2027-01-01T00:00:00Z"; });
  rejectMutation("non-signing primary", (key) => { key.can_sign = false; });
  rejectMutation("missing raw public key", (key) => { key.raw_key = null; });
  rejectMutation("mismatched primary key ID", (key) => { key.key_id = "0".repeat(16); });
  rejectMutation("missing signing subkey", (key) => { key.subkeys = []; });
  rejectMutation("duplicate signing subkey", (key) => {
    key.subkeys.push({ ...structuredClone(key.subkeys[0]), id: 103 });
  });
  rejectMutation("revoked signing subkey", (key) => { key.subkeys[0].revoked = true; });
  rejectMutation("expiring signing subkey", (key) => {
    key.subkeys[0].expires_at = "2027-01-01T00:00:00Z";
  });
  rejectMutation("non-signing subkey", (key) => { key.subkeys[0].can_sign = false; });
  rejectMutation("unlinked signing subkey", (key) => { key.subkeys[0].primary_key_id = 999; });
  rejectMutation("mismatched signing key ID", (key) => { key.subkeys[0].key_id = "0".repeat(16); });

  rejectMutation("raw key content mismatch", (key) => {
    key.raw_key = key.raw_key.replace("Y29ZomqF1Ca0", "Y29ZomqF1Ca1");
  });
});

test("release keyring requires one valid non-expiring signing secret subkey", (t) => {
  const root = mkdtempSync("/tmp/release-signing-keyring-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceHome = join(root, "source");
  const validHome = join(root, "valid");
  mkdirSync(sourceHome, { mode: 0o700 });
  mkdirSync(validHome, { mode: 0o700 });
  gpg(sourceHome, [
    "--passphrase", "",
    "--quick-generate-key",
    "Release Pipeline Test <release-pipeline@example.invalid>",
    "ed25519", "cert", "0",
  ]);
  const [primary] = keyFingerprints(sourceHome);
  gpg(sourceHome, ["--passphrase", "", "--quick-add-key", primary, "ed25519", "sign", "0"]);
  gpg(sourceHome, ["--passphrase", "", "--quick-add-key", primary, "cv25519", "encr", "0"]);
  const [, signing, encryption] = keyFingerprints(sourceHome);
  const publicPath = join(root, "public.asc");
  const signingSecretPath = join(root, "signing-secret.asc");
  const encryptionSecretPath = join(root, "encryption-secret.asc");
  gpg(sourceHome, ["--armor", "--output", publicPath, "--export", primary]);
  gpg(sourceHome, [
    "--passphrase", "", "--armor", "--output", signingSecretPath,
    "--export-secret-subkeys", `${signing}!`,
  ]);
  gpg(sourceHome, [
    "--passphrase", "", "--armor", "--output", encryptionSecretPath,
    "--export-secret-subkeys", `${encryption}!`,
  ]);
  gpg(validHome, ["--import", publicPath]);
  gpg(validHome, ["--import", signingSecretPath]);
  assert.equal(validateSigningKeyHome({
    gnupgHome: validHome,
    primaryFingerprint: primary,
    signingFingerprint: signing,
  }), true);
  assert.throws(() => validateSigningKeyHome({
    gnupgHome: sourceHome,
    primaryFingerprint: primary,
    signingFingerprint: signing,
  }), /no primary secret material/u);
  gpg(validHome, ["--import", encryptionSecretPath]);
  assert.throws(() => validateSigningKeyHome({
    gnupgHome: validHome,
    primaryFingerprint: primary,
    signingFingerprint: signing,
  }), /exactly one valid non-expiring pinned signing subkey/u);
});

test("release keyring rejects even a still-valid key that carries an expiry", (t) => {
  const root = mkdtempSync("/tmp/release-expiring-keyring-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceHome = join(root, "source");
  const strippedHome = join(root, "stripped");
  mkdirSync(sourceHome, { mode: 0o700 });
  mkdirSync(strippedHome, { mode: 0o700 });
  gpg(sourceHome, [
    "--passphrase", "",
    "--quick-generate-key",
    "Expiring Release Test <expiring-release@example.invalid>",
    "ed25519", "cert", "1d",
  ]);
  const [primary] = keyFingerprints(sourceHome);
  gpg(sourceHome, ["--passphrase", "", "--quick-add-key", primary, "ed25519", "sign", "1d"]);
  const [, signing] = keyFingerprints(sourceHome);
  const publicPath = join(root, "public.asc");
  const signingSecretPath = join(root, "signing-secret.asc");
  gpg(sourceHome, ["--armor", "--output", publicPath, "--export", primary]);
  gpg(sourceHome, [
    "--passphrase", "", "--armor", "--output", signingSecretPath,
    "--export-secret-subkeys", `${signing}!`,
  ]);
  gpg(strippedHome, ["--import", publicPath]);
  gpg(strippedHome, ["--import", signingSecretPath]);
  assert.throws(() => validateSigningKeyHome({
    gnupgHome: strippedHome,
    primaryFingerprint: primary,
    signingFingerprint: signing,
  }), /valid non-expiring pinned primary key/u);
});

test("runtime discovery admits only the declared v2 runtime module", () => {
  assert.deepEqual(discoverV2RuntimeModulePaths({
    "src/v2/gate-runtime.mjs": {},
    ".github/workflows/codex-review-gate.yml": {},
    "action.yml": {},
  }), ["src/v2/gate-runtime.mjs"]);
});

test("manifest writer is create-only and byte-stable", async () => {
  const root = mkdtempSync(join(tmpdir(), "release-provenance-write-"));
  try {
    const path = join(root, "release-provenance.json");
    const result = await writeManifest(path, { schema: "test", value: 2 });
    assert.match(result.digest, /^[0-9a-f]{64}$/u);
    assert.equal(readFileSync(path, "utf8"), '{\n  "schema": "test",\n  "value": 2\n}\n');
    await assert.rejects(() => writeManifest(path, { changed: true }), /EEXIST/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
