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
| `APIFY_TOKEN` | yes | Apify API token used to read datasets. |
| `APIFY_WEBHOOK_SECRET` | no | When set, requests must send it in the `x-apify-webhook-secret` header or `?secret=` query param. Unauthenticated if empty. |
| `APIFY_ACTOR_ID` | no | Defaults to `W8d8UfknsLkjHFuSN`. Webhooks for other actors are ignored. |

### Responses

- `200` - ingested, or intentionally ignored (other event type or actor).
- `400` - invalid JSON or missing run ID / dataset ID.
- `401` - invalid webhook secret.
- `502` - Apify API or downstream processing failed; Apify retries the
  delivery.

Runs are not deduplicated: every delivery of the same run downloads and
processes the dataset again.

### Apify webhook setup

In the Actor (or its saved task) > Integrations > Webhook:

- Event types: `ACTOR.RUN.SUCCEEDED`
- URL: `https://<deployment>/api/apify`
- Payload template: keep the default (includes `resource`).
- Optional, once `APIFY_WEBHOOK_SECRET` is set, headers template:
  `{ "x-apify-webhook-secret": "<secret>" }`
