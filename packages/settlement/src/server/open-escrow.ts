/**
 * Open an escrow, or resume one this bid already opened.
 *
 * Escrow ids are single-use, so if open() lands but the caller then fails to save
 * it, a plain retry reverts forever. The chain is the source of truth: when the
 * escrow already exists with exactly our terms and enough time left, carry on.
 */
import { isAddressEqual, type Address, type Hex } from "viem";
import { HandoverEscrowAbi } from "../core/abi";
import { OnChainEscrowState } from "../core/escrow-state";
import { settlementPublicClient } from "./attestor";
import { settlementConfig } from "./config";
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

const contract = { address: settlementConfig.escrowAddress, abi: HandoverEscrowAbi } as const;

export async function openOrResumeEscrow(
  terms: EscrowTerms,
  opts: {
    /** Seconds from now until the payer may reclaim, for a newly opened escrow. */
    windowSeconds: number;
    /** Least time an existing escrow must have left; less would let the payer reclaim mid-delivery. */
    minRemainingSeconds: number;
  },
): Promise<{ txHash: Hex | null; resumed: boolean }> {
  if (await isOurs(terms, opts.minRemainingSeconds)) return resume(terms.escrowId);
  try {
    const txHash = await operatorClient.writeContract({
      ...contract,
      functionName: "open",
      args: [
        terms.escrowId,
        terms.payer,
        terms.payee,
        terms.payeeAmount,
        terms.feeAmount,
        BigInt(nowSeconds() + opts.windowSeconds),
      ],
    });
    return { txHash, resumed: false };
  } catch (error) {
    // A concurrent request may have opened it after our first look.
    if (await isOurs(terms, opts.minRemainingSeconds)) return resume(terms.escrowId);
    throw error;
  }
}

/** True if the escrow is open with our terms, false if none exists; throws if it is unusable. */
async function isOurs(terms: EscrowTerms, minRemainingSeconds: number): Promise<boolean> {
  const [payer, payee, payeeAmount, feeAmount, refundDeadline, state] = await settlementPublicClient.readContract({
    ...contract,
    functionName: "escrows",
    args: [terms.escrowId],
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

/** Best effort: the hash is for audit only, so a failed log lookup must not block recovery. */
async function resume(escrowId: Hex): Promise<{ txHash: Hex | null; resumed: true }> {
  try {
    const logs = await settlementPublicClient.getContractEvents({
      ...contract,
      eventName: "EscrowOpened",
      args: { escrowId },
      fromBlock: "earliest",
      toBlock: "latest",
    });
    return { txHash: logs[0]?.transactionHash ?? null, resumed: true };
  } catch {
    return { txHash: null, resumed: true };
  }
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
