import { timingSafeEqual } from "node:crypto";

const APIFY_API_BASE = "https://api.apify.com";
const SUCCEEDED_EVENT = "ACTOR.RUN.SUCCEEDED";
const DEFAULT_ACTOR_ID = "W8d8UfknsLkjHFuSN";
const DEFAULT_STATE_STORE_NAME = "gtm-apify-ingestion";
const SECRET_HEADER = "x-apify-webhook-secret";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 4;
const MAX_BACKOFF_MS = 30_000;
const DATASET_PAGE_SIZE = 1000;
const MAX_ERROR_DETAILS_LENGTH = 500;

// Must exceed the function's max duration so a live invocation is never
// treated as abandoned.
const PROCESSING_STALE_AFTER_MS = 10 * 60 * 1000;

const RUN_STATUS = {
  PROCESSING: "processing",
  COMPLETED: "completed",
  FAILED: "failed",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function apifyError(message, { status = null, details = null, cause } = {}) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.status = status;
  error.details =
    typeof details === "string"
      ? details.slice(0, MAX_ERROR_DETAILS_LENGTH)
      : null;
  return error;
}

function retryDelayMs(attempt, retryAfterHeader) {
  const retryAfterSeconds = Number(retryAfterHeader);
  if (retryAfterHeader && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
    return Math.min(retryAfterSeconds * 1000, MAX_BACKOFF_MS);
  }
  return Math.min(500 * 2 ** attempt, MAX_BACKOFF_MS);
}

async function apifyRequest(
  token,
  path,
  { method = "GET", query, body, allowNotFound = false } = {}
) {
  const url = new URL(path, APIFY_API_BASE);
  for (const [key, value] of Object.entries(query ?? {})) {
    url.searchParams.set(key, String(value));
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let lastError;
  let retryAfter = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    if (attempt > 0) {
      await sleep(retryDelayMs(attempt - 1, retryAfter));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (cause) {
      lastError = apifyError(
        cause?.name === "AbortError"
          ? `Apify request timed out after ${REQUEST_TIMEOUT_MS}ms`
          : "Apify request network error",
        { cause }
      );
      retryAfter = null;
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (response.ok) {
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    }

    if (response.status === 404 && allowNotFound) {
      return null;
    }

    const details = await response.text().catch(() => null);
    lastError = apifyError(`Apify API ${method} ${url.pathname} failed`, {
      status: response.status,
      details,
    });
    retryAfter = response.headers.get("retry-after");

    if (response.status !== 429 && response.status < 500) {
      throw lastError;
    }
  }

  throw lastError;
}

async function downloadDatasetItems(token, datasetId) {
  const items = [];
  let offset = 0;

  for (;;) {
    const page = await apifyRequest(
      token,
      `/v2/datasets/${encodeURIComponent(datasetId)}/items`,
      {
        query: {
          format: "json",
          clean: "true",
          limit: DATASET_PAGE_SIZE,
          offset,
        },
      }
    );

    if (!Array.isArray(page)) {
      throw apifyError("Apify dataset page was not a JSON array", {
        details: `datasetId=${datasetId} offset=${offset}`,
      });
    }

    items.push(...page);
    if (page.length < DATASET_PAGE_SIZE) break;
    offset += DATASET_PAGE_SIZE;
  }

  return items;
}

// Run state lives in a named Apify key-value store, one record per run.
const stateStoreIds = new Map();

async function stateStoreId(token, storeName) {
  if (!stateStoreIds.has(storeName)) {
    const result = await apifyRequest(token, "/v2/key-value-stores", {
      method: "POST",
      query: { name: storeName },
    });
    const id = result?.data?.id;
    if (!id) throw apifyError("Apify key-value store id missing");
    stateStoreIds.set(storeName, id);
  }
  return stateStoreIds.get(storeName);
}

async function getRunState(token, storeName, runId) {
  const storeId = await stateStoreId(token, storeName);
  return apifyRequest(
    token,
    `/v2/key-value-stores/${storeId}/records/run-${runId}`,
    { allowNotFound: true }
  );
}

async function setRunState(token, storeName, runId, state) {
  const storeId = await stateStoreId(token, storeName);
  await apifyRequest(
    token,
    `/v2/key-value-stores/${storeId}/records/run-${runId}`,
    { method: "PUT", body: state }
  );
}

function isStaleProcessing(state, now = Date.now()) {
  if (state?.status !== RUN_STATUS.PROCESSING) return false;
  const startedAt = Date.parse(state.startedAt);
  return (
    !Number.isFinite(startedAt) || now - startedAt > PROCESSING_STALE_AFTER_MS
  );
}

/**
 * Entry point for downstream processing of a completed Data Minds LinkedIn
 * Post Scraper run. Receives the original dataset records unmodified.
 *
 * The run is marked as ingested only after this resolves; throwing here makes
 * the webhook respond with an error so Apify retries the delivery.
 */
async function processDataset({ runId, actorId, datasetId, items }) {
  console.log("Apify dataset ready for processing", {
    runId,
    actorId,
    datasetId,
    recordCount: items.length,
  });
}

function secretsMatch(expected, provided) {
  if (typeof provided !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

function providedSecret(req) {
  const header = req.headers?.[SECRET_HEADER];
  if (header) return Array.isArray(header) ? header[0] : header;

  const fromQuery = req.query?.secret;
  if (fromQuery) return Array.isArray(fromQuery) ? fromQuery[0] : fromQuery;

  return null;
}

function parseBody(body) {
  if (typeof body === "string") return JSON.parse(body);
  if (Buffer.isBuffer(body)) return JSON.parse(body.toString("utf8"));
  return body;
}

function errorSummary(error) {
  return {
    message: error?.message ?? String(error),
    status: error?.status ?? null,
    details: error?.details ?? null,
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const webhookSecret = process.env.APIFY_WEBHOOK_SECRET;
  if (webhookSecret) {
    if (!secretsMatch(webhookSecret, providedSecret(req))) {
      console.warn("Apify webhook rejected: invalid secret");
      return res.status(401).json({ error: "Unauthorized" });
    }
  } else {
    console.warn("APIFY_WEBHOOK_SECRET is not set; webhook is unauthenticated");
  }

  let payload;
  try {
    payload = parseBody(req.body);
  } catch {
    return res.status(400).json({ error: "Invalid JSON payload" });
  }

  const eventType = payload?.eventType;
  const resource = payload?.resource ?? {};
  const eventData = payload?.eventData ?? {};
  const runId = resource.id ?? eventData.actorRunId ?? null;
  const actorId = resource.actId ?? eventData.actorId ?? null;
  const datasetId = resource.defaultDatasetId ?? null;
  const expectedActorId = process.env.APIFY_ACTOR_ID || DEFAULT_ACTOR_ID;

  console.log("Apify webhook received", { eventType, runId, actorId, datasetId });

  if (eventType !== SUCCEEDED_EVENT) {
    return res
      .status(200)
      .json({ ignored: true, reason: "event type not handled" });
  }

  if (actorId !== expectedActorId) {
    console.warn("Apify webhook ignored: unexpected actor", { actorId, runId });
    return res.status(200).json({ ignored: true, reason: "unexpected actor" });
  }

  if (!runId || !datasetId) {
    return res.status(400).json({
      error: "Missing run ID or dataset ID",
      runId,
      datasetId,
    });
  }

  const token = process.env.APIFY_TOKEN;
  if (!token) {
    console.error("APIFY_TOKEN is missing");
    return res.status(500).json({ error: "Server configuration error" });
  }

  const storeName =
    process.env.APIFY_STATE_STORE_NAME || DEFAULT_STATE_STORE_NAME;

  let existing;
  try {
    existing = await getRunState(token, storeName, runId);
  } catch (error) {
    console.error("Apify run state lookup failed", {
      runId,
      ...errorSummary(error),
    });
    return res.status(502).json({ error: "Failed to read run state" });
  }

  if (existing?.status === RUN_STATUS.COMPLETED) {
    console.log("Apify run already ingested; skipping", {
      runId,
      datasetId,
      recordCount: existing.recordCount ?? null,
    });
    return res.status(200).json({ success: true, duplicate: true, runId });
  }

  if (
    existing?.status === RUN_STATUS.PROCESSING &&
    !isStaleProcessing(existing)
  ) {
    console.log("Apify run ingestion already in progress", { runId });
    return res.status(409).json({ error: "Run ingestion in progress", runId });
  }

  const startedAt = new Date().toISOString();
  const attempts = (existing?.attempts ?? 0) + 1;
  const baseState = { actorId, datasetId, startedAt, attempts };

  try {
    await setRunState(token, storeName, runId, {
      ...baseState,
      status: RUN_STATUS.PROCESSING,
    });
  } catch (error) {
    console.error("Apify run state update failed", {
      runId,
      ...errorSummary(error),
    });
    return res.status(502).json({ error: "Failed to record run state" });
  }

  let recordCount;
  try {
    const items = await downloadDatasetItems(token, datasetId);
    recordCount = items.length;

    console.log("Apify dataset downloaded", { runId, datasetId, recordCount });

    await processDataset({ runId, actorId, datasetId, items });
  } catch (error) {
    const summary = errorSummary(error);
    console.error("Apify dataset ingestion failed", {
      runId,
      datasetId,
      ...summary,
    });

    try {
      await setRunState(token, storeName, runId, {
        ...baseState,
        status: RUN_STATUS.FAILED,
        finishedAt: new Date().toISOString(),
        error: summary.message,
      });
    } catch (stateError) {
      console.error("Apify run state update failed", {
        runId,
        ...errorSummary(stateError),
      });
    }

    return res.status(502).json({ error: "Dataset ingestion failed", runId });
  }

  try {
    await setRunState(token, storeName, runId, {
      ...baseState,
      status: RUN_STATUS.COMPLETED,
      finishedAt: new Date().toISOString(),
      recordCount,
    });
  } catch (error) {
    console.error("Apify run state update failed after ingestion", {
      runId,
      ...errorSummary(error),
    });
    return res
      .status(502)
      .json({ error: "Failed to record run state", runId });
  }

  return res
    .status(200)
    .json({ success: true, runId, datasetId, recordCount });
}
