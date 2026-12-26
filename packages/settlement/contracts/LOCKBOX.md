# DealLockbox

Holds a buyer's USDC for one deal until the deal's rules pay the traveler or refund the
buyer. No owner, no admin, no upgrades. It runs without MNBR: people named in a deal can
send every step themselves, and anyone can call `settle` after a deadline.

**Status: test money only, on Base Sepolia at `0x5adb667e5aa2d1bdfc631bd7e4ebd6efbac2ff6f`. Not audited. Used by the
assistant plug-in, not by the text-message agents**
(they still use `HandoverEscrow`).

| What happens | Result |
|---|---|
| Buyer confirms, reports nothing during the problem window | Traveler paid |
| Traveler claims delivery, buyer silent for the silence window | Traveler paid |
| Buyer reports a problem in time | Arbitrator pays the traveler or refunds the buyer |
| No claim or confirmation by `deliverBy` | Buyer refunded |
| Arbitrator silent for the ruling window | Paid if the buyer had confirmed, else refunded |
| Traveler cancels, any time before the end | Buyer refunded |

## Agreeing a deal
- The traveler signs the `Deal` (EIP-712). The deal id is that digest, so any changed term,
  other lockbox or other chain needs a new signature.
- The buyer agrees by sending `fund`, or by signing a USDC payment whose nonce is the deal id
  (`fundWithAuthorization`), which anyone can submit.
- Windows are set per deal, 1 hour to 30 days. Starting values: 48 hours to report a problem,
  7 days for silence. `deliverBy` is at most 180 days away.
- The traveler can't claim delivery before `claimFrom`. The buyer can confirm earlier if the
  item arrives early.
- The most one deal can lock is fixed when the lockbox is deployed.
- The arbitrator can't be the buyer, the traveler or the fee recipient.

## Known limits
- **False claims.** From `claimFrom` on, a traveler can claim a delivery that never happened. A
  buyer who misses the silence window then loses the money, so reminders matter, and
  `claimFrom` should be the real expected delivery date.
- **The arbitrator can choose the wrong side**, but can't send money anywhere else.
- **An unconfirmed deal favours the buyer if the arbitrator is silent.**
- The contract can't tell whether two addresses belong to the same person or company.
- USDC sent with a plain transfer belongs to no deal and can't be recovered.
- Circle can block a USDC address. A blocked fee wallet never delays the traveler
  (`collectUnpaidFee` retries it); a blocked traveler or buyer waits until unblocked.
- Smart wallets must already be deployed before they sign.

Tests: `forge test --match-path 'test/DealLockbox*'`
