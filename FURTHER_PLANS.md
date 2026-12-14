# Further plans: LinkedIn -> Attio GTM signals

## Current state

- `POST /api/apify` (`api/apify.js`) receives `ACTOR.RUN.SUCCEEDED` webhooks
  from Data Minds (`W8d8UfknsLkjHFuSN`) and harvestapi comments
  (`ZI6ykbLlGS3APaPE8`), downloads the dataset, and creates Attio GTM Signals
  per comment (match/create Person by LinkedIn slug; link company if present).
- After a Data Minds run, posts with truncated threads start the harvestapi
  comments **task** (`APIFY_COMMENTS_TASK_ID`) with those post URLs. The task
  webhook returns to the same endpoint.
- No run deduplication: GTM Signals are looked up by name
  (`commented on a LinkedIn post - <slug> - <commentId>`) before create.

## Problem: incomplete comments (Data Minds)

The Data Minds actor scrapes LinkedIn as a logged-out visitor. LinkedIn shows
visitors only part of a comment thread (~10 max).

Example (Armashula post `7526961323310727169`): LinkedIn reports 4 comments;
Data Minds returned 2; harvestapi returned all 4 (Hassan, Varinder, Mark
Townsend, Christian Reyes). Verified 2026-12-14.

Relevant Data Minds fields:

| Field | Meaning |
| --- | --- |
| `engagement.comments` | True comment count reported by LinkedIn |
| `comments[]` | Comments actually scraped |
| `commentsAvailable` | Length of `comments[]` |
| `commentsTruncated` | `true` when commenters are missing |

Selection for enrichment: `commentsTruncated === true` **or**
`engagement.comments > comments.length`.

## Data Minds input tuning

- `deepScrape: true` - required for any comments.
- `numComments: 10` - visitor maximum; higher values have no effect.
- `rawData: false` - drops the ~40 KB `raw.html` per record.

## harvestapi comments actor

`harvestapi/linkedin-post-comments`, actor ID `ZI6ykbLlGS3APaPE8`.

- Input: `posts` (vanity `/posts/...` or `/feed/update/urn:li:activity:...`).
- Flat output: `id`, `linkedinUrl`, `actor.name` / `actor.linkedinUrl` /
  `actor.type` (`profile`) / `actor.author`, `query.post`.
- Price: ~$0.002 per comment. Counts root comments only.

### Alternatives (not wired)

| Actor | Price per result |
| --- | --- |
| `apimaestro/linkedin-post-comments-replies-engagements-scraper-no-cookies` | $0.005 |
| `scraping_solutions/linkedin-posts-engagers-likers-and-commenters-no-cookies` | ~$0.0015 |
| `bestscrapers/linkedin-post-comments-scraper` | $0.008 per call |

## Pipeline (implemented)

```mermaid
flowchart LR
  dataMinds["Data Minds post scraper"] -->|"webhook"| endpoint["/api/apify"]
  endpoint --> signals1["Attio signals from comments[]"]
  endpoint --> select["Select truncated posts"]
  select -->|"start task with post URLs"| harvest["harvestapi comments task"]
  harvest -->|"webhook"| endpoint
  endpoint --> signals2["Attio signals from flat comments"]
```

## Open items

- Narrow enrichment further for cost (e.g. only posts mentioning IRM UK).
- Daily schedule tuning: Data Minds `scrapeUntil` (~7 days) + harvestapi
  task `postedLimit` (`24h` vs `week`) for late comments.
- Campaign on signals; signals for post authors; company on newly created
  people (no email domain).
- Reduce or remove record logging (PII in Vercel logs).
- "No cookies" is not LinkedIn approval; keep an eye on vendor completeness.
