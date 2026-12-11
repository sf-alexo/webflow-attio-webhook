# webflow-attio-webhook

Vercel serverless webhook handlers (`api/*.js`).

## Apify dataset ingestion (`api/apify.js`)

Receives `ACTOR.RUN.SUCCEEDED` webhooks from the Data Minds LinkedIn Post
Scraper, downloads the run's full default dataset (paginated, 1,000 records per
request) and hands the original records to `processDataset()` in the same file.

Route: `POST /api/apify`.

### Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `APIFY_TOKEN` | yes | Apify API token. Used to read datasets and the run-state key-value store. |
| `APIFY_WEBHOOK_SECRET` | no | When set, requests must send it in the `x-apify-webhook-secret` header or `?secret=` query param. Unauthenticated if empty. |
| `APIFY_ACTOR_ID` | no | Defaults to `W8d8UfknsLkjHFuSN`. Webhooks for other actors are ignored. |
| `APIFY_STATE_STORE_NAME` | no | Named Apify key-value store used for run deduplication. Defaults to `gtm-apify-ingestion`. |

### Responses

- `200` - ingested, duplicate (run already ingested), or intentionally ignored
  (other event type or actor).
- `400` - invalid JSON or missing run ID / dataset ID.
- `401` - invalid webhook secret.
- `409` - the same run is currently being ingested; Apify retries later.
- `502` - Apify API or downstream processing failed; the run is marked
  `failed` and Apify's retry re-ingests it.

Run state is stored per run (`run-<runId>`) in the Apify key-value store as
`processing`, `completed` or `failed`. A run is marked `completed` only after
the full download and processing succeed. A `processing` entry older than
10 minutes is treated as abandoned and retried.

### Apify webhook setup

In the Actor (or its saved task) > Integrations > Webhook:

- Event types: `ACTOR.RUN.SUCCEEDED`
- URL: `https://<deployment>/api/apify`
- Payload template: keep the default (includes `resource`).
- Optional, once `APIFY_WEBHOOK_SECRET` is set, headers template:
  `{ "x-apify-webhook-secret": "<secret>" }`
