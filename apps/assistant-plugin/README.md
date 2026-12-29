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
- Customs rules are not checked and customs is never in a price. The traveler is responsible
  for it: assistants are told to say so before anyone agrees, and the deal page says it too.
  Assistants are also told to keep to personal amounts.

## Paying from people's own wallets
An agreed deal has a page, `/deal/<id>`. Each person signs in there by email and connects a
wallet they already have. MNBR never creates one or sees its keys.

1. Each person ticks the networks they can use: Base, Ethereum or Avalanche. The deal gets one
they share (Base first), named on the page and in the agreement.
2. The traveler signs the deal. 3. The shopper signs a USDC payment for exactly that deal.
4. MNBR passes both to the [lockbox](../../packages/settlement/contracts/LOCKBOX.md), which
holds the money until its rules pay the traveler or refund the shopper.

- People sign messages, and MNBR's relayer pays the lockbox's network fees. It has no power
  over the money.
- The payment, payout and any refund all happen on the deal's one network. Nothing moves USDC
  between networks: people who share none are told so. An approval works only on the network and
  lockbox it names.
- "The money is locked" waits until the network can't undo the payment: about 20 minutes on Base
  and Ethereum, seconds on Avalanche. Until then the traveler is told not to buy the item.
- Each network has its own connection, so one being down doesn't stop the others. MNBR won't
  start a payment when that network's fees are too high, or when it couldn't also pay to finish
  the deal. Steps in a deal that is already paid always go through.
- Some Coinbase wallets still need a little ETH once. If the wallet is an ordinary address that
  Coinbase upgraded (EIP-7702), Coinbase upgrades it on each new network before it will sign, and
  charges that wallet about 0.000002 ETH. The page warns people whose wallet is upgraded on Base
  but not here, and explains the fee to everyone else, since not every such wallet can be spotted.
- Changing a wallet makes a new deal, so earlier approvals stop working.
- Works with wallets installed in the browser and with Coinbase Wallet. A Coinbase wallet new
  to the network is created there first, through Coinbase's own factory only,
  and at most five times per deal.
- Coinbase can't upgrade ordinary addresses on Avalanche's test network, so those wallets may not
  work there. The page says so when it can tell.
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
| `PLUGIN_PUBLIC_URL` | Its https address once online. On Render it is found by itself |
| `RESEND_API_KEY`, `PLUGIN_EMAIL_FROM` | Email the codes. Online without them, assistants can’t connect and the page works only for [deals agreed by text](#deals-agreed-by-text) |
| `PLUGIN_BASE_RPC_URL`, `PLUGIN_BASE_LOCKBOX` | Take payments on Base Sepolia: a connection to it and the lockbox there |
| `PLUGIN_ETHEREUM_RPC_URL`, `PLUGIN_ETHEREUM_LOCKBOX` | The same for Ethereum Sepolia |
| `PLUGIN_AVALANCHE_RPC_URL`, `PLUGIN_AVALANCHE_LOCKBOX` | The same for Avalanche Fuji |
| `PLUGIN_TREASURY`, `PLUGIN_ARBITRATOR`, `PLUGIN_RELAYER_KEY` | Needed with any network: who gets MNBR's fee, who settles disputes, and the key that pays network fees |
| `PLUGIN_PROXIES` | Proxies in front of it, so rate limits see the real caller |

Networks without settings aren't offered. Only Base Sepolia has a public lockbox so far.

### On Render
A web service in the same region as the database. The free kind is enough for testing, but it
sleeps after 15 minutes without visitors: links open slowly, and payouts and "the money is locked"
wait until someone opens the page. Use a paid one for real people.

| Render setting | Value |
|---|---|
| Build | `npm install --include=dev && npm run db:generate` |
| Pre-deploy | `npm run migrate:deploy -w @manebra/db`. The free kind has no pre-deploy step, so add it to the end of Build with `&&` |
| Start | `node --import tsx apps/assistant-plugin/src/main.mts` (about 340 MB; through `npm` it is nearer 430) |
| Health check | `/health` |
| Environment | `NODE_VERSION=22`, `DATABASE_URL` and `DIRECT_URL` (the agents' database), `PLUGIN_PROXIES=3` (measured on Render: with 1, unrelated visitors share a limit), and the payment settings above |

### Adding a network
Everything about a network is in [networks.ts](src/payments/networks.ts). That list holds test
networks only, and the server refuses any other, so real money can't be turned on by a setting.
Payments are kept in [src/payments](src/payments), which knows only the agreed terms and nothing
about trips or requests.

## Deals agreed by text

People who use MNBR's text agents instead of an assistant pay on the same deal page. Set
`DEAL_PAGE_URL` to this service's address on both agents, with the same `DATABASE_URL` as here
and every migration applied. Without it the agents don't offer this.

- When a traveler agrees, each person is texted their own private link. It opens that one deal,
  for that one person, for 7 days or until they get a newer one by texting DEAL.
- Whoever holds a link can act for its owner on the page, though not in their wallet. So only the
  link's hash is stored, and links are blanked out of the agents' logs and chat history.
- A deal nobody pays within a day is called off, and either person can text CANCEL before that.
  After payment only the lockbox's own steps can end it.

## Test it

    TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/scratch npm test -w @manebra/assistant-plugin

Whole deals also need a local copy of the test network. Restart it when it is a few minutes
old, because the public network forgets old state:

    anvil --fork-url https://sepolia.base.org --port 8573
    TEST_FORK_URL=http://127.0.0.1:8573 TEST_DATABASE_URL=… npm test -w @manebra/assistant-plugin

For Ethereum or Avalanche, copy that network, and set `TEST_NETWORK=ethereum` or `avalanche` and
`TEST_LOCKBOX_ARTIFACT` to the `DealLockbox.json` that `forge build` makes. The test puts a
lockbox on the local copy only.

Use a throwaway database: the tests empty the plug-in's tables. Without it, only the tests
that need no database run.
