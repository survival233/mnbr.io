# Jobs service

Runs the scheduled jobs defined in [`apps/api/src/inngest/functions.ts`](../api/src/inngest/functions.ts). [Inngest](https://www.inngest.com) keeps the schedule and calls `/api/inngest` here; this service does the work. Without it, travelers are not paid automatically.

| Job | When |
|---|---|
| Pay the traveler | 48h after delivery, then every 12h while a dispute is unresolved |
| Catch up on missed payouts | Hourly |
| Reconcile the database with the chain | Every 5 minutes |
| Email deadline alerts | Hourly |
| Email newly reported problems | Every 10 minutes |
| Matching | Hourly, and when trips sync |

## Run it locally

With the settlement settings in `apps/api/.env`:

```bash
INNGEST_DEV=1 npm run jobs
npx inngest-cli@latest dev -u http://127.0.0.1:10000/api/inngest
```

`INNGEST_DEV` turns off request signatures. The service then listens only on this machine, and refuses to start that way on Render.

## Host it

It needs its own service, because it holds the key that releases escrow. Do not add the job route to the chat agents.

- Build: `npm install --include=dev && npm run db:generate`
- Start: `npm run jobs`
- Health check: `/health` (returns 503 until the jobs are loaded, so a deploy with bad settings does not go live)

Settings: `DATABASE_URL`, `SETTLEMENT_CHAIN`, `CHAIN_ENV`, `RPC_URL`, `HANDOVER_ESCROW_ADDRESS`, `ATTESTOR_PRIVATE_KEY`, `INNGEST_SIGNING_KEY`, `INNGEST_EVENT_KEY`, `RESEND_API_KEY`, `ALERT_EMAIL_FROM`, `ALERT_EMAIL_TO`.

Whatever sends events (the API) needs the same `INNGEST_EVENT_KEY`, and must not set `INNGEST_BASE_URL` to a local address.

Then register `https://<host>/api/inngest` as an app in the Inngest dashboard, and again after changing the list of jobs.
