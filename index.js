// Copyright 2025-2026 Alcove Research LLC
// SPDX-License-Identifier: Apache-2.0
"use strict";

const fs = require("node:fs");

const ACTION_NAME = "MirrorMe SEO deploy guard";
const DEFAULT_API_BASE = "https://api.mirrorme.cloud";
const REQUEST_TIMEOUT_MS = 45_000;
const POLL_INTERVAL_MS = 5_000;
const MAX_IGNORED_ROUTES = 100;
const MAX_IGNORED_ROUTE_LENGTH = 2_000;

function input(name, fallback = "") {
  return (process.env[`INPUT_${name.toUpperCase().replaceAll("-", "_")}`] || fallback).trim();
}

function booleanInput(name, fallback) {
  const value = input(name, fallback ? "true" : "false").toLowerCase();
  if (!["true", "false"].includes(value)) {
    throw new Error(`${name} must be true or false`);
  }
  return value === "true";
}

function numberInput(name, fallback, min, max, { integer = false } = {}) {
  const raw = input(name, String(fallback));
  const value = Number(raw);
  if (
    !Number.isFinite(value)
    || value < min
    || value > max
    || (integer && !Number.isInteger(value))
  ) {
    const type = integer ? "an integer" : "a number";
    throw new Error(`${name} must be ${type} between ${min} and ${max}`);
  }
  return value;
}

function validateUrl(raw, label, { allowHttpLocalhost = false } = {}) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be an absolute URL`);
  }
  const local = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !(allowHttpLocalhost && local && parsed.protocol === "http:")) {
    throw new Error(`${label} must use HTTPS`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain credentials`);
  }
  parsed.hash = "";
  return parsed.toString().replace(/\/$/, "");
}

function parseIgnoredRoutes(raw) {
  const routes = raw
    .split(/[,\n]/)
    .map((value) => value.trim())
    .filter(Boolean);
  if (routes.length > MAX_IGNORED_ROUTES) {
    throw new Error(`ignored-routes supports at most ${MAX_IGNORED_ROUTES} paths`);
  }
  for (const route of routes) {
    if (!route.startsWith("/")) {
      throw new Error(`ignored-routes entries must start with /: ${route.slice(0, 80)}`);
    }
    if (route.length > MAX_IGNORED_ROUTE_LENGTH) {
      throw new Error(
        `ignored-routes entries must be ${MAX_IGNORED_ROUTE_LENGTH.toLocaleString()} characters or fewer`,
      );
    }
  }
  return [...new Set(routes)];
}

function oneLine(value, maxLength = 500) {
  return String(value ?? "")
    .replaceAll(/\r?\n/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function escapeCommandData(value) {
  return String(value)
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

function escapeCommandProperty(value) {
  return escapeCommandData(value)
    .replaceAll(":", "%3A")
    .replaceAll(",", "%2C");
}

function emitCommand(command, properties, message) {
  const serializedProperties = Object.entries(properties || {})
    .map(([key, value]) => `${key}=${escapeCommandProperty(value)}`)
    .join(",");
  process.stdout.write(
    `::${command}${serializedProperties ? ` ${serializedProperties}` : ""}::${escapeCommandData(message)}\n`,
  );
}

function isForkPullRequest() {
  if (String(process.env.GITHUB_EVENT_NAME || "") !== "pull_request") return false;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    throw new Error("Cannot verify pull-request origin because GITHUB_EVENT_PATH is missing");
  }
  let event;
  try {
    event = JSON.parse(fs.readFileSync(eventPath, "utf8"));
  } catch {
    throw new Error("Cannot verify pull-request origin from GITHUB_EVENT_PATH");
  }
  const head = event.pull_request?.head?.repo?.full_name;
  const base = event.pull_request?.base?.repo?.full_name;
  if (!head || !base) {
    throw new Error("Cannot verify pull-request repository ownership from the event payload");
  }
  const repository = String(process.env.GITHUB_REPOSITORY || "").trim();
  if (!repository) {
    throw new Error("Cannot verify pull-request origin because GITHUB_REPOSITORY is missing");
  }
  if (base !== repository) {
    throw new Error("Pull-request base repository does not match GITHUB_REPOSITORY");
  }
  return head !== base;
}

function verifyEventProvenance({
  allowForkPreviews = false,
  allowUnverifiedEvent = false,
} = {}) {
  const eventName = String(process.env.GITHUB_EVENT_NAME || "").trim();
  if (eventName === "pull_request_target") {
    throw new Error(
      "pull_request_target is blocked because it can expose secrets while running untrusted pull-request code.",
    );
  }
  if (eventName === "workflow_dispatch") return;
  if (eventName === "pull_request") {
    if (isForkPullRequest() && !allowForkPreviews) {
      throw new Error(
        "Fork preview blocked by default. Review the workflow trust boundary before enabling allow-fork-previews.",
      );
    }
    return;
  }
  if (!allowUnverifiedEvent) {
    throw new Error(
      `GitHub event ${eventName || "(missing)"} is not trusted by default. `
        + "Use workflow_dispatch, or explicitly set allow-unverified-event only after reviewing event provenance.",
    );
  }
  emitCommand(
    "warning",
    { title: ACTION_NAME },
    `Running for unverified GitHub event ${eventName || "(missing)"} by explicit opt-in.`,
  );
}

function safeErrorPayload(text) {
  try {
    const payload = JSON.parse(text);
    const detail = payload?.detail;
    if (typeof detail === "string") return oneLine(detail);
    if (detail?.message) return oneLine(detail.message);
    if (typeof payload?.message === "string") return oneLine(payload.message);
  } catch {
    // Only explicit JSON error fields are safe to return to workflow logs.
  }
  return "MirrorMe API request failed";
}

function statusHint(status) {
  if (status === 401) return "Check that MIRRORME_API_KEY is current.";
  if (status === 403) {
    return "Use a member API key with only captures:read and captures:write.";
  }
  if (status === 404) return "Check api-base and confirm the deploy-guard API is available.";
  if (status === 422) return "Check the URLs and deploy-guard input values.";
  if (status === 429) return "MirrorMe rate-limited the request; retry the workflow later.";
  if (status >= 500) return "MirrorMe is temporarily unavailable; retry the workflow.";
  return "";
}

async function apiRequest(
  apiBase,
  apiKey,
  path,
  {
    method = "GET",
    body,
    fetchImpl = globalThis.fetch,
    signal,
  } = {},
) {
  if (typeof fetchImpl !== "function") {
    throw new Error("This action requires a Node.js runtime with fetch support");
  }
  const headers = {
    accept: "application/json",
    "user-agent": "MirrorMe-SEO-Deploy-Guard/1",
    "x-api-key": apiKey,
  };
  if (body !== undefined) headers["content-type"] = "application/json";

  let response;
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestSignal = signal
    ? AbortSignal.any([signal, timeoutSignal])
    : timeoutSignal;
  try {
    response = await fetchImpl(`${apiBase}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: requestSignal,
    });
  } catch (error) {
    const canceled = Boolean(signal?.aborted);
    const timedOut = error?.name === "AbortError" || error?.name === "TimeoutError";
    throw new Error(
      canceled
        ? `${method} ${path} was canceled`
        : timedOut
        ? `${method} ${path} timed out after ${REQUEST_TIMEOUT_MS / 1_000} seconds`
        : `${method} ${path} could not reach the MirrorMe API`,
    );
  }

  let text;
  try {
    text = await response.text();
  } catch {
    throw new Error(`${method} ${path} returned an unreadable response`);
  }
  if (!response.ok) {
    const requestId = oneLine(response.headers?.get?.("x-request-id") || "", 120);
    const hint = statusHint(response.status);
    throw new Error(
      [
        `${method} ${path} returned ${response.status}: ${safeErrorPayload(text)}`,
        hint,
        requestId ? `Request ID: ${requestId}.` : "",
      ].filter(Boolean).join(" "),
    );
  }
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${method} ${path} returned invalid JSON`);
  }
}

function sleep(ms, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException("Operation aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new DOMException("Operation aborted", "AbortError"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function createCapture(request, apiBase, apiKey, startUrl, maxPages) {
  const capture = await request(apiBase, apiKey, "/v1/captures", {
    method: "POST",
    body: {
      start_url: startUrl,
      options: {
        max_pages: maxPages,
        max_depth: 2,
        use_sitemap: true,
        obey_robots: true,
        seo: true,
        raw_html: true,
        screenshots: false,
      },
    },
  });
  if (!capture || typeof capture.id !== "string" || !capture.id.trim()) {
    throw new Error("MirrorMe did not return a capture ID");
  }
  return capture;
}

async function waitForCapture(
  request,
  apiBase,
  apiKey,
  captureId,
  timeoutSeconds,
  label,
  {
    sleepFn = sleep,
    now = Date.now,
    pollIntervalMs = POLL_INTERVAL_MS,
    signal,
  } = {},
) {
  function canceledError() {
    const error = new Error(`${label} capture ${captureId} polling was canceled`);
    error.name = "AbortError";
    error.code = "MIRRORME_CAPTURE_POLL_ABORTED";
    return error;
  }
  function throwIfCanceled() {
    if (signal?.aborted) throw canceledError();
  }

  const deadline = now() + timeoutSeconds * 1_000;
  let lastStatus = "";
  while (now() < deadline) {
    throwIfCanceled();
    let capture;
    try {
      capture = await request(
        apiBase,
        apiKey,
        `/v1/captures/${encodeURIComponent(captureId)}`,
        { signal },
      );
    } catch (error) {
      if (signal?.aborted) throw canceledError();
      throw error;
    }
    const status = String(capture?.status || "").toLowerCase();
    if (!status) throw new Error(`${label} capture ${captureId} returned no status`);
    if (status !== lastStatus) {
      console.log(`${label} capture ${captureId}: ${status}`);
      lastStatus = status;
    }
    if (status === "done") return capture;
    if (["error", "failed", "canceled", "cancelled"].includes(status)) {
      const detail = oneLine(capture.error || "capture failed");
      throw new Error(`${label} capture ${captureId} ${status}: ${detail}`);
    }
    if (!["queued", "pending", "running"].includes(status)) {
      throw new Error(`${label} capture ${captureId} returned unknown status: ${oneLine(status)}`);
    }
    try {
      await sleepFn(
        Math.min(pollIntervalMs, Math.max(0, deadline - now())),
        { signal },
      );
    } catch (error) {
      if (signal?.aborted) throw canceledError();
      throw error;
    }
  }
  throwIfCanceled();
  throw new Error(
    `${label} capture ${captureId} did not finish within ${timeoutSeconds} seconds`,
  );
}

async function waitForCapturePair(
  request,
  apiBase,
  apiKey,
  production,
  preview,
  timeoutSeconds,
  { sleepFn = sleep, now = Date.now } = {},
) {
  const controller = new AbortController();
  let primaryError;
  const poll = (capture, label) => waitForCapture(
    request,
    apiBase,
    apiKey,
    capture.id,
    timeoutSeconds,
    label,
    { sleepFn, now, signal: controller.signal },
  ).catch((error) => {
    if (error?.code !== "MIRRORME_CAPTURE_POLL_ABORTED" && !primaryError) {
      primaryError = error;
      controller.abort(new Error("Sibling capture polling stopped"));
    }
    throw error;
  });

  const settled = await Promise.allSettled([
    poll(production, "Production"),
    poll(preview, "Preview"),
  ]);
  if (primaryError) throw primaryError;
  const rejected = settled.find((result) => result.status === "rejected");
  if (rejected) throw rejected.reason;
  return settled.map((result) => result.value);
}

function appendFile(path, value) {
  if (path) fs.appendFileSync(path, value, { encoding: "utf8" });
}

function setOutput(name, value) {
  appendFile(process.env.GITHUB_OUTPUT, `${name}=${oneLine(value, 20_000)}\n`);
}

function setCoreOutputs({
  passed,
  conclusion,
  failedChecks = "",
  findingCount = 0,
  summary = "",
}) {
  setOutput("passed", passed ? "true" : "false");
  setOutput("conclusion", conclusion);
  setOutput("failed-checks", failedChecks);
  setOutput("finding-count", findingCount);
  setOutput("summary", summary);
}

function addSummary(markdown) {
  appendFile(process.env.GITHUB_STEP_SUMMARY, `${String(markdown).trim().slice(0, 1_000_000)}\n`);
}

function resultOutputs(result) {
  if (!result || typeof result !== "object" || typeof result.passed !== "boolean") {
    throw new Error("Deploy-guard API returned an invalid result");
  }
  const failedFromChecks = Array.isArray(result.checks)
    ? result.checks
      .filter((check) => check && check.passed === false && typeof check.id === "string")
      .map((check) => check.id)
    : [];
  const providedFailedChecks = String(result.github_outputs?.failed_checks || "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => /^[a-z0-9_-]+$/i.test(value));
  const failedChecks = [...new Set(
    failedFromChecks.length ? failedFromChecks : providedFailedChecks,
  )].join(",");

  const findingsFromChecks = Array.isArray(result.checks)
    ? result.checks.reduce((total, check) => (
      total + (Number.isInteger(check?.finding_count) && check.finding_count >= 0
        ? check.finding_count
        : Array.isArray(check?.findings) ? check.findings.length : 0)
    ), 0)
    : undefined;
  const providedFindingCount = Number(
    result.summary?.findings ?? result.github_outputs?.finding_count,
  );
  const findingCount = findingsFromChecks ?? (
    Number.isInteger(providedFindingCount) && providedFindingCount >= 0
      ? providedFindingCount
      : 0
  );
  const summary = oneLine(
    result.summary?.text
      || result.github_outputs?.summary
      || (result.passed
        ? "SEO deploy guard passed"
        : `${findingCount} SEO regression(s) found`),
    2_000,
  );
  return {
    passed: result.passed,
    conclusion: result.passed ? "success" : "failure",
    failedChecks,
    findingCount,
    summary,
  };
}

function markdownSafe(value) {
  return oneLine(value, 2_000).replaceAll(/([\\`*_[\]<>])/g, "\\$1");
}

async function actionMain({
  request = apiRequest,
  sleepFn = sleep,
  now = Date.now,
} = {}) {
  const apiKey = input("api-key");
  if (!apiKey) throw new Error("api-key is required");
  emitCommand("add-mask", {}, apiKey);

  const allowForkPreviews = booleanInput("allow-fork-previews", false);
  const allowUnverifiedEvent = booleanInput("allow-unverified-event", false);
  const failOnRegression = booleanInput("fail-on-regression", true);
  verifyEventProvenance({ allowForkPreviews, allowUnverifiedEvent });

  const apiBase = validateUrl(input("api-base", DEFAULT_API_BASE), "api-base", {
    allowHttpLocalhost: true,
  });
  const productionUrl = validateUrl(input("production-url"), "production-url");
  const previewUrl = validateUrl(input("preview-url"), "preview-url");
  if (productionUrl === previewUrl) {
    throw new Error("production-url and preview-url must identify different deployments");
  }
  const maxPages = numberInput("max-pages", 25, 1, 100, { integer: true });
  const timeoutSeconds = numberInput(
    "poll-timeout-seconds",
    600,
    30,
    3_600,
    { integer: true },
  );
  const minContentRetention = numberInput("min-content-retention", 0.5, 0.01, 1);
  const ignoredRoutes = parseIgnoredRoutes(input("ignored-routes"));

  console.log(
    `Capturing production and preview deployments (up to ${maxPages} pages each; `
      + `${ignoredRoutes.length} ignored route(s)).`,
  );
  const [productionResult, previewResult] = await Promise.allSettled([
    createCapture(request, apiBase, apiKey, productionUrl, maxPages),
    createCapture(request, apiBase, apiKey, previewUrl, maxPages),
  ]);

  if (productionResult.status === "fulfilled") {
    setOutput("production-capture-id", productionResult.value.id);
  }
  if (previewResult.status === "fulfilled") {
    setOutput("preview-capture-id", previewResult.value.id);
  }
  const creationErrors = [];
  if (productionResult.status === "rejected") {
    creationErrors.push(`production: ${oneLine(productionResult.reason?.message || productionResult.reason)}`);
  }
  if (previewResult.status === "rejected") {
    creationErrors.push(`preview: ${oneLine(previewResult.reason?.message || previewResult.reason)}`);
  }
  if (creationErrors.length) {
    throw new Error(`Could not create both captures (${creationErrors.join("; ")})`);
  }

  const production = productionResult.value;
  const preview = previewResult.value;
  await waitForCapturePair(
    request,
    apiBase,
    apiKey,
    production,
    preview,
    timeoutSeconds,
    { sleepFn, now },
  );

  const result = await request(apiBase, apiKey, "/v1/deploy-guards/evaluate", {
    method: "POST",
    body: {
      production_capture_id: production.id,
      preview_capture_id: preview.id,
      production_origin: productionUrl,
      preview_origin: previewUrl,
      min_content_retention: minContentRetention,
      ignored_routes: ignoredRoutes,
    },
  });
  const outputs = resultOutputs(result);
  setCoreOutputs(outputs);
  addSummary(
    typeof result.markdown === "string" && result.markdown.trim()
      ? result.markdown
      : `## MirrorMe SEO deploy guard\n\n${outputs.summary}`,
  );
  console.log(outputs.summary);

  if (!outputs.passed) {
    emitCommand(
      failOnRegression ? "error" : "warning",
      { title: ACTION_NAME },
      outputs.summary,
    );
    if (failOnRegression) process.exitCode = 1;
  }
  return result;
}

async function runAction(options) {
  try {
    return await actionMain(options);
  } catch (error) {
    const message = oneLine(error instanceof Error ? error.message : error, 2_000);
    setCoreOutputs({
      passed: false,
      conclusion: "error",
      summary: message || "MirrorMe SEO deploy guard could not run",
    });
    emitCommand("error", { title: ACTION_NAME }, message);
    addSummary(
      `## ❌ MirrorMe SEO deploy guard could not run\n\n${markdownSafe(message)}`,
    );
    process.exitCode = 1;
    return undefined;
  }
}

if (require.main === module) {
  void runAction();
}

module.exports = {
  actionMain,
  apiRequest,
  isForkPullRequest,
  numberInput,
  parseIgnoredRoutes,
  resultOutputs,
  runAction,
  validateUrl,
  verifyEventProvenance,
  waitForCapture,
  waitForCapturePair,
};
