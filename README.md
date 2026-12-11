# webflow-attio-webhook

Vercel serverless webhook handlers (`api/*.js`).

## Apify dataset ingestion (`api/apify.js`)

Receives `ACTOR.RUN.SUCCEEDED` webhooks from the Data Minds LinkedIn Post
Scraper, downloads the run's full default dataset (paginated, 1,000 records per
request) and hands the original records to `processDataset()` in the same file.

Route: `POST /api/apify`.

### LinkedIn comments to Attio GTM Signals

For every comment in each record's `comments[]`:

- Skipped when written by the post author, by a company, or without a
  LinkedIn `/in/<slug>` profile URL.
- The author is matched to an Attio Person by the `linkedin` attribute
  (exact profile slug). If not found, a Person is created with the name and
  `https://www.linkedin.com/in/<slug>`. Multiple matches are logged and
  skipped.
- A GTM Signal is created: name
  `commented on a LinkedIn post - <slug> - <commentId>`, source `linkedin`,
  level `person`, signal type "commented on a LinkedIn post", `details` set
  to the comment link (falls back to the post URL), linked to the person and
  to their company if the person has one.
- Signals are looked up by name first, so repeated deliveries do not create
  duplicates. If any comment fails, the webhook returns `502` and Apify
  retries.

### Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `APIFY_TOKEN` | yes | Apify API token used to read datasets. |
| `ATTIO_API_KEY` | yes | Attio API key (shared with the other handlers). Needs people and `gtm_signals` read/write. |
| `APIFY_WEBHOOK_SECRET` | no | When set, requests must send it in the `x-apify-webhook-secret` header or `?secret=` query param. Unauthenticated if empty. |
| `APIFY_ACTOR_ID` | no | Defaults to `W8d8UfknsLkjHFuSN`. Webhooks for other actors are ignored. |

### Responses

- `200` - ingested (response includes a `signals` summary), or intentionally
  ignored (other event type or actor).
- `400` - invalid JSON or missing run ID / dataset ID.
- `401` - invalid webhook secret.
- `502` - Apify API or downstream processing failed; Apify retries the
  delivery.

Runs are not deduplicated: every delivery of the same run downloads and
processes the dataset again; GTM Signal name lookups prevent duplicates.

### Apify webhook setup

In the Actor (or its saved task) > Integrations > Webhook:

- Event types: `ACTOR.RUN.SUCCEEDED`
- URL: `https://<deployment>/api/apify`
- Payload template: keep the default (includes `resource`).
- Optional, once `APIFY_WEBHOOK_SECRET` is set, headers template:
  `{ "x-apify-webhook-secret": "<secret>" }`
