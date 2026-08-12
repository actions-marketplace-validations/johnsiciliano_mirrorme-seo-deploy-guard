// Copyright 2025-2026 Alcove Research LLC
// SPDX-License-Identifier: Apache-2.0
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  actionMain,
  apiRequest,
  isForkPullRequest,
  parseIgnoredRoutes,
  runAction,
  validateUrl,
  verifyEventProvenance,
  waitForCapture,
} = require("./index.js");

const ACTION_ENV = [
  "GITHUB_EVENT_NAME",
  "GITHUB_EVENT_PATH",
  "GITHUB_REPOSITORY",
  "GITHUB_OUTPUT",
  "GITHUB_STEP_SUMMARY",
  "INPUT_ALLOW_FORK_PREVIEWS",
  "INPUT_ALLOW_UNVERIFIED_EVENT",
  "INPUT_API_BASE",
  "INPUT_API_KEY",
  "INPUT_FAIL_ON_REGRESSION",
  "INPUT_IGNORED_ROUTES",
  "INPUT_MAX_PAGES",
  "INPUT_MIN_CONTENT_RETENTION",
  "INPUT_POLL_TIMEOUT_SECONDS",
  "INPUT_PREVIEW_URL",
  "INPUT_PRODUCTION_URL",
];

function isolateEnvironment(t) {
  const original = new Map(ACTION_ENV.map((name) => [name, process.env[name]]));
  const originalExitCode = process.exitCode;
  for (const name of ACTION_ENV) delete process.env[name];
  process.exitCode = undefined;
  t.after(() => {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    process.exitCode = originalExitCode;
  });
}

function configureActionFiles(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mirrorme-action-test-"));
  const outputPath = path.join(directory, "output");
  const summaryPath = path.join(directory, "summary");
  fs.writeFileSync(outputPath, "");
  fs.writeFileSync(summaryPath, "");
  process.env.GITHUB_OUTPUT = outputPath;
  process.env.GITHUB_STEP_SUMMARY = summaryPath;
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return { outputPath, summaryPath };
}

function configureRequiredInputs() {
  process.env.GITHUB_EVENT_NAME = "workflow_dispatch";
  process.env.INPUT_API_KEY = "mm_test_secret";
  process.env.INPUT_PRODUCTION_URL = "https://example.com";
  process.env.INPUT_PREVIEW_URL = "https://preview.example.dev";
}

function readOutputs(outputPath) {
  const outputs = {};
  for (const line of fs.readFileSync(outputPath, "utf8").trim().split("\n")) {
    if (!line) continue;
    const separator = line.indexOf("=");
    outputs[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return outputs;
}

function mockRequest({ passed = true } = {}) {
  const calls = [];
  const request = async (_apiBase, _apiKey, route, options = {}) => {
    calls.push({ route, options });
    if (route === "/v1/captures" && options.method === "POST") {
      return {
        id: options.body.start_url.includes("preview") ? "cap_preview" : "cap_production",
      };
    }
    if (route.startsWith("/v1/captures/")) {
      return { id: route.split("/").at(-1), status: "done" };
    }
    if (route === "/v1/deploy-guards/evaluate") {
      return passed
        ? {
          passed: true,
          conclusion: "success",
          summary: {
            findings: 0,
            text: "SEO deploy guard passed",
          },
          checks: [
            { id: "noindex", passed: true, finding_count: 0, findings: [] },
          ],
          github_outputs: {
            passed: "true",
            conclusion: "success",
            failed_checks: "",
            finding_count: "0",
            summary: "SEO deploy guard passed",
          },
          markdown: "## ✅ MirrorMe SEO deploy guard: passed\n",
        }
        : {
          passed: false,
          conclusion: "failure",
          summary: {
            findings: 2,
            text: "2 SEO regressions across 1 check",
          },
          checks: [
            {
              id: "noindex",
              passed: false,
              finding_count: 2,
              findings: [{}, {}],
            },
          ],
          github_outputs: {
            passed: "false",
            conclusion: "failure",
            failed_checks: "noindex",
            finding_count: "2",
            summary: "2 SEO regressions across 1 check",
          },
          markdown: "## ❌ MirrorMe SEO deploy guard: blocked\n",
        };
    }
    throw new Error(`Unexpected request: ${route}`);
  };
  return { calls, request };
}

test("validateUrl accepts HTTPS and strips fragments and trailing slashes", () => {
  assert.equal(
    validateUrl("https://example.com/path/#fragment", "target"),
    "https://example.com/path",
  );
});

test("validateUrl rejects credentials and insecure remote HTTP", () => {
  assert.throws(
    () => validateUrl("https://user:pass@example.com/", "target"),
    /credentials/,
  );
  assert.throws(
    () => validateUrl("http://example.com/", "target"),
    /HTTPS/,
  );
  assert.equal(
    validateUrl("http://localhost:8000/", "api", { allowHttpLocalhost: true }),
    "http://localhost:8000",
  );
});

test("parseIgnoredRoutes validates, de-duplicates, and limits route inputs", () => {
  assert.deepEqual(parseIgnoredRoutes("/health,\n/docs\n/health"), ["/health", "/docs"]);
  assert.throws(() => parseIgnoredRoutes("health"), /start with/);
  assert.throws(
    () => parseIgnoredRoutes(
      Array.from({ length: 101 }, (_, index) => `/route-${index}`).join(","),
    ),
    /at most 100/,
  );
  assert.throws(() => parseIgnoredRoutes(`/${"x".repeat(2_000)}`), /2,000/);
});

test("fork detection fails closed when event provenance cannot be verified", (t) => {
  isolateEnvironment(t);
  process.env.GITHUB_EVENT_NAME = "pull_request";
  assert.throws(() => isForkPullRequest(), /GITHUB_EVENT_PATH/);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "mirrorme-event-test-"));
  const eventPath = path.join(directory, "event.json");
  fs.writeFileSync(eventPath, JSON.stringify({
    pull_request: {
      head: { repo: { full_name: "contributor/fork" } },
      base: { repo: { full_name: "owner/project" } },
    },
  }));
  process.env.GITHUB_EVENT_PATH = eventPath;
  process.env.GITHUB_REPOSITORY = "owner/project";
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(isForkPullRequest(), true);
});

test("event provenance defaults to workflow dispatch and hard-blocks pull_request_target", (t) => {
  isolateEnvironment(t);
  process.env.GITHUB_EVENT_NAME = "deployment_status";
  assert.throws(() => verifyEventProvenance(), /not trusted by default/);
  assert.doesNotThrow(() => verifyEventProvenance({ allowUnverifiedEvent: true }));

  process.env.GITHUB_EVENT_NAME = "pull_request_target";
  assert.throws(
    () => verifyEventProvenance({
      allowForkPreviews: true,
      allowUnverifiedEvent: true,
    }),
    /pull_request_target is blocked/,
  );
});

test("apiRequest provides a scoped hint without exposing arbitrary response bodies", async () => {
  await assert.rejects(
    apiRequest("https://api.example.test", "secret", "/v1/captures", {
      fetchImpl: async () => new Response("<html>private upstream error</html>", {
        status: 403,
        headers: { "x-request-id": "req_123" },
      }),
    }),
    (error) => {
      assert.match(error.message, /member API key/);
      assert.match(error.message, /req_123/);
      assert.doesNotMatch(error.message, /private upstream error/);
      assert.doesNotMatch(error.message, /secret/);
      return true;
    },
  );
});

test("waitForCapture rejects unknown terminal states", async () => {
  await assert.rejects(
    waitForCapture(
      async () => ({ status: "mystery" }),
      "https://api.example.test",
      "key",
      "cap_123",
      30,
      "Preview",
      { sleepFn: async () => {} },
    ),
    /unknown status/,
  );
});

test("actionMain cancels sibling capture polling when either capture fails", async (t) => {
  isolateEnvironment(t);
  configureActionFiles(t);
  configureRequiredInputs();

  let releasePreviewFailure;
  const productionSleeping = new Promise((resolve) => {
    releasePreviewFailure = resolve;
  });
  let siblingCanceled = false;
  const sleepFn = (_ms, { signal } = {}) => new Promise((_resolve, reject) => {
    releasePreviewFailure();
    signal.addEventListener("abort", () => {
      siblingCanceled = true;
      reject(new Error("poll sleep aborted"));
    }, { once: true });
  });
  const request = async (_apiBase, _apiKey, route, options = {}) => {
    if (route === "/v1/captures" && options.method === "POST") {
      return {
        id: options.body.start_url.includes("preview") ? "cap_preview" : "cap_production",
      };
    }
    if (route === "/v1/captures/cap_production") {
      return { id: "cap_production", status: "running" };
    }
    if (route === "/v1/captures/cap_preview") {
      await productionSleeping;
      throw new Error("preview polling failed");
    }
    throw new Error(`Unexpected request: ${route}`);
  };

  await assert.rejects(
    actionMain({ request, sleepFn }),
    /preview polling failed/,
  );
  assert.equal(siblingCanceled, true);
});

test("actionMain writes stable outputs and a job summary on success", async (t) => {
  isolateEnvironment(t);
  const { outputPath, summaryPath } = configureActionFiles(t);
  configureRequiredInputs();
  process.env.INPUT_IGNORED_ROUTES = "/health\n/preview-only";
  const { calls, request } = mockRequest();

  await actionMain({ request, sleepFn: async () => {} });

  assert.deepEqual(readOutputs(outputPath), {
    "production-capture-id": "cap_production",
    "preview-capture-id": "cap_preview",
    passed: "true",
    conclusion: "success",
    "failed-checks": "",
    "finding-count": "0",
    summary: "SEO deploy guard passed",
  });
  assert.match(fs.readFileSync(summaryPath, "utf8"), /deploy guard: passed/);
  const evaluation = calls.find((call) => call.route === "/v1/deploy-guards/evaluate");
  assert.deepEqual(evaluation.options.body.ignored_routes, ["/health", "/preview-only"]);
  assert.equal(process.exitCode, undefined);
});

test("regressions produce failure outputs and fail by default", async (t) => {
  isolateEnvironment(t);
  const { outputPath } = configureActionFiles(t);
  configureRequiredInputs();
  const { request } = mockRequest({ passed: false });

  await actionMain({ request, sleepFn: async () => {} });

  assert.deepEqual(readOutputs(outputPath), {
    "production-capture-id": "cap_production",
    "preview-capture-id": "cap_preview",
    passed: "false",
    conclusion: "failure",
    "failed-checks": "noindex",
    "finding-count": "2",
    summary: "2 SEO regressions across 1 check",
  });
  assert.equal(process.exitCode, 1);
});

test("fail-on-regression false preserves failure outputs without failing the step", async (t) => {
  isolateEnvironment(t);
  const { outputPath } = configureActionFiles(t);
  configureRequiredInputs();
  process.env.INPUT_FAIL_ON_REGRESSION = "false";
  const { request } = mockRequest({ passed: false });

  await actionMain({ request, sleepFn: async () => {} });

  const outputs = readOutputs(outputPath);
  assert.equal(outputs.passed, "false");
  assert.equal(outputs.conclusion, "failure");
  assert.equal(outputs["finding-count"], "2");
  assert.equal(process.exitCode, undefined);
});

test("runAction exposes an error conclusion when setup fails", async (t) => {
  isolateEnvironment(t);
  const { outputPath, summaryPath } = configureActionFiles(t);

  await runAction();

  assert.deepEqual(readOutputs(outputPath), {
    passed: "false",
    conclusion: "error",
    "failed-checks": "",
    "finding-count": "0",
    summary: "api-key is required",
  });
  assert.match(fs.readFileSync(summaryPath, "utf8"), /could not run/);
  assert.equal(process.exitCode, 1);
});

test("action metadata targets Node 24 and references a committed entrypoint", () => {
  const metadata = fs.readFileSync(path.join(__dirname, "action.yml"), "utf8");
  assert.match(metadata, /\busing:\s*node24\b/);
  const entrypoint = metadata.match(/\bmain:\s*(\S+)/)?.[1];
  assert.equal(entrypoint, "index.js");
  assert.equal(fs.existsSync(path.join(__dirname, entrypoint)), true);
});
