# Incidents

## Late-night leads missing from the morning summary

### How we found it
1. Checked the production notes in `README.md`, which state the API runs on AWS Lambda in `ap-south-1` (Mumbai) and a scheduler calls `POST /api/internal/digest` daily at 9:00 AM IST.
2. Inspected `server/lib/digest.js` (`digestWindow` and `runDigest`) and `server/migrations/001_init.sql`.
3. In `001_init.sql`, `leads.created_at` is stored in UTC ISO-8601 format (`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`).
4. In `digestWindow`, `start` was constructed without a timezone offset (`new Date(\`${ymd}T00:00:00\`)`), while `end` included `+05:30` (`new Date(\`${ymd}T23:59:59.999+05:30\`)`).
5. Reproduced the bug by running `digestWindow` in a child process with `TZ=UTC` (matching AWS Lambda's default OS timezone). It returned `start = 2026-12-21T00:00:00.000Z` (05:30 AM IST) instead of `2026-12-20T18:30:00.000Z` (00:00:00 IST).

### Root cause
`new Date(\`${ymd}T00:00:00\`)` parses the timestamp in the server's **local** timezone. The code assumed the Mumbai region (`ap-south-1`) runs with a local clock in IST, whereas AWS Lambda defaults to UTC. As a result, the digest query window started at `00:00 UTC` (`05:30 IST`) instead of `00:00 IST` (`18:30 UTC` the previous day), silently dropping every lead created between **00:00 IST and 05:30 IST**.

### Fix
1. Updated `digestWindow` in `server/lib/digest.js` to pass an explicit IST offset for `start`:
   ```js
   const start = new Date(`${ymd}T00:00:00+05:30`);
   const end = new Date(`${ymd}T23:59:59.999+05:30`);
   ```
   and updated the comment so it no longer assumes the host timezone is IST.
2. Added regression tests in `test/digest.test.js`:
   - `digestWindow returns exact IST day bounds even when server TZ is UTC` (runs in a subprocess with `TZ=UTC`; failed before the fix and passes after it).
   - `runDigest includes late-night IST leads (00:00-05:30 IST) and excludes out-of-window leads`.
