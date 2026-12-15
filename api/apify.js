import { timingSafeEqual } from "node:crypto";

const APIFY_API_BASE = "https://api.apify.com";
const SUCCEEDED_EVENT = "ACTOR.RUN.SUCCEEDED";
const DEFAULT_DATA_MINDS_ACTOR_ID = "W8d8UfknsLkjHFuSN";
const DEFAULT_HARVEST_COMMENTS_ACTOR_ID = "ZI6ykbLlGS3APaPE8";
const SECRET_HEADER = "x-apify-webhook-secret";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 4;
const MAX_BACKOFF_MS = 30_000;
const DATASET_PAGE_SIZE = 1000;
const MAX_ERROR_DETAILS_LENGTH = 500;
const MAX_LOGGED_RECORDS = 50;

const ATTIO_API_BASE = "https://api.attio.com/v2";
const ATTIO_GTM_SIGNAL_OBJECT = "gtm_signals";
const ATTIO_PERSON_LINKEDIN_ATTRIBUTE = "linkedin";
const GTM_SIGNAL_SOURCE = "linkedin";
const GTM_SIGNAL_LEVEL = "person";
// "commented on a LinkedIn post" option of the signal_type select.
const GTM_SIGNAL_TYPE = "fa962b7a-7361-43c9-897b-00256e405f8b";
const GTM_SIGNAL_NAME_PREFIX = "commented on a LinkedIn post";
const PERSON_LOOKUP_LIMIT = 10;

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

async function apifyRequest(token, path, { method = "GET", query, body } = {}) {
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

function attioHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

async function attioRequest(apiKey, path, { method = "GET", body } = {}, label) {
  const response = await fetch(`${ATTIO_API_BASE}${path}`, {
    method,
    headers: attioHeaders(apiKey),
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    const error = new Error(`Attio ${label} failed`);
    error.status = response.status;
    error.details = errorText.slice(0, MAX_ERROR_DETAILS_LENGTH);
    throw error;
  }

  return response.json();
}

function linkedinSlugFromUrl(url) {
  if (!url || typeof url !== "string") return null;
  const match = url.match(/linkedin\.com\/in\/([^/?#\s]+)/i);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]).toLowerCase();
  } catch {
    return match[1].toLowerCase();
  }
}

function canonicalLinkedinUrl(slug) {
  return `https://www.linkedin.com/in/${slug}`;
}

function personLinkedinValues(person) {
  const values = person?.values?.[ATTIO_PERSON_LINKEDIN_ATTRIBUTE];
  if (!Array.isArray(values)) return [];
  return values.map((entry) => entry?.value).filter(Boolean);
}

function companyRecordIdFromPerson(person) {
  const companyValues = person?.values?.company;
  if (!Array.isArray(companyValues) || companyValues.length === 0) {
    return null;
  }

  return companyValues[0]?.target_record_id ?? null;
}

// `$contains` also matches longer slugs (".../in/john" vs ".../in/johnsmith"),
// so candidates are narrowed to an exact slug match.
async function findPeopleByLinkedinSlug(apiKey, slug) {
  const result = await attioRequest(
    apiKey,
    "/objects/people/records/query",
    {
      method: "POST",
      body: {
        filter: {
          [ATTIO_PERSON_LINKEDIN_ATTRIBUTE]: {
            $contains: `linkedin.com/in/${slug}`,
          },
        },
        limit: PERSON_LOOKUP_LIMIT,
      },
    },
    "people query"
  );

  return (result.data ?? []).filter((person) =>
    personLinkedinValues(person).some(
      (value) => linkedinSlugFromUrl(value) === slug
    )
  );
}

async function createLinkedinPerson(apiKey, { slug, name }) {
  const values = {
    [ATTIO_PERSON_LINKEDIN_ATTRIBUTE]: canonicalLinkedinUrl(slug),
  };

  if (name) {
    const parts = name.split(/\s+/);
    const firstName = parts[0];
    const lastName = parts.slice(1).join(" ") || firstName;

    values.name = [
      {
        first_name: firstName,
        last_name: lastName,
        full_name: name,
      },
    ];
  }

  const result = await attioRequest(
    apiKey,
    "/objects/people/records",
    { method: "POST", body: { data: { values } } },
    "people create"
  );

  return result.data ?? null;
}

async function findGtmSignalByName(apiKey, signalName) {
  const result = await attioRequest(
    apiKey,
    `/objects/${ATTIO_GTM_SIGNAL_OBJECT}/records/query`,
    {
      method: "POST",
      body: { filter: { name: signalName }, limit: 1 },
    },
    "GTM Signal query"
  );

  return result.data?.[0] ?? null;
}

async function createGtmSignal(apiKey, {
  signalName,
  details,
  personRecordId,
  companyRecordId,
}) {
  const values = {
    name: signalName,
    source: { option: GTM_SIGNAL_SOURCE },
    level: { option: GTM_SIGNAL_LEVEL },
    signal_type: { option: GTM_SIGNAL_TYPE },
    person: [
      {
        target_object: "people",
        target_record_id: personRecordId,
      },
    ],
  };

  if (details) {
    values.details = details;
  }

  if (companyRecordId) {
    values.company = [
      {
        target_object: "companies",
        target_record_id: companyRecordId,
      },
    ];
  }

  const result = await attioRequest(
    apiKey,
    `/objects/${ATTIO_GTM_SIGNAL_OBJECT}/records`,
    { method: "POST", body: { data: { values } } },
    "GTM Signal create"
  );

  return result.data ?? null;
}

function extractDataMindsComments(items) {
  const comments = [];
  const seen = new Set();

  for (const post of items) {
    if (!Array.isArray(post?.comments)) continue;

    for (const comment of post.comments) {
      const commentId = comment?.id ? String(comment.id) : null;
      const author = comment?.author ?? {};
      const slug =
        linkedinSlugFromUrl(author.url) ?? author.slug?.toLowerCase() ?? null;

      let skipReason = null;
      if (!commentId) skipReason = "missing_comment_id";
      else if (seen.has(commentId)) skipReason = "duplicate_comment";
      else if (comment.fromPostAuthor) skipReason = "post_author_comment";
      else if (author.type !== "person") skipReason = "author_not_person";
      else if (!slug) skipReason = "missing_linkedin_profile";

      if (commentId) seen.add(commentId);

      comments.push({
        commentId,
        commentUrl: comment.link ?? null,
        postUrl: post.url ?? null,
        authorName: author.name?.trim() || null,
        slug,
        skipReason,
      });
    }
  }

  return comments;
}

// harvestapi/linkedin-post-comments: one flat record per comment.
function extractHarvestComments(items) {
  const comments = [];
  const seen = new Set();

  for (const item of items) {
    const commentId = item?.id ? String(item.id) : null;
    const actor = item?.actor ?? {};
    const slug = linkedinSlugFromUrl(actor.linkedinUrl);

    let skipReason = null;
    if (!commentId) skipReason = "missing_comment_id";
    else if (seen.has(commentId)) skipReason = "duplicate_comment";
    else if (actor.author === true) skipReason = "post_author_comment";
    else if (actor.type && actor.type !== "profile") {
      skipReason = "author_not_person";
    } else if (!slug) skipReason = "missing_linkedin_profile";

    if (commentId) seen.add(commentId);

    comments.push({
      commentId,
      commentUrl: item?.linkedinUrl ?? null,
      postUrl: item?.query?.post ?? null,
      authorName: actor.name?.trim() || null,
      slug,
      skipReason,
    });
  }

  return comments;
}

function truncatedPostUrls(items) {
  const urls = [];
  const seen = new Set();

  for (const post of items) {
    const url = typeof post?.url === "string" ? post.url.trim() : "";
    if (!url || seen.has(url)) continue;

    const scraped = Array.isArray(post.comments) ? post.comments.length : 0;
    const reported =
      typeof post.engagement?.comments === "number"
        ? post.engagement.comments
        : null;
    const truncated =
      post.commentsTruncated === true ||
      (reported !== null && reported > scraped);

    if (!truncated) continue;

    seen.add(url);
    urls.push(url);
  }

  return urls;
}

async function startCommentsEnrichment(token, taskId, postUrls, { runId } = {}) {
  if (!taskId) {
    console.warn("APIFY_COMMENTS_TASK_ID is not set; skipping comments enrichment", {
      runId,
      postCount: postUrls.length,
    });
    return null;
  }

  if (postUrls.length === 0) {
    console.log("No truncated posts; skipping comments enrichment", { runId });
    return null;
  }

  const result = await apifyRequest(
    token,
    `/v2/actor-tasks/${encodeURIComponent(taskId)}/runs`,
    {
      method: "POST",
      body: { posts: postUrls },
    }
  );

  const enrichmentRunId = result?.data?.id ?? null;
  console.log("Started harvestapi comments enrichment", {
    runId,
    taskId,
    enrichmentRunId,
    postCount: postUrls.length,
  });

  return enrichmentRunId;
}

function commentSignalName(slug, commentId, personRecordId = null) {
  const base = `${GTM_SIGNAL_NAME_PREFIX} - ${slug} - ${commentId}`;
  // Append person id only when several Attio People share the same LinkedIn
  // slug, so each gets a distinct signal and retries stay idempotent.
  return personRecordId ? `${base} - ${personRecordId}` : base;
}

async function ensureCommentSignalForPerson(
  apiKey,
  comment,
  person,
  { personCreated = false, disambiguate = false } = {}
) {
  const { commentId, commentUrl, postUrl, slug } = comment;
  const personRecordId = person?.id?.record_id;
  if (!personRecordId) {
    throw new Error("Attio person record id missing");
  }

  const signalName = commentSignalName(
    slug,
    commentId,
    disambiguate ? personRecordId : null
  );

  const existing = await findGtmSignalByName(apiKey, signalName);
  if (existing) {
    return {
      action: "exists",
      signalName,
      recordId: existing.id?.record_id ?? null,
      personRecordId,
      companyRecordId: companyRecordIdFromPerson(person),
      personCreated: false,
    };
  }

  const companyRecordId = companyRecordIdFromPerson(person);
  const signal = await createGtmSignal(apiKey, {
    signalName,
    details: commentUrl ?? postUrl,
    personRecordId,
    companyRecordId,
  });

  return {
    action: "created",
    signalName,
    recordId: signal?.id?.record_id ?? null,
    personRecordId,
    companyRecordId,
    personCreated,
  };
}

// Returns one result per Attio Person matched (or created) for the commenter.
async function createCommentSignals(apiKey, comment) {
  const { slug, authorName } = comment;
  const people = await findPeopleByLinkedinSlug(apiKey, slug);

  if (people.length === 0) {
    const person = await createLinkedinPerson(apiKey, {
      slug,
      name: authorName,
    });
    return [
      await ensureCommentSignalForPerson(apiKey, comment, person, {
        personCreated: true,
      }),
    ];
  }

  if (people.length === 1) {
    return [await ensureCommentSignalForPerson(apiKey, comment, people[0])];
  }

  console.log("LinkedIn comment matched multiple Attio people; creating signals for each", {
    slug,
    commentId: comment.commentId,
    matchCount: people.length,
    personRecordIds: people.map((person) => person?.id?.record_id ?? null),
  });

  const results = [];
  for (const person of people) {
    results.push(
      await ensureCommentSignalForPerson(apiKey, comment, person, {
        disambiguate: true,
      })
    );
  }
  return results;
}

/**
 * Process a completed LinkedIn scraper run. Creates a GTM Signal in Attio for
 * every comment by a LinkedIn person. For Data Minds runs with truncated
 * comment threads, starts the harvestapi comments task with those post URLs.
 *
 * Throwing here makes the webhook respond with an error so Apify retries the
 * delivery. Signals are looked up by name before creation, so retries do not
 * duplicate them.
 */
async function processDataset({
  runId,
  actorId,
  datasetId,
  items,
  attioApiKey,
  apifyToken,
  commentsTaskId,
  dataMindsActorId,
  harvestCommentsActorId,
}) {
  console.log("Apify dataset ready for processing", {
    runId,
    actorId,
    datasetId,
    recordCount: items.length,
  });

  const logged = items.slice(0, MAX_LOGGED_RECORDS);
  logged.forEach((item, index) => {
    console.log(
      `Apify record ${index + 1}/${items.length} (run ${runId}):`,
      JSON.stringify(item)
    );
  });

  if (items.length > logged.length) {
    console.log(
      `Apify records ${logged.length + 1}-${items.length} not logged (limit ${MAX_LOGGED_RECORDS})`,
      { runId, datasetId }
    );
  }

  const isHarvest = actorId === harvestCommentsActorId;
  const comments = isHarvest
    ? extractHarvestComments(items)
    : extractDataMindsComments(items);

  const summary = {
    source: isHarvest ? "harvestapi" : "data_minds",
    commentsSeen: comments.length,
    signalsCreated: 0,
    signalsExisting: 0,
    peopleCreated: 0,
    skipped: 0,
    failed: 0,
    enrichmentRunId: null,
    enrichmentPosts: 0,
  };

  for (const comment of comments) {
    const context = {
      runId,
      commentId: comment.commentId,
      slug: comment.slug,
      postUrl: comment.postUrl,
    };

    if (comment.skipReason) {
      summary.skipped += 1;
      console.log("LinkedIn comment skipped", {
        ...context,
        reason: comment.skipReason,
      });
      continue;
    }

    try {
      const results = await createCommentSignals(attioApiKey, comment);

      for (const result of results) {
        if (result.action === "created") {
          summary.signalsCreated += 1;
          if (result.personCreated) summary.peopleCreated += 1;
          console.log("Attio GTM Signal created for LinkedIn comment", {
            ...context,
            name: result.signalName,
            recordId: result.recordId,
            personRecordId: result.personRecordId,
            companyRecordId: result.companyRecordId,
            personCreated: result.personCreated,
          });
        } else if (result.action === "exists") {
          summary.signalsExisting += 1;
          console.log("Attio GTM Signal already exists; skipping create", {
            ...context,
            name: result.signalName,
            recordId: result.recordId,
            personRecordId: result.personRecordId ?? null,
          });
        } else {
          summary.skipped += 1;
          console.warn("LinkedIn comment skipped", {
            ...context,
            reason: result.reason,
            matchCount: result.matchCount,
          });
        }
      }
    } catch (error) {
      summary.failed += 1;
      console.error("LinkedIn comment GTM Signal failed", {
        ...context,
        ...errorSummary(error),
      });
    }
  }

  console.log("LinkedIn comment GTM Signals summary", {
    runId,
    datasetId,
    ...summary,
  });

  if (summary.failed > 0) {
    const error = new Error(
      `${summary.failed} LinkedIn comment GTM Signal(s) failed`
    );
    error.summary = summary;
    throw error;
  }

  if (actorId === dataMindsActorId) {
    const postUrls = truncatedPostUrls(items);
    summary.enrichmentPosts = postUrls.length;
    try {
      summary.enrichmentRunId = await startCommentsEnrichment(
        apifyToken,
        commentsTaskId,
        postUrls,
        { runId }
      );
    } catch (error) {
      console.error("Failed to start comments enrichment", {
        runId,
        postCount: postUrls.length,
        ...errorSummary(error),
      });
      const startError = new Error("Failed to start comments enrichment");
      startError.summary = summary;
      startError.status = error.status;
      startError.details = error.details;
      throw startError;
    }
  }

  return summary;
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
  const dataMindsActorId =
    process.env.APIFY_ACTOR_ID || DEFAULT_DATA_MINDS_ACTOR_ID;
  const harvestCommentsActorId =
    process.env.APIFY_COMMENTS_ACTOR_ID || DEFAULT_HARVEST_COMMENTS_ACTOR_ID;
  const knownActorIds = new Set([dataMindsActorId, harvestCommentsActorId]);

  console.log("Apify webhook received", {
    eventType,
    runId,
    actorId,
    datasetId,
  });

  if (eventType !== SUCCEEDED_EVENT) {
    return res
      .status(200)
      .json({ ignored: true, reason: "event type not handled" });
  }

  if (!knownActorIds.has(actorId)) {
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

  const attioApiKey = process.env.ATTIO_API_KEY;
  if (!attioApiKey) {
    console.error("ATTIO_API_KEY is missing");
    return res.status(500).json({ error: "Server configuration error" });
  }

  let recordCount;
  let signals;
  try {
    const items = await downloadDatasetItems(token, datasetId);
    recordCount = items.length;

    console.log("Apify dataset downloaded", { runId, datasetId, recordCount });

    signals = await processDataset({
      runId,
      actorId,
      datasetId,
      items,
      attioApiKey,
      apifyToken: token,
      commentsTaskId: process.env.APIFY_COMMENTS_TASK_ID || null,
      dataMindsActorId,
      harvestCommentsActorId,
    });
  } catch (error) {
    console.error("Apify dataset ingestion failed", {
      runId,
      datasetId,
      ...errorSummary(error),
    });
    return res.status(502).json({
      error: "Dataset ingestion failed",
      runId,
      signals: error.summary ?? null,
    });
  }

  return res
    .status(200)
    .json({ success: true, runId, datasetId, recordCount, signals });
}
