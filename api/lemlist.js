/**
 * Lemlist webhook → Attio Person Notes
 * POST /api/lemlist
 *
 * Subscribes to callTranscriptDone: saves the original call transcript
 * (with timestamps and metadata) as a markdown Note on the matched Person.
 *
 * Env: ATTIO_API_KEY, LEMLIST_API_KEY
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LEMLIST_API_BASE = "https://api.lemlist.com/api";
const ATTIO_API_BASE = "https://api.attio.com/v2";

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

  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw lemlistError("Lemlist get call returned invalid JSON", response, text);
  }

  return unwrapLemlistData(body);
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

  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw lemlistError(
      "Lemlist get contact returned invalid JSON",
      response,
      text
    );
  }

  return unwrapLemlistData(body);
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

function buildNoteTitle({ activityId, startedAt, createdAt }) {
  const displayDate = formatDisplayDate(startedAt || createdAt);
  return `Call Transcript - ${displayDate} (${activityId})`;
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
    call?.to || activity?.leadPhone || activity?.to || "Unknown";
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

function isCallTranscriptDone(type) {
  if (typeof type !== "string") return false;
  const normalized = type.trim().toLowerCase().replace(/[\s_-]+/g, "");
  return normalized === "calltranscriptdone";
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

function noteAlreadyExists(notes, activityId) {
  if (!Array.isArray(notes) || !activityId) return false;
  return notes.some((note) => {
    const title = note?.title;
    return typeof title === "string" && title.includes(activityId);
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

  if (!isCallTranscriptDone(body.type)) {
    console.log("Lemlist webhook: ignored event type", { type: body.type });
    return res.status(200).json({
      ignored: true,
      reason: "unsupported_event_type",
    });
  }

  const activity = body.activity;
  const activityId =
    typeof activity?._id === "string" ? activity._id.trim() : null;
  const contactIdFromWebhook =
    typeof activity?.contactId === "string"
      ? activity.contactId.trim()
      : null;
  const transcription = body.transcription;

  if (!activityId) {
    console.error("Lemlist webhook: missing activity ID", {
      type: body.type,
    });
    return res.status(400).json({ error: "Missing activity ID" });
  }

  if (!hasTranscript(transcription)) {
    console.error("Lemlist webhook: missing transcript", { activityId });
    return res.status(400).json({
      error: "Missing transcript",
      activityId,
    });
  }

  try {
    let call = null;
    try {
      call = await getCall(lemlistApiKey, activityId);
    } catch (err) {
      console.error("Lemlist getCall failed", {
        activityId,
        status: err.status,
        details: err.details,
        message: err.message,
      });
      return res.status(502).json({
        error: "Lemlist API error",
        activityId,
        step: "get_call",
      });
    }

    const contactId =
      contactIdFromWebhook ||
      (typeof call?.contactId === "string" ? call.contactId.trim() : null);

    if (!contactId) {
      console.error("Lemlist webhook: missing contact ID", { activityId });
      return res.status(400).json({
        error: "Missing contact ID",
        activityId,
      });
    }

    let contact = null;
    try {
      contact = await getContact(lemlistApiKey, contactId);
    } catch (err) {
      console.error("Lemlist getContact failed", {
        activityId,
        contactId,
        status: err.status,
        details: err.details,
        message: err.message,
      });
      if (err.status === 404) {
        return res.status(200).json({
          received: true,
          attioSkipped: true,
          reason: "lemlist_contact_not_found",
          activityId,
          contactId,
        });
      }
      return res.status(502).json({
        error: "Lemlist API error",
        activityId,
        step: "get_contact",
      });
    }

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
      });
    }

    if (noteAlreadyExists(existingNotes, activityId)) {
      console.log("Lemlist webhook: note already exists", {
        activityId,
        personRecordId: match.recordId,
      });
      return res.status(200).json({
        received: true,
        alreadyExists: true,
        activityId,
        personRecordId: match.recordId,
      });
    }

    const note = formatTranscriptNote({
      activityId,
      activity: activity || {},
      call,
      transcription,
    });

    let created;
    try {
      created = await createPersonNote(
        attioApiKey,
        match.recordId,
        note,
        note.createdAt
      );
    } catch (err) {
      console.error("Attio create note failed", {
        activityId,
        personRecordId: match.recordId,
        status: err.status,
        details: err.details,
        message: err.message,
      });
      return res.status(502).json({
        error: "Attio API error",
        activityId,
        step: "create_note",
      });
    }

    const noteId = created?.data?.id?.note_id ?? null;
    console.log("Lemlist webhook: note created", {
      activityId,
      contactId,
      personRecordId: match.recordId,
      matchedBy: match.matchedBy,
      noteId,
    });

    return res.status(200).json({
      received: true,
      activityId,
      contactId,
      personRecordId: match.recordId,
      matchedBy: match.matchedBy,
      noteId,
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
