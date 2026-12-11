# Further plans: LinkedIn -> Attio GTM signals

## Current state

- `POST /api/apify` (`api/apify.js`) receives `ACTOR.RUN.SUCCEEDED` webhooks
  from the Data Minds LinkedIn Post Scraper (`W8d8UfknsLkjHFuSN`), downloads
  the full default dataset and passes the records to `processDataset()`.
- `processDataset()` logs the records (first 50 per run) and creates an Attio
  GTM Signal per LinkedIn comment: the author is matched by LinkedIn profile
  (or created), and the signal links the person and their company if present.
- No run deduplication: a repeated delivery re-processes the dataset, so the
  Attio step must be idempotent (GTM Signals are looked up by name before
  creating, as `api/webflow.js` does).

## Problem: incomplete comments

The Data Minds actor scrapes LinkedIn as a logged-out visitor and has no
login/cookie input. LinkedIn shows visitors only part of a comment thread, so
records are capped at ~10 comments per post.

Example (run `0iJb0Hul4LdyzDnvD`, Gennadii Armashula post): LinkedIn reports
4 comments, the record contains 2.

Relevant record fields:

| Field | Meaning |
| --- | --- |
| `engagement.comments` | True comment count reported by LinkedIn |
| `comments[]` | Comments actually scraped (a sample, not the full thread) |
| `commentsAvailable` | Length of `comments[]` |
| `commentsTruncated` | `true` when commenters are missing |

## Data Minds input tuning

- `deepScrape: true` - required for any comments.
- `numComments: 10` - visitor maximum; higher values have no effect.
- `rawData: false` - drops the ~40 KB `raw.html` per record. It adds no
  comments and bloats the dataset and logs.

## Option: dedicated comments actor

No Apify Store actor for LinkedIn post comments accepts our login. The popular
ones use the vendor's own access ("No Cookies") and claim full threads.
Cookie-based actors exist for other LinkedIn data (e.g.
`curious_coder/linkedin-sales-navigator-search-scraper`), not post comments.

### Preferred: `harvestapi/linkedin-post-comments`

"LinkedIn Post Comments Scraper (No Cookies)", actor ID `ZI6ykbLlGS3APaPE8`,
~3,600 users / 30 days.

- Input: `posts` (list of post URLs - take `url` from Data Minds records),
  `maxItems` (`0` = all, up to 100 pages x 10 comments), `postedLimit`,
  `scrapeReplies`, `profileScraperMode`.
- Returns all root comments plus up to 5 nested replies per comment.
- Per comment: URL, text, reaction/reply counts, created date, commenter name,
  LinkedIn profile URL and position.
- Price: $0.002 per comment ($2 / 1k). Full profile enrichment is extra.
- Counts root comments only, so totals differ from LinkedIn's counter
  (which includes replies).

### Alternatives

| Actor | Price per result | Users (30 days) |
| --- | --- | --- |
| `apimaestro/linkedin-post-comments-replies-engagements-scraper-no-cookies` | $0.005 | ~470 |
| `scraping_solutions/linkedin-posts-engagers-likers-and-commenters-no-cookies` (commenters and likers) | ~$0.0015 | ~435 |
| `bestscrapers/linkedin-post-comments-scraper` | $0.008 per call | ~430 |

### Caveats

- "No cookies" means our accounts are not at risk; it is not LinkedIn
  approval.
- Completeness is the vendor's claim. Verify first with the Armashula post
  (expect all 4 comments, minus replies).
- Using our own `li_at` cookie in a logged-in actor would break LinkedIn's
  terms and risks account restrictions; if ever used, only with a throwaway
  account.

## Proposed pipeline

```mermaid
flowchart LR
  dataMinds["Data Minds post scraper"] -->|"webhook"| endpoint["/api/apify"]
  endpoint --> select["Select posts: commentsTruncated or relevant mentions"]
  select -->|"start run with post URLs"| harvest["harvestapi post comments"]
  harvest -->|"webhook"| endpoint
  endpoint --> attio["Attio GTM signals (idempotent)"]
```

1. Data Minds finds posts (current integration).
2. For relevant posts (e.g. `commentsTruncated: true`, mentions of IRM UK),
   start a `harvestapi/linkedin-post-comments` run with their URLs via the
   Apify API.
3. Its `ACTOR.RUN.SUCCEEDED` webhook comes to the same endpoint; the handler
   accepts both actor IDs and routes records by actor.
4. Map posts/commenters to Attio People, Companies and GTM Signals, with
   lookups before creates so repeated deliveries do not duplicate records.

## Open items

- Decide which posts are worth a comments run (cost control).
- Test `harvestapi/linkedin-post-comments` on a known post.
- Attio mapping (started): comment signals are implemented. Still open:
  campaign, signals for post authors, and attaching companies to newly
  created people (no email domain to match on).
- Reduce or remove record logging once mapping is done (records contain
  personal data).
