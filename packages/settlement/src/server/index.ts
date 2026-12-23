// Server-only surface: holds keys, writes to chain, touches db/inngest.
// NEVER import this from client or shared/pure code.
export { settlementConfig } from "./config";
export { SETTLEMENT_CHAINS, settlementNetwork, type SettlementChainName } from "./chains";
export { attestorClient, settlementPublicClient, signRelease, signRefund } from "./attestor";
export { operatorClient } from "./operator";
export { openOrResumeEscrow, EscrowNotResumableError, type EscrowTerms } from "./open-escrow";
export { transitionEscrow, EscrowStateError, EscrowUnconfirmedError, type EscrowMove } from "./escrow-tx";
export {
  scheduleEscrowRelease,
  onReleaseScheduled,
  findOverdueReleases,
  refundEscrowForBid,
  isRefundedOnChain,
  DisputeAlreadyResolvedError,
  DISPUTE_WINDOW_MS,
  type ReleaseOutcome,
} from "./handover-seam";
export { findReclaimRisks, classifyReclaimRisk, type ReclaimRisk, type ReclaimReason, type ReclaimStage } from "./reclaim-risks";
export { reconcileEscrows, type ReconcileReport, type ReconcileOptions } from "./reconcile";
export type { AgentWallet, WalletProvider, AgentRole } from "./wallets/types";
export { localWalletProvider } from "./wallets/local";
export { cdpWalletProvider } from "./wallets/cdp";
export { authorizeEscrowFunding, SpendRejectedError } from "./wallets/authorize";
export { demoLocalChain, agentWallet, fundLocalEscrow, settleLocalEscrow } from "./local-escrow";
export type { FundLocalResult } from "./local-escrow";
