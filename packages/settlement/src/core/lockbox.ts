/**
 * What people sign for a DealLockbox deal (contracts/src/DealLockbox.sol). Pure: safe in a
 * browser or a server. Anyone can rebuild these from the contract; nothing here needs MNBR.
 */
import { hashTypedData, parseAbi, type Address, type Hex } from "viem";
import { buildFundingAuthorization } from "./eip3009";

export const DealLockboxAbi = parseAbi([
  "struct Deal { address buyer; address traveler; address arbitrator; address feeRecipient; uint128 travelerAmount; uint128 fee; uint64 fundBy; uint64 claimFrom; uint64 deliverBy; uint32 problemWindow; uint32 silenceWindow; uint32 rulingWindow; bytes32 termsHash; uint256 salt; }",
  "struct Record { address buyer; uint64 deadline; uint8 state; bool confirmed; address traveler; uint32 problemWindow; uint32 silenceWindow; uint32 rulingWindow; address arbitrator; uint64 claimFrom; address feeRecipient; uint128 travelerAmount; uint128 fee; }",
  "function fundWithAuthorization(Deal deal, bytes travelerSignature, uint256 validAfter, uint256 validBefore, bytes buyerPaymentSignature) returns (bytes32)",
  "function actWithSignature(bytes32 dealId, uint8 action, uint256 expiresAt, bytes signature)",
  "function settle(bytes32 dealId)",
  "function getDeal(bytes32 dealId) view returns (Record)",
  "function hashDeal(Deal deal) view returns (bytes32)",
  "function usdc() view returns (address)",
  "function maxDealTotal() view returns (uint256)",
  "error InvalidDeal()", "error OverDealLimit()", "error OfferExpired()", "error AlreadyFunded()", "error BadSignature()",
  "error SignatureExpired()", "error NotAllowed()", "error WrongState()", "error TooLate()", "error TooEarly()", "error NothingToCollect()",
]);

export interface LockboxDeal {
  buyer: Address;
  traveler: Address;
  arbitrator: Address;
  feeRecipient: Address;
  travelerAmount: bigint;
  fee: bigint;
  fundBy: bigint;
  claimFrom: bigint;
  deliverBy: bigint;
  problemWindow: number;
  silenceWindow: number;
  rulingWindow: number;
  termsHash: Hex;
  salt: bigint;
}

/** Index = the contract's State enum. */
export const LOCKBOX_STATES = ["none", "funded", "claimed", "confirmed", "disputed", "paid", "refunded"] as const;

/** Values = the contract's Action enum. */
export const LOCKBOX_ACTIONS = { confirm: 0, report: 1, claim: 2, cancel: 3, payTraveler: 4, refundBuyer: 5 } as const;
export type LockboxAction = keyof typeof LOCKBOX_ACTIONS;

const domain = (chainId: number, lockbox: Address) => ({ name: "MNBR Deal Lockbox", version: "1", chainId, verifyingContract: lockbox });

const DEAL_TYPES = {
  Deal: [
    { name: "buyer", type: "address" },
    { name: "traveler", type: "address" },
    { name: "arbitrator", type: "address" },
    { name: "feeRecipient", type: "address" },
    { name: "travelerAmount", type: "uint128" },
    { name: "fee", type: "uint128" },
    { name: "fundBy", type: "uint64" },
    { name: "claimFrom", type: "uint64" },
    { name: "deliverBy", type: "uint64" },
    { name: "problemWindow", type: "uint32" },
    { name: "silenceWindow", type: "uint32" },
    { name: "rulingWindow", type: "uint32" },
    { name: "termsHash", type: "bytes32" },
    { name: "salt", type: "uint256" },
  ],
} as const;

const ACTION_TYPES = {
  DealAction: [
    { name: "dealId", type: "bytes32" },
    { name: "action", type: "uint8" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

/** The traveler signs this to accept the deal. */
export const dealTypedData = (chainId: number, lockbox: Address, deal: LockboxDeal) => ({
  domain: domain(chainId, lockbox), types: DEAL_TYPES, primaryType: "Deal" as const, message: deal,
});

/** The deal's id is the digest the traveler signs. */
export const lockboxDealId = (chainId: number, lockbox: Address, deal: LockboxDeal): Hex => hashTypedData(dealTypedData(chainId, lockbox, deal));

/** The buyer signs this to pay. Its nonce is the deal id, so it can't pay for anything else. */
export const paymentTypedData = (chainId: number, lockbox: Address, usdc: Address, tokenName: string, deal: LockboxDeal, validBefore: bigint) =>
  buildFundingAuthorization({
    tokenDomain: { name: tokenName, version: "2", chainId, verifyingContract: usdc },
    from: deal.buyer, escrow: lockbox, totalBaseUnits: deal.travelerAmount + deal.fee,
    nonce: lockboxDealId(chainId, lockbox, deal), validAfter: 0n, validBefore,
  });

/** Every later step: confirming, claiming, reporting, cancelling, ruling. */
export const actionTypedData = (chainId: number, lockbox: Address, dealId: Hex, action: LockboxAction, expiresAt: bigint) => ({
  domain: domain(chainId, lockbox), types: ACTION_TYPES, primaryType: "DealAction" as const,
  message: { dealId, action: LOCKBOX_ACTIONS[action], expiresAt },
});
