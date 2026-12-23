/**
 * Open an escrow, or resume one this bid already opened.
 *
 * Escrow ids are single-use, so if open() lands but the caller then fails to save
 * it, a plain retry reverts forever. An existing escrow is adopted only when it has
 * exactly our terms and enough time left.
 */
import { isAddressEqual, type Address, type Hex } from "viem";
import { OnChainEscrowState } from "../core/escrow-state";
import { settlementPublicClient } from "./attestor";
import { escrowContract, moveEscrow, type EscrowMove } from "./escrow-tx";
import { operatorClient } from "./operator";

export interface EscrowTerms {
  escrowId: Hex;
  payer: Address;
  payee: Address;
  payeeAmount: bigint;
  feeAmount: bigint;
}

/** The escrow id is taken by an escrow we must not adopt. Retrying will not help. */
export class EscrowNotResumableError extends Error {
  constructor(readonly reason: "terms_mismatch" | "already_progressed" | "deadline_too_close") {
    super(`existing escrow cannot be resumed: ${reason}`);
    this.name = "EscrowNotResumableError";
  }
}

export function openOrResumeEscrow(
  terms: EscrowTerms,
  opts: {
    /** Seconds from now until the payer may reclaim, for a newly opened escrow. */
    windowSeconds: number;
    /** Least time an existing escrow must have left; less would let the payer reclaim mid-delivery. */
    minRemainingSeconds: number;
  },
): Promise<EscrowMove> {
  return moveEscrow({
    escrowId: terms.escrowId,
    target: OnChainEscrowState.Opened,
    reached: (blockTag) => isOurs(terms, opts.minRemainingSeconds, blockTag),
    // open() is onlyOperator: the attestor key would revert where the roles differ (Sepolia).
    send: () =>
      operatorClient.writeContract({
        ...escrowContract,
        functionName: "open",
        args: [
          terms.escrowId,
          terms.payer,
          terms.payee,
          terms.payeeAmount,
          terms.feeAmount,
          BigInt(nowSeconds() + opts.windowSeconds),
        ],
      }),
  });
}

/** True if the escrow is open with our terms, false if none exists; throws if it is unusable. */
async function isOurs(
  terms: EscrowTerms,
  minRemainingSeconds: number,
  blockTag: "latest" | "pending",
): Promise<boolean> {
  const [payer, payee, payeeAmount, feeAmount, refundDeadline, state] = await settlementPublicClient.readContract({
    ...escrowContract,
    functionName: "escrows",
    args: [terms.escrowId],
    blockTag,
  });
  if (state === OnChainEscrowState.None) return false;
  if (
    !isAddressEqual(payer, terms.payer) ||
    !isAddressEqual(payee, terms.payee) ||
    payeeAmount !== terms.payeeAmount ||
    feeAmount !== terms.feeAmount
  ) {
    throw new EscrowNotResumableError("terms_mismatch");
  }
  if (state !== OnChainEscrowState.Opened) throw new EscrowNotResumableError("already_progressed");
  if (Number(refundDeadline) - nowSeconds() < minRemainingSeconds) {
    throw new EscrowNotResumableError("deadline_too_close");
  }
  return true;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
