# Validation kit — weekly / monthly calculation fixes (30 Nov 2026)

Read-only tools to check the nine calculation fixes before they go to production. None of them writes
to any database: the real-data scripts refuse every request that is not a read.

All commands run from the repository root, after `npm ci`.

## 1. Self-test (synthetic data, no database)

Plants one known case per bug in an in-memory fake database and runs the real report code on it.

```bash
APP_ROOT=$PWD node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/selftest.mjs
```

Expected: `20 passed, 0 failed`. To see what the OLD code produced on the same data:

```bash
git worktree add ../before 95eec79 && ln -s $PWD/node_modules ../before/node_modules
```

```bash
APP_ROOT=$PWD/../before node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/selftest.mjs
```

## 1b. Weekly / Monthly Sales Report self-test (synthetic data, no mail leaves the machine)

Calls the real `/api/channel-sales-report` handler for all four marketplaces and checks the figures, the
workbook sheets and TOTAL row, the mail preview, that test mails go only to the two test addresses, that
the attachment equals the download, duplicate prevention, Settings recipients and the email pause switch.
Every mail is captured by the script instead of being sent.

```bash
APP_ROOT=$PWD node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/report-selftest.mjs
```

Expected: `39 passed, 0 failed`.

## 2. Real data, before vs after (Oct–Nov 2026)

Needs the dashboard's own Supabase URL and anon key. Prints one CSV row per platform per week
(Monday–Sunday) and per month.

```bash
NEXT_PUBLIC_SUPABASE_URL=… NEXT_PUBLIC_SUPABASE_ANON_KEY=… APP_ROOT=$PWD node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/report-figures.mjs > after.csv
```

```bash
NEXT_PUBLIC_SUPABASE_URL=… NEXT_PUBLIC_SUPABASE_ANON_KEY=… APP_ROOT=$PWD/../before node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/report-figures.mjs > before.csv
```

Put `before.csv` and `after.csv` next to the client's ERP MIS for the same weeks and months.

## 3. Flipkart gap (dashboard vs ERP MIS)

```bash
NEXT_PUBLIC_SUPABASE_URL=… NEXT_PUBLIC_SUPABASE_ANON_KEY=… APP_ROOT=$PWD START=2026-10-01 END=2026-10-31 node --no-warnings --import ./scripts/validation/register.mjs scripts/validation/flipkart-gap-diagnostics.mjs
```

It walks from the dashboard's figure (listing price × units, with GST, before returns) to figures
without returns and without GST, and to the raw invoice amount when the feed carries one, so you can see
which step lands on the ERP MIS number. `flipkart-gap-queries.sql` holds the same checks as SELECT-only
SQL for the Supabase SQL editor.

## Files

| File | What it is |
| --- | --- |
| `register.mjs`, `loader-hooks.mjs`, `shim-*.mjs` | Let plain Node run the app's TypeScript with its `@/` imports |
| `fake-db.mjs`, `selftest-fixtures.mjs`, `selftest.mjs` | The synthetic self-test |
| `report-selftest.mjs` | The Weekly / Monthly Sales Report route self-test (mail captured, never sent) |
| `report-figures.mjs` | Real data, read-only: weekly and monthly figures per platform |
| `flipkart-gap-diagnostics.mjs`, `flipkart-gap-queries.sql` | Real data, read-only: the Flipkart ₹27.5L vs ₹21.3L breakdown |
