import { Buffer } from "node:buffer";

import {
  MAX_RESPONSE_BYTES,
  V2_HARD_LIMITS,
  V2_LIMITS_PROFILES,
  V2_RETRYABLE_STATUS,
  canonicalPositiveId,
  isNonNegativeSafeInteger,
  oneLine,
  sleepMilliseconds,
} from "./v2-common.mjs";

export class V2RuntimeFailure extends Error {
  constructor(message, {
    executionHealth = "unhealthy",
    recoveryCode = null,
    gateOutcome = null,
    counts = null,
    httpStatus = null,
    responseReceived = false,
    responsePhase = "none",
    retrySafe = undefined,
    requiresReplacementPr = false,
    reviewThreadsStatus = null,
  } = {}) {
    super(message);
    this.name = "V2RuntimeFailure";
    this.executionHealth = executionHealth;
    this.recoveryCode = recoveryCode;
    this.gateOutcome = gateOutcome;
    this.counts = counts;
    this.httpStatus = httpStatus;
    this.responseReceived = responseReceived;
    this.responsePhase = responsePhase;
    this.retrySafe = retrySafe;
    this.requiresReplacementPr = requiresReplacementPr === true;
    this.reviewThreadsStatus = reviewThreadsStatus;
  }
}

export class V2ResponseSizeFailure extends V2RuntimeFailure {
  constructor(message, options = {}) {
    super(message, options);
    this.name = "V2ResponseSizeFailure";
  }
}

export function transientV2SafeReadFailure(message, {
  httpStatus = null,
  responseReceived = false,
  responsePhase = "transport",
} = {}) {
  return new V2RuntimeFailure(message, {
    recoveryCode: "retry_reconcile",
    retrySafe: true,
    httpStatus,
    responseReceived,
    responsePhase,
  });
}

export function v2HttpFailure(method, path, response, data = null) {
  const detail = typeof data?.message === "string"
    ? `: ${oneLine(data.message, "GitHub API error").slice(0, 1_000)}`
    : "";
  const options = response.status === 401 || response.status === 403
    ? {
        recoveryCode: "repair_permissions",
        httpStatus: response.status,
        responseReceived: true,
        responsePhase: "http",
      }
    : {
        httpStatus: response.status,
        responseReceived: true,
        responsePhase: "http",
      };
  return new V2RuntimeFailure(
    `GitHub ${method} ${path} returned HTTP ${response.status}${detail}`,
    options,
  );
}

export class V2SnapshotDeadlineFailure extends V2RuntimeFailure {
  constructor(label) {
    super(`The GitHub snapshot stability deadline expired while loading ${label}`, {
      recoveryCode: "wait_then_reconcile",
    });
    this.name = "V2SnapshotDeadlineFailure";
    this.stabilityDeadlineExceeded = true;
  }
}

export class V2StaleFailure extends V2RuntimeFailure {
  constructor(message) {
    super(message, {
      executionHealth: "healthy",
      gateOutcome: "not_applicable",
      recoveryCode: "refresh_head",
    });
    this.name = "V2StaleFailure";
  }
}

export class V2HeadChangedFailure extends V2StaleFailure {
  constructor(message) {
    super(message);
    this.name = "V2HeadChangedFailure";
  }
}

export function monotonicMilliseconds() {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

export async function sleepV2RetryDelay(milliseconds, budget, label) {
  budget?.assertWithinDeadline(label);
  const remaining = budget?.remainingMilliseconds() ?? Number.POSITIVE_INFINITY;
  await sleepMilliseconds(Math.max(1, Math.min(milliseconds, remaining)));
  budget?.assertWithinDeadline(label);
}

export async function readBoundedResponseText(response, maxBytes, label) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text) > maxBytes) {
      throw new V2ResponseSizeFailure(
        `GitHub response for ${label} exceeded ${maxBytes} bytes`,
      );
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) {
        await reader.cancel("response too large").catch(() => {});
        throw new V2ResponseSizeFailure(
          `GitHub response for ${label} exceeded ${maxBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), length).toString("utf8");
}

export function retryDelay(retryAfter, attempt) {
  if (/^[0-9]+$/u.test(String(retryAfter || ""))) {
    return Math.min(Number(retryAfter) * 1_000, 2_000);
  }
  return 250 * attempt;
}

export function inspectV2PaginationLink(value, label) {
  const raw = String(value || "").trim();
  if (raw === "") return { hasNext: false, nextUrl: null };
  const knownRelations = new Set(["next", "prev", "first", "last"]);
  let nextLinks = 0;
  let nextUrl = null;
  for (const entry of raw.split(",")) {
    const match = /^\s*<([^<>]+)>\s*((?:;\s*[A-Za-z][A-Za-z0-9_-]*\s*=\s*(?:"[^"]*"|[^;,\s]+)\s*)+)$/u.exec(entry);
    if (!match) {
      throw new V2RuntimeFailure(`${label} returned a malformed Link header`);
    }
    try {
      new URL(match[1], "https://pagination.invalid");
    } catch {
      throw new V2RuntimeFailure(`${label} returned a malformed Link target`);
    }
    const relations = [...match[2].matchAll(
      /;\s*rel\s*=\s*(?:"([^"]*)"|([^;,\s]+))/giu,
    )];
    if (relations.length !== 1) {
      throw new V2RuntimeFailure(`${label} returned a Link without one exact rel parameter`);
    }
    const relationValues = (relations[0][1] ?? relations[0][2])
      .split(/\s+/u)
      .filter(Boolean);
    if (
      relationValues.length === 0 ||
      relationValues.some((relation) => !knownRelations.has(relation))
    ) {
      throw new V2RuntimeFailure(`${label} returned an unrecognized Link relation`);
    }
    if (relationValues.includes("next")) {
      nextLinks += 1;
      nextUrl = match[1];
    }
  }
  if (nextLinks > 1) {
    throw new V2RuntimeFailure(`${label} returned more than one next Link`);
  }
  return { hasNext: nextLinks === 1, nextUrl };
}

export function exactNextLink(value, label) {
  return inspectV2PaginationLink(value, label).nextUrl;
}

export class V2SnapshotBudget {
  constructor(config, {
    deadlineMs = null,
    now = monotonicMilliseconds,
  } = {}) {
    this.profile = config.limitsProfile;
    this.maxPages = config.limits.maxPages;
    this.maxObjects = config.limits.maxObjects;
    this.maxAttempts = config.limits.maxAttempts;
    this.maxSnapshotBytes = config.limits.maxSnapshotBytes;
    this.requestTimeoutMs = config.limits.requestTimeoutMs;
    this.objects = 0;
    this.pages = 0;
    this.attempts = 0;
    this.responseBytes = 0;
    this.deadlineMs = deadlineMs;
    this.now = now;
  }

  remainingMilliseconds() {
    if (this.deadlineMs === null) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.deadlineMs - this.now());
  }

  assertWithinDeadline(label) {
    if (this.remainingMilliseconds() <= 0) {
      throw new V2SnapshotDeadlineFailure(label);
    }
  }

  requestTimeoutMilliseconds(label) {
    this.assertWithinDeadline(label);
    return Math.max(
      1,
      Math.ceil(Math.min(this.requestTimeoutMs, this.remainingMilliseconds())),
    );
  }

  consumeAttempt(label) {
    this.assertWithinDeadline(label);
    this.attempts += 1;
    if (this.attempts > this.maxAttempts) {
      throw this.limitFailure(
        `GitHub API attempt limit exceeded while loading ${label}: ` +
          `${this.attempts} > ${this.maxAttempts}`,
      );
    }
  }

  consumeObjects(count, label) {
    this.assertWithinDeadline(label);
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new V2RuntimeFailure(`Invalid object count while loading ${label}`);
    }
    this.objects += count;
    if (this.objects > this.maxObjects) {
      throw this.limitFailure(
        `Evidence object soft limit exceeded while loading ${label}: ` +
          `${this.objects} > ${this.maxObjects}`,
      );
    }
  }

  consumePage(label) {
    this.assertWithinDeadline(label);
    this.pages += 1;
    if (this.pages > this.maxPages) {
      throw this.limitFailure(
        `Aggregate GitHub pagination limit exceeded while loading ${label}: ` +
          `${this.pages} > ${this.maxPages}`,
        { expandedCanHelp: this.maxPages < V2_LIMITS_PROFILES.expanded.maxPages },
      );
    }
  }

  consumeResponseBytes(count, label) {
    this.assertWithinDeadline(label);
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_RESPONSE_BYTES) {
      throw new V2RuntimeFailure(`GitHub response byte limit exceeded while loading ${label}`);
    }
    this.responseBytes += count;
    if (this.responseBytes > this.maxSnapshotBytes) {
      throw this.limitFailure(
        `Aggregate GitHub snapshot response byte limit exceeded: ` +
          `${this.responseBytes} > ${this.maxSnapshotBytes}`,
      );
    }
  }

  limitFailure(message, { expandedCanHelp = true } = {}) {
    return new V2RuntimeFailure(message, {
      recoveryCode:
        this.profile === "default" && expandedCanHelp
          ? "use_expanded_limits"
          : "raise_protected_limit",
    });
  }
}

export class V2GitHubClient {
  constructor(config, fetchImpl) {
    if (typeof fetchImpl !== "function") {
      throw new V2RuntimeFailure("A fetch implementation is required");
    }
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  async request(method, path, body = undefined, { budget = null, safeRead = false } = {}) {
    const url = path.startsWith("http") ? path : `${this.config.apiUrl}${path}`;
    const attempts = safeRead ? 3 : 1;
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      budget?.consumeAttempt(path);
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(new Error("GitHub API request timed out")),
        budget?.requestTimeoutMilliseconds(path) ?? V2_HARD_LIMITS.requestTimeoutMs,
      );
      let response;
      let raw;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${this.config.token}`,
            "X-GitHub-Api-Version": "2022-11-28",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        raw = await readBoundedResponseText(response, MAX_RESPONSE_BYTES, path);
      } catch (error) {
        clearTimeout(timeout);
        if (budget && budget.remainingMilliseconds() <= 0) {
          throw new V2SnapshotDeadlineFailure(path);
        }
        if (
          response &&
          !response.ok &&
          (!safeRead || !V2_RETRYABLE_STATUS.has(response.status))
        ) {
          throw v2HttpFailure(method, path, response);
        }
        if (error instanceof V2ResponseSizeFailure) {
          error.httpStatus = response?.status ?? null;
          error.responseReceived = Boolean(response);
          error.responsePhase = response ? "body" : "transport";
          throw error;
        }
        const phase = response ? "response failed" : "failed";
        lastError = transientV2SafeReadFailure(
          `GitHub ${method} ${path} ${phase}: ${oneLine(
            error?.message || String(error),
            "unknown response failure",
          ).slice(0, 1_000)}`,
          {
            httpStatus: response?.status ?? null,
            responseReceived: Boolean(response),
            responsePhase: response ? "body" : "transport",
          },
        );
        if (safeRead && attempt < attempts) {
          await sleepV2RetryDelay(250 * attempt, budget, path);
          continue;
        }
        throw safeRead
          ? lastError
          : new V2RuntimeFailure(lastError.message, {
              httpStatus: lastError.httpStatus,
              responseReceived: lastError.responseReceived,
              responsePhase: lastError.responsePhase,
            });
      } finally {
        clearTimeout(timeout);
      }
      budget?.consumeResponseBytes(Buffer.byteLength(raw), path);
      let data = null;
      if (raw !== "") {
        try {
          data = JSON.parse(raw);
        } catch {
          if (
            !response.ok &&
            (!safeRead || !V2_RETRYABLE_STATUS.has(response.status))
          ) {
            throw v2HttpFailure(method, path, response);
          }
          lastError = transientV2SafeReadFailure(
            `GitHub ${method} ${path} returned non-JSON data`,
            {
              httpStatus: response.status,
              responseReceived: true,
              responsePhase: "decode",
            },
          );
          if (safeRead && attempt < attempts) {
            await sleepV2RetryDelay(250 * attempt, budget, path);
            continue;
          }
          throw safeRead
            ? lastError
            : new V2RuntimeFailure(lastError.message, {
                httpStatus: lastError.httpStatus,
                responseReceived: true,
                responsePhase: "decode",
              });
        }
      }
      if (response.ok) {
        return { data, headers: response.headers, status: response.status };
      }

      lastError = v2HttpFailure(method, path, response, data);
      if (
        safeRead &&
        attempt < attempts &&
        V2_RETRYABLE_STATUS.has(response.status)
      ) {
        await sleepV2RetryDelay(
          retryDelay(response.headers.get("retry-after"), attempt),
          budget,
          path,
        );
        continue;
      }
      if (safeRead && V2_RETRYABLE_STATUS.has(response.status)) {
        throw transientV2SafeReadFailure(lastError.message, {
          httpStatus: response.status,
          responseReceived: true,
          responsePhase: "http",
        });
      }
      throw lastError;
    }
    throw lastError || new V2RuntimeFailure(`GitHub ${method} ${path} failed`);
  }

  async paginate(path, {
    budget,
    label,
    identity = (item) => canonicalPositiveId(item?.id),
    validate = null,
    expectedCount = null,
    observe = null,
    poison = null,
  }) {
    const items = [];
    const seen = new Set();
    for (let page = 1; ; page += 1) {
      const separator = path.includes("?") ? "&" : "?";
      const { data, headers } = await this.request(
        "GET",
        `${path}${separator}per_page=100&page=${page}`,
        undefined,
        { budget, safeRead: true },
      );
      budget.consumePage(label);
      if (!Array.isArray(data)) {
        throw new V2RuntimeFailure(`${label} endpoint did not return an array`);
      }
      if (data.length > 100) {
        throw new V2RuntimeFailure(`${label} endpoint exceeded per_page=100`);
      }
      for (const [index, item] of data.entries()) {
        validate?.(item, `${label} item ${items.length + index + 1}`);
        const id = identity(item);
        if (!id) {
          throw new V2RuntimeFailure(`${label} contains an item without a canonical identity`);
        }
        observe?.(item, id);
        if (seen.has(id)) {
          const message =
            `${label} contains duplicate identity ${id} across paginated evidence`;
          if (typeof poison === "function") throw poison(message);
          throw new V2RuntimeFailure(message, { recoveryCode: "wait_then_reconcile" });
        }
        seen.add(id);
      }
      budget.consumeObjects(data.length, label);
      items.push(...data);
      const { hasNext } = inspectV2PaginationLink(headers.get("link"), label);
      if (hasNext && data.length === 0) {
        throw new V2RuntimeFailure(`${label} returned an empty page with a next Link`);
      }
      const countProvesTerminal =
        isNonNegativeSafeInteger(expectedCount) && items.length === expectedCount;
      const needsAnotherPage = hasNext || (data.length === 100 && !countProvesTerminal);
      if (!needsAnotherPage) return items;
    }
  }
}
