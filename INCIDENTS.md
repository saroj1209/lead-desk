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


## "Leads today" counter dropping back to zero in production

### How we found it
1. Checked the production notes in `README.md`, which explain that the API runs on AWS Lambda with multiple concurrent copies and that idle copies are frozen and later shut down.
2. Inspected `server/app.js` and `web/src/Dashboard.jsx`.
3. `createApp` kept `leadsToday` and `counterDay` in local in-memory variables (`let leadsToday = 0;`), incremented them in `POST /api/leads`, and returned `leadsToday` directly from `GET /api/stats`.
4. Reproduced the bug with a test in `test/leads.test.js` that starts two separate `createApp` instances sharing the same database, creates a lead via instance 1, and reads `GET /api/stats` from instance 2. Before the fix, it returned `0` instead of `1`.

### Root cause
Storing the daily lead counter in process memory works on a developer's laptop where a single long-running Node process serves all requests. In production on AWS Lambda, requests hit different instances or freshly started instances after idle shutdowns, so `GET /api/stats` frequently returned `0` (or an incomplete count from only the leads handled by that single instance). It also failed to reset on day rollover until a new `POST /api/leads` arrived.

### Fix
1. Removed the in-memory `leadsToday` and `counterDay` state from `server/app.js`.
2. Updated `GET /api/stats` to query the `leads` table directly for rows created within the current IST day using explicit `+05:30` bounds (matching `digestWindow` in `server/lib/digest.js`):
   ```js
   const { start, end } = todayBoundsIST(clock());
   const { count } = db
     .prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?')
     .get(start.toISOString(), end.toISOString());
   res.json({ leadsToday: count });
   ```
3. Added a regression test in `test/leads.test.js`: `leadsToday persists across separate app instances sharing the same database` (failed with `0 !== 1` before the fix and passes after it).


## Leads list taking several seconds to load (N+1 queries)

### How we found it
1. Checked the production notes in `README.md`, which state the database is a hosted SQLite service where every query is a ~10 ms network round trip.
2. Inspected `GET /api/leads` in `server/app.js`.
3. Inside `leads.map(...)`, the handler executed up to two additional SQL queries per lead: one for the owner's name (`SELECT name FROM users WHERE id = ?`) and one for the note count (`SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?`).
4. Reproduced the issue in `test/leads.test.js` by inserting 50 leads with owners and notes and counting `db.prepare` calls during `GET /api/leads`. Before the fix, it ran **102 queries** for 50 leads.

### Root cause
A classic **N+1 query** problem. With a few hundred leads (e.g. 300), `GET /api/leads` runs up to ~600+ sequential SQL queries per request. At ~10 ms per network round trip to the hosted SQLite database, that adds up to several seconds of latency.

### Fix
1. Replaced the per-lead queries in `GET /api/leads` (`server/app.js`) with a single SQL query using:
   - `LEFT JOIN users ON users.id = leads.owner_id` to fetch `owner_name`.
   - `LEFT JOIN (SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id) note_counts ON note_counts.lead_id = leads.id` with `COALESCE(note_counts.count, 0)` to fetch `notes_count`.
2. Added a regression test in `test/leads.test.js`: `GET /api/leads executes a constant number of queries (no N+1)` (failed with `102` queries before the fix; passes with `<= 2` queries after it).


## Sales manager seeing Accounts team leads

### How we found it
1. Inspected `leadScope(user)` in `server/lib/access.js` and the lead routes in `server/app.js`.
2. In `access.js`, the comment specifies that managers should only see leads in their own team, but the code treated `manager` the same as `admin` (`where: '1 = 1'`).
3. Also checked `GET /api/leads/:id` in `server/app.js` and found it did not apply `leadScope(req.user)` at all, allowing direct access to other teams' leads by ID.
4. Added a regression test in `test/leads.test.js` (`manager can only see leads belonging to their own team`) and confirmed it failed before the fix.

### Root cause
`leadScope(user)` granted `where: '1 = 1'` to both `admin` and `manager` roles instead of restricting `manager` to `leads.team = ?`. Additionally, `GET /api/leads/:id` queried by `id` without applying `leadScope`.

### Fix
1. Updated `leadScope(user)` in `server/lib/access.js` to return `{ where: 'leads.team = ?', params: [user.team] }` for `manager`.
2. Applied `leadScope(req.user)` in `GET /api/leads/:id` (`server/app.js`) so out-of-scope leads return `404`.
3. Added regression test `manager can only see leads belonging to their own team` in `test/leads.test.js`.


## Notes showing up empty after migration 003

### How we found it
1. Inspected `server/migrations/002_notes.sql` and `server/migrations/003_notes_content.sql`.
2. In `003_notes_content.sql`, line 3 adds a nullable `content` column (`ALTER TABLE notes ADD COLUMN content TEXT;`) and line 4 runs `UPDATE notes SET content = body WHERE content IS NOT NULL;`.
3. `GET /api/leads/:id` in `server/app.js` reads `notes.content AS text`, so every pre-existing note came back as `null`.
4. Reproduced the bug in `test/leads.test.js` by applying `001` and `002`, inserting a note with `body = 'Legacy note text'`, and running `migrate(db)`. Before the fix, `row.content` was `null`.

### Root cause
`003_notes_content.sql` had an inverted `NULL` check: `WHERE content IS NOT NULL` instead of `WHERE content IS NULL`. Since the newly added `content` column starts as `NULL` for every existing row, the backfill `UPDATE` matched 0 rows. Because `README.md` notes that migrations `001`–`003` have already run in production and must not be edited, the fix must be a new migration.

### Fix
1. Added `server/migrations/004_backfill_notes_content.sql` (leaving `003_notes_content.sql` untouched):
   ```sql
   UPDATE notes SET content = body WHERE content IS NULL;
   ```
2. Added regression test `notes created before migration 003 retain their text after migrations run` in `test/leads.test.js` (failed with `null !== 'Legacy note text'` before the fix; passes after it).


## Duplicate leads and duplicate thank-you emails on double submit

### How we found it
1. Checked the production notes in `README.md`, which state mobile users on slow connections often tap Send more than once.
2. Inspected `POST /api/leads` in `server/app.js`.
3. Found two issues:
   - `submission_id` was accepted and stored, but had no uniqueness constraint or deduplication check.
   - `mailer.send(...)` was called **before** inserting into `leads`, so even with a unique constraint, two concurrent requests with the same `submission_id` would both send a thank-you email before the second insert failed.
4. Reproduced the bug in `test/leads.test.js` by sending two concurrent `POST /api/leads` requests with the same `submission_id`. Before the fix, both succeeded with `201`, creating 2 leads and 2 emails.

### Root cause
`POST /api/leads` was not idempotent on `submission_id` and performed the email side effect before persisting the lead.

### Fix
1. Added `server/migrations/005_unique_submission_id.sql` creating a partial unique index on `leads (submission_id) WHERE submission_id IS NOT NULL`.
2. Updated `POST /api/leads` in `server/app.js` to insert into `leads` **first**, catch unique-constraint errors on `submission_id` to return `200` with `{ id: existing.id, duplicate: true }` without sending email, and call `mailer.send(...)` only after the insert succeeds.
3. Added regression test `duplicate submission_id creates only one lead and sends only one thank-you email` in `test/leads.test.js`.