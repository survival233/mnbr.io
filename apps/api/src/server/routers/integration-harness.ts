/**
 * Shared setup for tests against a REAL Postgres and the REAL contracts. Opt-in:
 *   npm run contracts:build -w @manebra/settlement && anvil --chain-id 84532
 *   TEST_DATABASE_URL=<migrated throwaway db> TEST_RPC_URL=http://127.0.0.1:8545 \
 *     npx vitest run --no-file-parallelism
 * For Avalanche: anvil --chain-id 43113 and SETTLEMENT_CHAIN=avalanche.
 * Files share one chain and signer, hence no parallelism. Use a separate database
 * from @manebra/db's integration tests, which drop tables.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { HandoverEscrowAbi } from "@manebra/settlement/abi";
import { createPublicClient, createWalletClient, http, parseAbi, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { settlementNetwork, type SettlementChainName } from "../../../../../packages/settlement/src/server/chains.js";

const url = process.env.TEST_DATABASE_URL?.trim();
const rpc = process.env.TEST_RPC_URL?.trim();
for (const target of [url, rpc]) {
  if (target && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(target).hostname)) {
    throw new Error("TEST_DATABASE_URL and TEST_RPC_URL must be local and throwaway");
  }
}
const chain = settlementNetwork((process.env.SETTLEMENT_CHAIN ?? "base") as SettlementChainName, "testnet").chain;
export const integrationEnabled = Boolean(url && rpc);

// Anvil's public dev account #1: deployer, operator and attestor on the local chain.
const DEV_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
export const WALLET_SEED = "integration-test-wallet-seed";
export const TREASURY: Address = "0x000000000000000000000000000000000000bEEF";
export const usdcAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function balanceOf(address) view returns (uint256)",
]);

const bytecode = (name: string): Hex =>
  JSON.parse(
    readFileSync(
      new URL(`../../../../../packages/settlement/contracts/out/${name}.sol/${name}.json`, import.meta.url),
      "utf8",
    ),
  ).bytecode.object;

/** Deploy fresh contracts, point the app's config at them, and seed one shopper, traveler, admin, trip and item. */
export async function setupIntegration() {
  const account = privateKeyToAccount(DEV_KEY);
  const wallet = createWalletClient({ account, chain, transport: http(rpc) });
  const reader = createPublicClient({ chain, transport: http(rpc) });
  const deploy = async (name: string, abi: Abi, args: unknown[]): Promise<Address> => {
    const hash = await wallet.deployContract({ abi, bytecode: bytecode(name), args } as any);
    return (await reader.waitForTransactionReceipt({ hash })).contractAddress!;
  };
  const usdc = await deploy("MockUSDC", [], []);
  const escrow = await deploy("HandoverEscrow", HandoverEscrowAbi as unknown as Abi, [
    usdc, TREASURY, account.address, account.address, account.address,
  ]);

  // Settlement config is parsed on import, so set it before importing the app.
  Object.assign(process.env, {
    DATABASE_URL: url,
    CHAIN_ENV: "testnet",
    RPC_URL: rpc,
    HANDOVER_ESCROW_ADDRESS: escrow,
    USDC_ADDRESS: usdc,
    ATTESTOR_PRIVATE_KEY: DEV_KEY,
    OPERATOR_PRIVATE_KEY: DEV_KEY,
    WALLET_PROVIDER: "local",
    LOCAL_WALLET_SEED: WALLET_SEED,
    SPEND_MAX_PER_TX_CENTS: "100000000",
    SPEND_DAILY_CAP_CENTS: "100000000",
  });
  const db = await import("@manebra/db");
  const server = await import("@manebra/settlement/server");

  const user = async (role: "shopper" | "traveler") => {
    const id = randomUUID();
    await db.prisma.user.create({
      data: { id, email: `${id}@example.test`, fullName: role, userRole: role, isVerified: true },
    });
    return id;
  };
  const shopperId = await user("shopper");
  const travelerId = await user("traveler");
  const adminId = await user("shopper"); // an ordinary role: only the allowlist makes an admin
  process.env.ADMIN_USER_IDS = adminId;
  const trip = await db.prisma.travelerTrip.create({
    data: {
      travelerId, direction: "us_to_gh", departureCity: "Newark", destinationCity: "Accra",
      departureDate: new Date("2027-01-05"), luggageCapacityKg: 10,
    },
  });
  const item = await db.prisma.itemRequest.create({
    data: {
      shopperId, itemName: "Phone", itemCostCents: 10_000, category: "electronics",
      direction: "us_to_gh", destinationCity: "Accra", expiresAt: new Date("2027-02-01"),
    },
  });

  return {
    db, server, usdc, escrow, shopperId, travelerId, adminId,
    newBid: async () =>
      (
        await db.prisma.bid.create({
          data: {
            itemRequestId: item.id, travelerId, tripId: trip.id,
            itemCostCentsSnapshot: 10_000, travelerFeeCents: 2_000, commissionCents: 1_200, totalCents: 13_200,
            promisedDeliveryDate: new Date("2027-01-10"),
          },
        })
      ).id,
    anvil: (method: string, params: unknown[] = []) =>
      server.settlementPublicClient.request({ method, params } as any),
    /** Run `fn` while every ledger write for this bid fails, as if the DB broke after the chain call. */
    withFailingSave: async (bidId: string, fn: () => Promise<void>) => {
      const name = `f_${bidId.replace(/-/g, "_")}`;
      await db.prisma.$executeRawUnsafe(
        `ALTER TABLE payout_ledger ADD CONSTRAINT "${name}" CHECK (bid_id <> '${bidId}') NOT VALID`,
      );
      try {
        await fn();
      } finally {
        await db.prisma.$executeRawUnsafe(`ALTER TABLE payout_ledger DROP CONSTRAINT "${name}"`);
      }
    },
  };
}
