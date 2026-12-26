# MNBR assistant plug-in

People connect MNBR to the AI assistant they already use. Their assistant can then list trips
and requests, find a match, and agree terms with the other person. Any city to any city.

**Status: local test version, test money only.** People are checked only by email. It doesn't
share trips or requests with the text-message agents.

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
- Before anyone pays, either person can call off an agreed deal, which reopens the request.
- Assistants are told to get a clear yes first, but can't approve or pay. Only the person's
  own wallet can.
- Customs rules are not checked.

## Paying from people's own wallets
An agreed deal has a page, `/deal/<id>`. Each person signs in there by email and connects a
wallet they already have. MNBR never creates one or sees its keys.

1. The traveler signs the deal. 2. The shopper signs a USDC payment for exactly that deal.
3. MNBR passes both to the [lockbox](../../packages/settlement/contracts/LOCKBOX.md), which
holds the money until its rules pay the traveler or refund the shopper.

- People sign messages, and MNBR's relayer pays the lockbox's network fees. It has no power
  over the money.
- Some Coinbase wallets still need a little ETH once. If the wallet is an ordinary address that
  Coinbase upgraded (EIP-7702), Coinbase upgrades it on each new network before it will sign, and
  charges that wallet about 0.000002 ETH. The page warns people whose wallet is upgraded on Base
  but not here, and explains the fee to everyone else, since not every such wallet can be spotted.
- Changing a wallet makes a new deal, so earlier approvals stop working.
- Works with wallets installed in the browser and with Coinbase Wallet. A Coinbase wallet new
  to the network is created there first, through Coinbase's own factory only.
- No WalletConnect yet, so a phone browser without a built-in wallet can use only Coinbase Wallet.
- A regular Coinbase account is not a wallet: it can send USDC but can't sign a deal.
- The arbitrator is one of MNBR's test keys, and has no page yet. Real use needs an independent one.

## Run it
Needs Postgres with the migrations applied (`npm run migrate:deploy -w @manebra/db`).

    DATABASE_URL=postgresql://… npm run assistant-plugin

It listens only on this computer, at `http://localhost:8790/mcp`, and prints sign-in codes in
the terminal.

| Setting | Meaning |
|---|---|
| `PLUGIN_PUBLIC_URL` | Its https address once online |
| `RESEND_API_KEY`, `PLUGIN_EMAIL_FROM` | Email the codes. Required online |
| `PLUGIN_RPC_URL`, `PLUGIN_LOCKBOX`, `PLUGIN_TREASURY`, `PLUGIN_ARBITRATOR`, `PLUGIN_RELAYER_KEY` | Turn payments on: Base Sepolia, the lockbox, who gets MNBR's fee, who settles disputes, and the key that pays network fees. All or none |
| `PLUGIN_PROXIES` | Proxies in front of it, so rate limits see the real caller |

## Test it

    TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/scratch npm test -w @manebra/assistant-plugin

Whole deals also need a local copy of the test network. Restart it when it is a few minutes
old, because the public network forgets old state:

    anvil --fork-url https://sepolia.base.org --port 8573
    TEST_FORK_URL=http://127.0.0.1:8573 TEST_DATABASE_URL=… npm test -w @manebra/assistant-plugin

Use a throwaway database: the tests empty the plug-in's tables. Without it, only the tests
that need no database run.
