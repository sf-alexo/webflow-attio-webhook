# webflow-attio-webhook

Vercel serverless webhook handlers (`api/*.js`).

## Apify dataset ingestion (`api/apify.js`)

Receives `ACTOR.RUN.SUCCEEDED` webhooks from:

- Data Minds LinkedIn Post Scraper (`W8d8UfknsLkjHFuSN`) — posts with nested
  `comments[]`
- harvestapi LinkedIn Post Comments (`ZI6ykbLlGS3APaPE8`) — flat comment
  records

Downloads the run's full default dataset and creates Attio GTM Signals.

Route: `POST /api/apify`.

### LinkedIn comments to Attio GTM Signals

For every comment (Data Minds nested `comments[]`, or harvestapi flat rows):

- Skipped when written by the post author, by a non-person actor, or without
  a LinkedIn `/in/<slug>` profile URL.
- The author is matched to an Attio Person by the `linkedin` attribute
  (exact profile slug). If not found, a Person is created with the name and
  `https://www.linkedin.com/in/<slug>`. If several People share that slug, one
  signal is created per Person (name includes the person record id).
- A GTM Signal is created: name
  `commented on a LinkedIn post - <slug> - <commentId>`, source `linkedin`,
  level `person`, signal type "commented on a LinkedIn post", `details` set
  to the comment link (falls back to the post URL), linked to the person and
  to their company if the person has one.
- Signals are looked up by name first, so repeated deliveries and the
  Data Minds → harvestapi overlap do not create duplicates. If any comment
  fails, the webhook returns `502` and Apify retries.

### Comments enrichment (Data Minds → harvestapi)

After processing a Data Minds run, posts with truncated comment threads
(`commentsTruncated` or `engagement.comments` greater than scraped
`comments.length`) trigger a run of the harvestapi comments **task**. That
task's own webhook comes back to this endpoint and creates signals for the
full comment list.

### Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `APIFY_TOKEN` | yes | Apify API token (read datasets + start the comments task). |
| `ATTIO_API_KEY` | yes | Attio API key (shared with the other handlers). Needs people and `gtm_signals` read/write. |
| `APIFY_COMMENTS_TASK_ID` | for enrichment | Saved Apify task ID for `harvestapi/linkedin-post-comments`. If unset, truncated posts are logged and enrichment is skipped. |
| `APIFY_WEBHOOK_SECRET` | no | When set, requests must send it in the `x-apify-webhook-secret` header or `?secret=` query param. Unauthenticated if empty. |
| `APIFY_ACTOR_ID` | no | Data Minds actor ID. Defaults to `W8d8UfknsLkjHFuSN`. |
| `APIFY_COMMENTS_ACTOR_ID` | no | harvestapi comments actor ID. Defaults to `ZI6ykbLlGS3APaPE8`. |

### Responses

- `200` - ingested (response includes a `signals` summary, including
  `enrichmentRunId` after Data Minds), or intentionally ignored (other event
  type or actor).
- `400` - invalid JSON or missing run ID / dataset ID.
- `401` - invalid webhook secret.
- `502` - Apify API, Attio, or enrichment start failed; Apify retries the
  delivery.

Runs are not deduplicated: every delivery of the same run downloads and
processes the dataset again; GTM Signal name lookups prevent duplicates.

### Apify webhook setup

**Data Minds** (actor or saved task) → Integrations → Webhook:

- Event types: `ACTOR.RUN.SUCCEEDED`
- URL: `https://<deployment>/api/apify`
- Payload template: keep the default (includes `resource`).

**harvestapi comments enrichment task:**

1. Create a saved task on `harvestapi/linkedin-post-comments` (e.g.
   `linkedin-comments-enrichment`) with defaults such as `maxItems: 0`,
   `postedLimit: week` or `24h`, `scrapeReplies` off, `profileScraperMode:
   short`.
2. Add the same webhook URL for `ACTOR.RUN.SUCCEEDED`.
3. Set `APIFY_COMMENTS_TASK_ID` to that task's ID in Vercel.

Optional, once `APIFY_WEBHOOK_SECRET` is set, headers template:
`{ "x-apify-webhook-secret": "<secret>" }`.
