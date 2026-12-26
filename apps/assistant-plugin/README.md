# MNBR assistant plug-in

People connect MNBR to the AI assistant they already use. Their assistant can then list trips
and requests, find a match, and agree terms with the other person. Any city to any city.

**Status: local test version.** No money moves, wallets aren't connected yet, and people are
checked only by email. It doesn't share trips or requests with the text-message agents.

| Tool | What it does |
|---|---|
| `my_mnbr` | Offers to answer, agreed deals, open trips and requests |
| `add_trip` / `add_request` | List a trip, or an item to be brought |
| `find_matches` | Travelers for a request, or requests for a trip |
| `make_offer` | Propose a fee and date; a new offer replaces the last |
| `answer_offer` | Accept (with the total the person saw) or decline |
| `cancel` | Remove a trip or request, take back an offer, call off a deal |

## Rules worth knowing
- Fees come from `computeFees` in `@manebra/shared`. A deal is at most $500 in total, the
  test lockbox's limit.
- An offer's terms never change. A counter-offer is a new offer.
- Before payment exists, either person can call off an agreed deal, which reopens the request.
- Assistants are told to get a clear yes first, but MNBR can't prove the person gave it. Real
  approval comes with the wallet step.
- Customs rules are not checked.

## Run it
Needs Postgres with the migrations applied (`npm run migrate:deploy -w @manebra/db`).

    DATABASE_URL=postgresql://… npm run assistant-plugin

It listens only on this computer, at `http://localhost:8790/mcp`, and prints sign-in codes in
the terminal.

| Setting | Meaning |
|---|---|
| `PLUGIN_PUBLIC_URL` | Its https address once online |
| `RESEND_API_KEY`, `PLUGIN_EMAIL_FROM` | Email the codes. Required online |
| `PLUGIN_PROXIES` | Proxies in front of it, so rate limits see the real caller |

## Test it

    TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/scratch npm test -w @manebra/assistant-plugin

Use a throwaway database: the tests empty the plug-in's tables. Without it, only the tests
that need no database run.
