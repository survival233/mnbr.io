/**
 * Turns an agreed chat offer into a real bid paid in USDC.
 *
 * Chat people are known by a Relay or phone identity, not an account, so each gets a user
 * row derived from it. They have passed no identity check, which the bid rules require, so
 * this refuses to run against mainnet.
 */
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { prisma } from "@manebra/db";
import { bidIdToEscrowId, OnChainEscrowState } from "@manebra/settlement";
import { settlementConfig, settlementPublicClient } from "@manebra/settlement/server";
import { HandoverEscrowAbi } from "@manebra/settlement/abi";
import { appRouter } from "../server/routers/_app.js";
import { getWalletProvider } from "../server/wallets.js";

/** The order can never go ahead as agreed; the message is safe to show in chat. */
export class ChatOrderRefused extends Error {}

export interface ChatOrderInput {
  offerId: string;
  shopperKey: string;
  travelerKey: string;
  travelerName: string;
  itemName: string;
  itemUrl?: string;
  itemImageUrl?: string;
  storeName?: string;
  category: string;
  shoppingCity: string;
  deliveryCity: string;
  departureDate: Date;
  deliverBy: Date;
  /** Everything the traveler pays out: item, tax and import duty. */
  itemCostCents: number;
  travelerFeeCents: number;
  /** What the shopper was quoted. The order must cost exactly this. */
  totalCents: number;
}

const CATEGORIES = ["electronics", "clothing_shoes", "cosmetics_sealed", "books_media", "food_sealed_nonperishable"] as const;
const caller = (userId: string) => appRouter.createCaller({ prisma, userId });

/** The same input always gives the same id, so a retry finds its rows instead of adding more. */
function stableId(...parts: string[]): string {
  const h = createHash("sha256").update(JSON.stringify(["manebra-chat", ...parts])).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function assertTestMoney() {
  if (settlementConfig.chainEnv !== "testnet") throw new Error("chat payments are test money only; CHAIN_ENV must be testnet");
}

/** Phone formats vary between the two agents ("+1 555…", "1555…"); Relay ids do not. */
export function chatUserId(key: string): string {
  const id = key.trim();
  return stableId("user", /^\+?[\d\s().-]+$/.test(id) ? id.replace(/\D/g, "") : id);
}

async function ensureChatUser(key: string, fullName: string): Promise<string> {
  assertTestMoney();
  const id = chatUserId(key);
  await prisma.user.upsert({
    where: { id },
    create: { id, email: `${id}@chat.manebra.invalid`, fullName, userRole: "both", isVerified: true },
    update: {}, // never undo a suspension
  });
  return id;
}

const balanceAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

/** The shopper's own USDC wallet: where they send money, and what orders are paid from. */
export async function chatWallet(shopperKey: string): Promise<{ address: string; balanceCents: number }> {
  assertTestMoney();
  const { address } = await getWalletProvider().getOrCreateWallet(chatUserId(shopperKey), "shopper_agent");
  const units = await settlementPublicClient.readContract({
    address: process.env.USDC_ADDRESS as `0x${string}`,
    abi: balanceAbi,
    functionName: "balanceOf",
    args: [address],
  });
  return { address, balanceCents: Number(units / 10_000n) }; // USDC has 6 decimals; round down
}

/** Create the bid and open its escrow. Safe to repeat for the same offer. */
export async function openChatOrder(input: ChatOrderInput): Promise<{ bidId: string; escrowId: string }> {
  const limit = Number(process.env.SPEND_MAX_PER_TX_CENTS ?? 50_000);
  if (input.totalCents > limit) {
    throw new ChatOrderRefused(`Orders are limited to $${(limit / 100).toFixed(2)} in total right now.`);
  }
  const shopperId = await ensureChatUser(input.shopperKey, "Chat shopper");
  const travelerId = await ensureChatUser(input.travelerKey, input.travelerName);
  if (shopperId === travelerId) throw new ChatOrderRefused("You can’t carry your own order.");

  const day = input.departureDate.toISOString().slice(0, 10);
  const tripId = stableId("trip", travelerId, input.deliveryCity.toLowerCase(), day);
  await prisma.travelerTrip.upsert({
    where: { id: tripId },
    create: {
      id: tripId, travelerId, direction: "us_to_gh", departureCity: input.shoppingCity,
      destinationCity: input.deliveryCity, departureDate: input.departureDate, luggageCapacityKg: 23,
    },
    update: {},
  });
  const itemRequestId = stableId("item", input.offerId);
  await prisma.itemRequest.upsert({
    where: { id: itemRequestId },
    create: {
      id: itemRequestId, shopperId, itemName: input.itemName.slice(0, 200), itemCostCents: input.itemCostCents,
      itemUrl: input.itemUrl, itemImageUrl: input.itemImageUrl, retailerName: input.storeName?.slice(0, 100),
      category: CATEGORIES.find((c) => c === input.category) ?? "electronics",
      direction: "us_to_gh", destinationCity: input.deliveryCity, shoppingCity: input.shoppingCity,
      reviewStatus: "auto_approved", expiresAt: input.deliverBy,
    },
    update: {},
  });

  try {
    const bid =
      (await prisma.bid.findFirst({ where: { itemRequestId } })) ??
      (await caller(travelerId).bids.create({
        itemRequestId, tripId, travelerFeeCents: input.travelerFeeCents, promisedDeliveryDate: input.deliverBy,
      }));
    if (bid.totalCents !== input.totalCents) {
      throw new Error(`order would cost ${bid.totalCents} cents but the shopper was quoted ${input.totalCents}`);
    }
    if (bid.status === "pending") await caller(shopperId).bids.accept({ bidId: bid.id });
    return { bidId: bid.id, escrowId: bidIdToEscrowId(bid.id) };
  } catch (e) {
    // The bid rules' own wording, e.g. "New travelers cannot take items above the cap."
    if (e instanceof TRPCError && e.code === "FORBIDDEN") throw new ChatOrderRefused(e.message);
    throw e;
  }
}

/**
 * Move the shopper's USDC into escrow. Resolves only once it is confirmed there, and
 * repeating it never pays twice. `pending`: sent but not confirmed yet, so ask again.
 */
export async function payChatOrder(bidId: string, shopperKey: string): Promise<"paid" | "pending"> {
  const userId = chatUserId(shopperKey);
  const paid = async () =>
    (await prisma.bid.count({ where: { id: bidId, itemRequest: { shopperId: userId }, fundedAt: { not: null } } })) > 0;
  if (await paid()) return "paid";
  try {
    await caller(userId).settlement.fundBid({ bidId });
    return "paid";
  } catch (e) {
    if (await paid()) return "paid"; // another attempt recorded it first
    if (e instanceof TRPCError && e.code === "TIMEOUT") return "pending";
    if (e instanceof TRPCError && e.code === "FORBIDDEN") throw new ChatOrderRefused(e.message);
    throw e;
  }
}

/** A new code for the shopper to hand over; any earlier one stops working. */
export async function newHandoverCode(bidId: string, shopperKey: string): Promise<string> {
  return (await caller(chatUserId(shopperKey)).handover.generateCode({ bidId })).code;
}

/** Give up on an unpaid order. `paid`: the money is already in escrow, so it stands. */
export async function cancelChatOrder(bidId: string, shopperKey: string): Promise<"cancelled" | "paid"> {
  const state = await settlementPublicClient.readContract({
    address: settlementConfig.escrowAddress,
    abi: HandoverEscrowAbi,
    functionName: "stateOf",
    args: [bidIdToEscrowId(bidId)],
  });
  if (Number(state) !== OnChainEscrowState.Opened && Number(state) !== OnChainEscrowState.None) {
    if ((await payChatOrder(bidId, shopperKey)) === "paid") return "paid"; // records it
    throw new Error("payment is still being recorded");
  }
  const { count } = await prisma.bid.updateMany({
    where: { id: bidId, status: { in: ["pending", "accepted"] } },
    data: { status: "expired" },
  });
  if (count === 0 && (await prisma.bid.findUnique({ where: { id: bidId } }))?.fundedAt) return "paid";
  await prisma.itemRequest.updateMany({ where: { bids: { some: { id: bidId } }, status: "open" }, data: { status: "canceled" } });
  return "cancelled";
}
