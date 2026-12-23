/**
 * The networks settlement can run on. The contract is the same on each, deployed once per
 * network. To add one: it needs native USDC (Circle v2.2, for smart-wallet signatures) and
 * Multicall3 (used by reconcile.ts).
 */
import type { Address, Chain } from "viem";
import { avalanche, avalancheFuji, base, baseSepolia } from "viem/chains";

export const SETTLEMENT_CHAINS = ["base", "avalanche"] as const;
export type SettlementChainName = (typeof SETTLEMENT_CHAINS)[number];

/** USDC addresses: https://developers.circle.com/stablecoins/usdc-contract-addresses */
const NETWORKS: Record<SettlementChainName, Record<"testnet" | "mainnet", { chain: Chain; usdc: Address }>> = {
  base: {
    testnet: { chain: baseSepolia, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
    mainnet: { chain: base, usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  },
  avalanche: {
    testnet: { chain: avalancheFuji, usdc: "0x5425890298aed601595a70AB815c96711a31Bc65" },
    mainnet: { chain: avalanche, usdc: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E" },
  },
};

export const settlementNetwork = (name: SettlementChainName, env: "testnet" | "mainnet") => NETWORKS[name][env];
