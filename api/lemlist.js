/**
 * Lemlist webhook → Attio Phone Call Activities + Person Notes
 * POST /api/lemlist
 *
 * Events:
 * - aircallEnded: logs a phone_calls activity and a call-summary Note
 *   on the matched Person (even when missed / no transcript)
 * - callTranscriptDone: logs the activity (idempotent) and saves the
 *   original transcript as a markdown Note on the Person
 *
 * Env: ATTIO_API_KEY, LEMLIST_API_KEY
 *
 * Attio token needs note:read-write plus activity_record:read-write
 * and activity_configuration:read.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LEMLIST_API_BASE = "https://api.lemlist.com/api";
const ATTIO_API_BASE = "https://api.attio.com/v2";
const ATTIO_PHONE_CALLS_ACTIVITY = "phone_calls";

/** Create Attio phone_calls activity records. Flip to true to re-enable. */
const ATTIO_PHONE_CALL_ACTIVITY_ENABLED = false;

const LANGUAGE_LABELS = {
  en: "English",
  es: "Spanish",
  fr: "French",
  de: "German",
  it: "Italian",
  pt: "Portuguese",
  nl: "Dutch",
  pl: "Polish",
  uk: "Ukrainian",
  ru: "Russian",
  cs: "Czech",
};

function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (!email || !EMAIL_RE.test(email)) return null;
  return email;
}

function normalizePhone(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const digits = raw.replace(/\D/g, "");
  if (!digits) return null;

  return `+${digits}`;
}

function normalizeEventType(type) {
  if (typeof type !== "string") return "";
  return type.trim().toLowerCase().replace(/[\s_-]+/g, "");
}

function isSupportedEvent(type) {
  const normalized = normalizeEventType(type);
  return (
    normalized === "aircallended" || normalized === "calltranscriptdone"
  );
}

function isCallTranscriptDone(type) {
  return normalizeEventType(type) === "calltranscriptdone";
}

/**
 * Lemlist sends either a flat activity body (aircallEnded) or
 * { activity, transcription, type } (callTranscriptDone).
 */
function extractWebhookActivity(body) {
  if (body?.activity && typeof body.activity === "object") {
    return body.activity;
  }
  return body;
}

function lemlistHeaders(apiKey) {
  const token = Buffer.from(`:${apiKey}`, "utf8").toString("base64");
  return {
    Authorization: `Basic ${token}`,
    Accept: "application/json",
  };
}

function lemlistError(message, response, details) {
  const error = new Error(message);
  error.status = response.status;
  error.details = details;
  return error;
}

function unwrapLemlistData(body) {
  if (body && typeof body === "object" && "data" in body && body.data) {
    return body.data;
  }
  return body;
}

async function getCall(apiKey, activityId) {
  const response = await fetch(
    `${LEMLIST_API_BASE}/calls/${encodeURIComponent(activityId)}`,
    {
      method: "GET",
      headers: lemlistHeaders(apiKey),
    }
  );

  const text = await response.text();
  if (!response.ok) {
    throw lemlistError("Lemlist get call failed", response, text);
  }

  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw lemlistError(
      "Lemlist get call returned invalid JSON",
      response,
      text
    );
  }

  return unwrapLemlistData(parsed);
}

async function getContact(apiKey, contactId) {
  const response = await fetch(
    `${LEMLIST_API_BASE}/contacts/${encodeURIComponent(contactId)}`,
    {
      method: "GET",
      headers: lemlistHeaders(apiKey),
    }
  );

  const text = await response.text();
  if (!response.ok) {
    throw lemlistError("Lemlist get contact failed", response, text);
  }

  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw lemlistError(
      "Lemlist get contact returned invalid JSON",
      response,
      text
    );
  }

  return unwrapLemlistData(parsed);
}

function attioHeaders(apiKey) {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

function attioError(message, response, details) {
  const error = new Error(message);
  error.status = response.status;
  error.details = details;
  return error;
}

async function findPeopleByEmail(apiKey, email) {
  const response = await fetch(`${ATTIO_API_BASE}/objects/people/records/query`, {
    method: "POST",
    headers: attioHeaders(apiKey),
    body: JSON.stringify({
      filter: {
        email_addresses: email,
      },
      limit: 2,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw attioError("Attio people email query failed", response, errorText);
  }

  const result = await response.json();
  return Array.isArray(result.data) ? result.data : [];
}

async function findPeopleByPhone(apiKey, phone) {
  const response = await fetch(`${ATTIO_API_BASE}/objects/people/records/query`, {
    method: "POST",
    headers: attioHeaders(apiKey),
    body: JSON.stringify({
      filter: {
        phone_numbers: phone,
      },
      limit: 2,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw attioError("Attio people phone query failed", response, errorText);
  }

  const result = await response.json();
  return Array.isArray(result.data) ? result.data : [];
}

async function listNotesForRecord(apiKey, parentObject, parentRecordId) {
  const params = new URLSearchParams({
    parent_object: parentObject,
    parent_record_id: parentRecordId,
    limit: "50",
  });

  const response = await fetch(`${ATTIO_API_BASE}/notes?${params}`, {
    method: "GET",
    headers: attioHeaders(apiKey),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw attioError("Attio list notes failed", response, errorText);
  }

  const result = await response.json();
  return Array.isArray(result.data) ? result.data : [];
}

async function createPersonNote(apiKey, personRecordId, note, createdAt) {
  const payload = {
    parent_object: "people",
    parent_record_id: personRecordId,
    title: note.title,
    format: note.format || "markdown",
    content: note.content,
  };

  if (createdAt) {
    payload.created_at = createdAt;
  }

  const response = await fetch(`${ATTIO_API_BASE}/notes`, {
    method: "POST",
    headers: attioHeaders(apiKey),
    body: JSON.stringify({ data: payload }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw attioError("Attio note create failed", response, errorText);
  }

  return response.json();
}

/**
 * Find an existing phone_calls activity whose title contains the Lemlist id.
 */
async function findPhoneCallByActivityId(apiKey, activityId) {
  const response = await fetch(
    `${ATTIO_API_BASE}/activities/${ATTIO_PHONE_CALLS_ACTIVITY}/records/query`,
    {
      method: "POST",
      headers: attioHeaders(apiKey),
      body: JSON.stringify({
        filter: {
          title: {
            $contains: activityId,
          },
        },
        limit: 1,
      }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw attioError("Attio phone call query failed", response, errorText);
  }

  const result = await response.json();
  return Array.isArray(result.data) && result.data.length > 0
    ? result.data[0]
    : null;
}

async function createPhoneCallActivity(apiKey, values) {
  const response = await fetch(
    `${ATTIO_API_BASE}/activities/${ATTIO_PHONE_CALLS_ACTIVITY}/records`,
    {
      method: "POST",
      headers: attioHeaders(apiKey),
      body: JSON.stringify({
        data: { values },
      }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw attioError("Attio phone call create failed", response, errorText);
  }

  return response.json();
}

/**
 * Build a contact-like object from webhook fields and/or Lemlist contact.
 */
function buildContactForMatch(activity, lemlistContact) {
  const email =
    lemlistContact?.email ||
    activity?.email ||
    activity?.leadEmail ||
    null;
  const phone =
    lemlistContact?.fields?.phone ||
    lemlistContact?.phone ||
    activity?.phone ||
    activity?.leadPhone ||
    null;

  return {
    email,
    phone,
    fields: {
      phone,
      firstName:
        lemlistContact?.fields?.firstName || activity?.firstName || null,
      lastName:
        lemlistContact?.fields?.lastName || activity?.lastName || null,
    },
  };
}

async function matchPerson(apiKey, contact) {
  const email = normalizeEmail(contact?.email);
  const phone = normalizePhone(
    contact?.fields?.phone ?? contact?.phone ?? null
  );

  if (email) {
    const people = await findPeopleByEmail(apiKey, email);
    if (people.length === 1) {
      const person = people[0];
      const recordId = person?.id?.record_id;
      if (!recordId) {
        return {
          ok: false,
          reason: "person_missing_record_id",
          matchedBy: "email",
          matchCount: 1,
        };
      }
      return { ok: true, person, recordId, matchedBy: "email" };
    }
    if (people.length > 1) {
      return {
        ok: false,
        reason: "multiple_people_matched",
        matchedBy: "email",
        matchCount: people.length,
      };
    }
    return {
      ok: false,
      reason: "person_not_found",
      matchedBy: "email",
      matchCount: 0,
    };
  }

  if (phone) {
    const people = await findPeopleByPhone(apiKey, phone);
    if (people.length === 1) {
      const person = people[0];
      const recordId = person?.id?.record_id;
      if (!recordId) {
        return {
          ok: false,
          reason: "person_missing_record_id",
          matchedBy: "phone",
          matchCount: 1,
        };
      }
      return { ok: true, person, recordId, matchedBy: "phone" };
    }
    if (people.length > 1) {
      return {
        ok: false,
        reason: "multiple_people_matched",
        matchedBy: "phone",
        matchCount: people.length,
      };
    }
    return {
      ok: false,
      reason: "person_not_found",
      matchedBy: "phone",
      matchCount: 0,
    };
  }

  return {
    ok: false,
    reason: "no_email_or_phone",
    matchCount: 0,
  };
}

function formatTimestampMs(ms) {
  const total = Math.max(0, Math.floor(Number(ms) || 0));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;

  return (
    [
      String(hours).padStart(2, "0"),
      String(minutes).padStart(2, "0"),
      String(seconds).padStart(2, "0"),
    ].join(":") + `.${String(millis).padStart(3, "0")}`
  );
}

function formatDisplayDate(dateValue) {
  const date = dateValue ? new Date(dateValue) : new Date();
  if (Number.isNaN(date.getTime())) {
    return new Date().toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: "UTC",
    });
  }
  return date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}

function formatDirection(direction) {
  if (typeof direction !== "string" || !direction.trim()) return "Unknown";
  const d = direction.trim().toLowerCase();
  return d.charAt(0).toUpperCase() + d.slice(1);
}

/**
 * Attio phone_calls direction select values.
 */
function mapAttioDirection(direction) {
  const d =
    typeof direction === "string" ? direction.trim().toLowerCase() : "";
  if (d === "inbound") return "Inbound";
  if (d === "outbound") return "Outbound";
  if (d === "internal") return "Internal";
  return "Unknown";
}

/**
 * Map Lemlist callAnswer / duration → Attio call outcome.
 */
function mapAttioOutcome(activity, call) {
  const raw =
    activity?.callAnswer ||
    activity?.callStatus ||
    call?.callStatus ||
    call?.outcome ||
    "";
  const answer = String(raw).trim().toLowerCase().replace(/[\s_-]+/g, "");
  const duration = Number(call?.duration ?? activity?.duration);

  if (
    answer === "missed" ||
    answer === "noanswer" ||
    answer === "notanswered"
  ) {
    return "No answer";
  }
  if (
    answer === "voicemail" ||
    answer === "leftvoicemail" ||
    answer === "left-voicemail"
  ) {
    return "Left voicemail";
  }
  if (answer === "busy") return "Busy";
  if (answer === "declined" || answer === "rejected") return "Declined";
  if (answer === "wrongnumber") return "Wrong number";
  if (answer === "answered" || answer === "connected") return "Answered";

  if (Number.isFinite(duration) && duration > 0) return "Answered";
  if (Number.isFinite(duration) && duration === 0) return "No answer";
  return undefined;
}

function formatDuration(durationSeconds) {
  const n = Number(durationSeconds);
  if (!Number.isFinite(n) || n < 0) return "Unknown";
  if (n === 1) return "1 second";
  return `${Math.round(n)} seconds`;
}

function formatLanguage(code) {
  if (typeof code !== "string" || !code.trim()) return "Unknown";
  const key = code.trim().toLowerCase();
  return LANGUAGE_LABELS[key] || code.trim();
}

function formatProvider(provider) {
  if (typeof provider !== "string" || !provider.trim()) return "Unknown";
  const p = provider.trim();
  return p.charAt(0).toUpperCase() + p.slice(1);
}

function callLabelFromOutcome(outcome) {
  if (outcome === "No answer") return "Missed call";
  if (outcome === "Left voicemail") return "Voicemail";
  return "Call";
}

function buildNoteTitle({ activityId, startedAt, createdAt }) {
  const displayDate = formatDisplayDate(startedAt || createdAt);
  return `Call Transcript - ${displayDate} (${activityId})`;
}

function buildCallSummaryNoteTitle({ activityId, activity, call }) {
  const startedAt =
    call?.startedAt || activity?.startedAt || activity?.createdAt;
  const displayDate = formatDisplayDate(startedAt);
  const outcome = mapAttioOutcome(activity, call);
  return `${callLabelFromOutcome(outcome)} - ${displayDate} (${activityId})`;
}

function buildPhoneCallTitle({ activityId, activity, call }) {
  return buildCallSummaryNoteTitle({ activityId, activity, call });
}

function buildPhoneCallValues({ activityId, activity, call, personRecordId }) {
  const startedAt =
    call?.startedAt ||
    activity?.startedAt ||
    activity?.createdAt ||
    new Date().toISOString();
  const endedAt = call?.endedAt || activity?.endedAt || startedAt;
  const direction = mapAttioDirection(call?.direction || activity?.direction);
  const outcome = mapAttioOutcome(activity, call);
  const personRef = {
    target_object: "people",
    target_record_id: personRecordId,
  };

  const values = {
    title: buildPhoneCallTitle({ activityId, activity, call }),
    timestamp: startedAt,
    end_timestamp: endedAt,
    direction,
    linked_records: [personRef],
    participants: [personRef],
  };

  if (outcome) {
    values.outcome = outcome;
  }

  return values;
}

function buildNoteContent({ activity, call, transcription }) {
  const startedAt =
    call?.startedAt || activity?.startedAt || activity?.createdAt;
  const direction = call?.direction || activity?.direction;
  const duration = call?.duration ?? activity?.duration;
  const caller =
    activity?.sendUserName ||
    activity?.userName ||
    call?.userName ||
    "Unknown";
  const callerPhone =
    call?.from || activity?.aircallPhone || activity?.from || "Unknown";
  const contactPhone =
    call?.to || activity?.leadPhone || activity?.phone || activity?.to || "Unknown";
  const language = formatLanguage(transcription?.language);
  const provider = formatProvider(
    call?.phoneProvider || activity?.phoneProvider
  );

  const fullText =
    typeof transcription?.text === "string" ? transcription.text.trim() : "";

  const utterances = Array.isArray(transcription?.utterances)
    ? transcription.utterances
    : [];

  const timestampedLines = utterances.map((u) => {
    const start = formatTimestampMs(u?.start);
    const end = formatTimestampMs(u?.end);
    const speaker =
      u?.speaker !== undefined && u?.speaker !== null
        ? `Speaker ${u.speaker}`
        : "Speaker";
    const text = typeof u?.text === "string" ? u.text.trim() : "";
    return `[${start} - ${end}] ${speaker}:\n${text}`;
  });

  const lines = [
    "# Call Transcript",
    "",
    `**Date:** ${formatDisplayDate(startedAt)}`,
    `**Direction:** ${formatDirection(direction)}`,
    `**Duration:** ${formatDuration(duration)}`,
    `**Caller:** ${caller}`,
    `**Phone:** ${callerPhone}`,
    `**Contact Phone:** ${contactPhone}`,
    `**Language:** ${language}`,
    `**Provider:** ${provider}`,
    "",
    "## Full Transcript",
    "",
    fullText || "(No full transcript text provided)",
    "",
    "## Timestamped Transcript",
    "",
  ];

  if (timestampedLines.length === 0) {
    lines.push("(No timestamped utterances provided)");
  } else {
    lines.push(
      ...timestampedLines.flatMap((block, i) => (i === 0 ? [block] : ["", block]))
    );
  }

  return lines.join("\n");
}

function formatTranscriptNote({ activityId, activity, call, transcription }) {
  const startedAt =
    call?.startedAt || activity?.startedAt || activity?.createdAt;
  const title = buildNoteTitle({
    activityId,
    startedAt,
    createdAt: activity?.createdAt,
  });
  const content = buildNoteContent({ activity, call, transcription });

  return {
    title,
    content,
    format: "markdown",
    createdAt: typeof startedAt === "string" ? startedAt : undefined,
  };
}

function buildCallSummaryNoteContent({ activity, call }) {
  const startedAt =
    call?.startedAt || activity?.startedAt || activity?.createdAt;
  const direction = call?.direction || activity?.direction;
  const duration = call?.duration ?? activity?.duration;
  const outcome = mapAttioOutcome(activity, call) || "Unknown";
  const caller =
    activity?.sendUserName ||
    activity?.userName ||
    call?.userName ||
    "Unknown";
  const callerPhone =
    call?.from || activity?.aircallPhone || activity?.from || "Unknown";
  const contactPhone =
    call?.to ||
    activity?.leadPhone ||
    activity?.phone ||
    activity?.to ||
    "Unknown";
  const provider = formatProvider(
    call?.phoneProvider || activity?.phoneProvider
  );
  const contactName = [activity?.firstName, activity?.lastName]
    .filter((part) => typeof part === "string" && part.trim())
    .join(" ")
    .trim();

  const lines = [
    `# ${callLabelFromOutcome(mapAttioOutcome(activity, call))}`,
    "",
    `**Date:** ${formatDisplayDate(startedAt)}`,
    `**Direction:** ${formatDirection(direction)}`,
    `**Duration:** ${formatDuration(duration)}`,
    `**Outcome:** ${outcome}`,
    `**Caller:** ${caller}`,
    `**Phone:** ${callerPhone}`,
    `**Contact Phone:** ${contactPhone}`,
    `**Provider:** ${provider}`,
  ];

  if (contactName) {
    lines.push(`**Contact:** ${contactName}`);
  }
  if (typeof activity?.email === "string" && activity.email.trim()) {
    lines.push(`**Email:** ${activity.email.trim()}`);
  }

  lines.push("", "_No transcript available for this call._");

  return lines.join("\n");
}

function formatCallSummaryNote({ activityId, activity, call }) {
  const startedAt =
    call?.startedAt || activity?.startedAt || activity?.createdAt;
  return {
    title: buildCallSummaryNoteTitle({ activityId, activity, call }),
    content: buildCallSummaryNoteContent({ activity, call }),
    format: "markdown",
    createdAt: typeof startedAt === "string" ? startedAt : undefined,
  };
}

function hasTranscript(transcription) {
  if (!transcription || typeof transcription !== "object") return false;
  const text =
    typeof transcription.text === "string" && transcription.text.trim();
  const utterances =
    Array.isArray(transcription.utterances) &&
    transcription.utterances.length > 0;
  return Boolean(text || utterances);
}

/**
 * kind: "transcript" | "call"
 * Transcript and call-summary notes can both exist for the same activity id.
 */
function noteAlreadyExists(notes, activityId, kind) {
  if (!Array.isArray(notes) || !activityId) return false;
  return notes.some((note) => {
    const title = note?.title;
    if (typeof title !== "string" || !title.includes(activityId)) return false;
    const isTranscript = title.includes("Call Transcript");
    return kind === "transcript" ? isTranscript : !isTranscript;
  });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const attioApiKey = process.env.ATTIO_API_KEY;
  const lemlistApiKey = process.env.LEMLIST_API_KEY;

  if (!attioApiKey || !lemlistApiKey) {
    console.error("Lemlist webhook: missing required env", {
      hasAttioApiKey: Boolean(attioApiKey),
      hasLemlistApiKey: Boolean(lemlistApiKey),
    });
    return res.status(500).json({ error: "Server configuration error" });
  }

  const body = req.body;
  if (!body || typeof body !== "object") {
    return res.status(400).json({ error: "Invalid JSON body" });
  }

  if (!isSupportedEvent(body.type)) {
    console.log("Lemlist webhook: ignored event type", { type: body.type });
    return res.status(200).json({
      ignored: true,
      reason: "unsupported_event_type",
    });
  }

  const activity = extractWebhookActivity(body);
  const activityId =
    typeof activity?._id === "string" ? activity._id.trim() : null;
  const contactIdFromWebhook =
    typeof activity?.contactId === "string"
      ? activity.contactId.trim()
      : null;
  const transcription = body.transcription;
  const hasTranscriptContent = hasTranscript(transcription);
  const noteKind = hasTranscriptContent ? "transcript" : "call";

  if (!activityId) {
    console.error("Lemlist webhook: missing activity ID", {
      type: body.type,
    });
    return res.status(400).json({ error: "Missing activity ID" });
  }

  if (isCallTranscriptDone(body.type) && !hasTranscriptContent) {
    console.log("Lemlist webhook: transcript event without content", {
      activityId,
    });
  }

  try {
    let call = null;
    try {
      call = await getCall(lemlistApiKey, activityId);
    } catch (err) {
      // Webhook payload usually has enough metadata; do not fail the whole
      // request (especially for missed aircallEnded events).
      console.error("Lemlist getCall failed (continuing with webhook data)", {
        activityId,
        status: err.status,
        details: err.details,
        message: err.message,
      });
    }

    const contactId =
      contactIdFromWebhook ||
      (typeof call?.contactId === "string" ? call.contactId.trim() : null);

    let lemlistContact = null;
    if (contactId) {
      try {
        lemlistContact = await getContact(lemlistApiKey, contactId);
      } catch (err) {
        console.error("Lemlist getContact failed (continuing with webhook data)", {
          activityId,
          contactId,
          status: err.status,
          details: err.details,
          message: err.message,
        });
        if (
          err.status === 404 &&
          !activity?.email &&
          !activity?.phone &&
          !activity?.leadPhone
        ) {
          return res.status(200).json({
            received: true,
            attioSkipped: true,
            reason: "lemlist_contact_not_found",
            activityId,
            contactId,
          });
        }
      }
    }

    const contact = buildContactForMatch(activity, lemlistContact);

    let match;
    try {
      match = await matchPerson(attioApiKey, contact);
    } catch (err) {
      console.error("Attio person match failed", {
        activityId,
        contactId,
        status: err.status,
        details: err.details,
        message: err.message,
      });
      return res.status(502).json({
        error: "Attio API error",
        activityId,
        step: "match_person",
      });
    }

    if (!match.ok) {
      console.error("Lemlist webhook: Attio person match skipped", {
        activityId,
        contactId,
        reason: match.reason,
        matchedBy: match.matchedBy,
        matchCount: match.matchCount,
      });
      return res.status(200).json({
        received: true,
        attioSkipped: true,
        reason: match.reason,
        activityId,
        contactId,
        matchedBy: match.matchedBy,
        matchCount: match.matchCount,
      });
    }

    // --- Phone call activity (optional; disabled by default) ---
    let phoneCallRecordId = null;
    let phoneCallCreated = false;
    if (ATTIO_PHONE_CALL_ACTIVITY_ENABLED) {
      try {
        const existingCall = await findPhoneCallByActivityId(
          attioApiKey,
          activityId
        );
        if (existingCall) {
          phoneCallRecordId = existingCall?.id?.record_id ?? null;
          console.log("Lemlist webhook: phone call activity already exists", {
            activityId,
            personRecordId: match.recordId,
            phoneCallRecordId,
          });
        } else {
          const values = buildPhoneCallValues({
            activityId,
            activity: activity || {},
            call,
            personRecordId: match.recordId,
          });
          const createdCall = await createPhoneCallActivity(
            attioApiKey,
            values
          );
          phoneCallRecordId = createdCall?.data?.id?.record_id ?? null;
          phoneCallCreated = true;
          console.log("Lemlist webhook: phone call activity created", {
            activityId,
            personRecordId: match.recordId,
            phoneCallRecordId,
            outcome: values.outcome,
          });
        }
      } catch (err) {
        console.error("Attio phone call activity failed", {
          activityId,
          personRecordId: match.recordId,
          status: err.status,
          details: err.details,
          message: err.message,
        });
        return res.status(502).json({
          error: "Attio API error",
          activityId,
          step: "create_phone_call",
        });
      }
    } else {
      console.log("Lemlist webhook: phone call activity skipped (disabled)", {
        activityId,
        personRecordId: match.recordId,
      });
    }

    // --- Note: transcript when available, otherwise call summary ---
    let noteId = null;
    let noteCreated = false;
    let noteAlreadyExisted = false;

    let existingNotes;
    try {
      existingNotes = await listNotesForRecord(
        attioApiKey,
        "people",
        match.recordId
      );
    } catch (err) {
      console.error("Attio list notes failed", {
        activityId,
        personRecordId: match.recordId,
        status: err.status,
        details: err.details,
        message: err.message,
      });
      return res.status(502).json({
        error: "Attio API error",
        activityId,
        step: "list_notes",
        phoneCallRecordId,
        phoneCallCreated,
      });
    }

    if (noteAlreadyExists(existingNotes, activityId, noteKind)) {
      noteAlreadyExisted = true;
      console.log("Lemlist webhook: note already exists", {
        activityId,
        personRecordId: match.recordId,
        noteKind,
      });
    } else {
      const note = hasTranscriptContent
        ? formatTranscriptNote({
            activityId,
            activity: activity || {},
            call,
            transcription,
          })
        : formatCallSummaryNote({
            activityId,
            activity: activity || {},
            call,
          });

      try {
        const created = await createPersonNote(
          attioApiKey,
          match.recordId,
          note,
          note.createdAt
        );
        noteId = created?.data?.id?.note_id ?? null;
        noteCreated = true;
        console.log("Lemlist webhook: note created", {
          activityId,
          contactId,
          personRecordId: match.recordId,
          matchedBy: match.matchedBy,
          noteKind,
          noteId,
        });
      } catch (err) {
        console.error("Attio create note failed", {
          activityId,
          personRecordId: match.recordId,
          noteKind,
          status: err.status,
          details: err.details,
          message: err.message,
        });
        return res.status(502).json({
          error: "Attio API error",
          activityId,
          step: "create_note",
          phoneCallRecordId,
          phoneCallCreated,
        });
      }
    }

    return res.status(200).json({
      received: true,
      activityId,
      contactId,
      personRecordId: match.recordId,
      matchedBy: match.matchedBy,
      phoneCallRecordId,
      phoneCallCreated,
      noteId,
      noteCreated,
      noteAlreadyExisted,
      noteKind,
      transcriptProcessed: hasTranscriptContent,
    });
  } catch (err) {
    console.error("Lemlist webhook: unexpected error", {
      activityId,
      message: err?.message,
      stack: err?.stack,
    });
    return res.status(500).json({
      error: "Internal server error",
      activityId,
    });
  }
}
