/**
 * Moving an escrow on-chain, safely retryable.
 *
 * Callers record a movement in the DB only after this returns, because a sent
 * transaction can still revert or stall and the mirror must never lead the chain.
 * If an earlier attempt landed but was not recorded, a retry finds the escrow
 * already in the target state and resumes instead of sending again.
 */
import { WaitForTransactionReceiptTimeoutError, type Hex } from "viem";
import { HandoverEscrowAbi } from "../core/abi";
import { OnChainEscrowState, onChainToMirror } from "../core/escrow-state";
import { settlementPublicClient } from "./attestor";
import { settlementConfig } from "./config";

export interface EscrowMove {
  /** Null only when resuming and the log lookup failed; the hash is for audit. */
  txHash: Hex | null;
  /** True if an earlier or concurrent attempt had already moved the escrow. */
  resumed: boolean;
}

/** Sent but not seen in a block in time. It may still land; a retry resumes it. */
export class EscrowUnconfirmedError extends Error {
  constructor(options?: ErrorOptions) {
    super("escrow transaction is not confirmed yet; retry shortly", options);
    this.name = "EscrowUnconfirmedError";
  }
}

/** The escrow is not in a state this movement can start from. Retrying will not help. */
export class EscrowStateError extends Error {
  constructor(readonly actual: OnChainEscrowState, wanted: OnChainEscrowState) {
    super(`escrow is ${onChainToMirror(actual)} on-chain; cannot move it to ${onChainToMirror(wanted)}`);
    this.name = "EscrowStateError";
  }
}

export const escrowContract = { address: settlementConfig.escrowAddress, abi: HandoverEscrowAbi } as const;

const CONFIRM_TIMEOUT_MS = 30_000;

const EVENT = {
  [OnChainEscrowState.Opened]: "EscrowOpened",
  [OnChainEscrowState.Funded]: "EscrowFunded",
  [OnChainEscrowState.Released]: "EscrowReleased",
  [OnChainEscrowState.Refunded]: "EscrowRefunded",
} as const;

type Target = keyof typeof EVENT;

/**
 * Run `send`, wait for it to succeed in a block, and recover if the escrow turns
 * out to have reached `target` some other way. `reached` reads the chain.
 */
export async function moveEscrow(args: {
  escrowId: Hex;
  target: Target;
  reached: (blockTag: "latest" | "pending") => Promise<boolean>;
  send: () => Promise<Hex>;
}): Promise<EscrowMove> {
  const { escrowId, target, reached, send } = args;
  const resume = async () => ({ txHash: await findTx(escrowId, target), resumed: true });

  if (await reached("latest")) return resume();
  try {
    const txHash = await send();
    const receipt = await settlementPublicClient.waitForTransactionReceipt({
      hash: txHash,
      timeout: CONFIRM_TIMEOUT_MS,
    });
    // A different hash means our transaction was replaced, possibly by something else.
    if (receipt.status !== "success" || receipt.transactionHash !== txHash) {
      throw new Error(`escrow transaction did not succeed on-chain (tx ${txHash})`);
    }
    return { txHash, resumed: false };
  } catch (error) {
    // It may be there anyway: a concurrent request, or an earlier attempt that landed late.
    if (await reached("latest")) return resume();
    // Nodes that simulate on pending state reject a retry while the first is in flight.
    if (error instanceof WaitForTransactionReceiptTimeoutError || (await reached("pending"))) {
      throw new EscrowUnconfirmedError({ cause: error });
    }
    throw error;
  }
}

/** Fund, release or refund. Refuses unless the escrow is exactly one step before `target`. */
export function transitionEscrow(
  escrowId: Hex,
  target: Exclude<Target, OnChainEscrowState.Opened>,
  send: () => Promise<Hex>,
): Promise<EscrowMove> {
  const from = target === OnChainEscrowState.Funded ? OnChainEscrowState.Opened : OnChainEscrowState.Funded;
  return moveEscrow({
    escrowId,
    target,
    send,
    reached: async (blockTag) => {
      const state: OnChainEscrowState = await settlementPublicClient.readContract({
        ...escrowContract,
        functionName: "stateOf",
        args: [escrowId],
        blockTag,
      });
      if (state === target) return true;
      if (state !== from) throw new EscrowStateError(state, target);
      return false;
    },
  });
}

/** Best effort: a failed log lookup must not block recovery. */
async function findTx(escrowId: Hex, target: Target): Promise<Hex | null> {
  try {
    const logs = await settlementPublicClient.getContractEvents({
      ...escrowContract,
      eventName: EVENT[target],
      args: { escrowId },
      fromBlock: "earliest",
      toBlock: "latest",
    });
    return logs[0]?.transactionHash ?? null;
  } catch {
    return null;
  }
}
