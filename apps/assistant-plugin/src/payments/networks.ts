/**
 * The networks a deal can be paid on. To add one, add an entry here, put a lockbox on it and
 * give the server its settings (see ../../README.md). It needs Circle's own USDC, v2.2 or later.
 *
 * TEST NETWORKS ONLY. Real money needs an audit, legal review and a decision first. The server
 * refuses any network that isn't in this list, whatever its settings say.
 */
import type { Address, Chain } from "viem";
import { avalancheFuji, baseSepolia, sepolia } from "viem/chains";

export type NetworkKey = "base" | "ethereum" | "avalanche";
export type Network = {
  key: NetworkKey;
  /** What people call it when choosing. */
  name: string;
  /** The exact network used, as wallets show it. */
  fullName: string;
  chain: Chain;
  usdc: Address;
  /** The token's own name, which is part of what people sign. Checked against the chain. */
  usdcName: string;
  /** For wallets that don't know this network yet. */
  walletRpc: string;
  /** Roughly how long until a payment can no longer be undone. */
  finalAfter: string;
  /** Coin that pays network fees, where to get it free, and what to choose there. */
  gas: { symbol: string; faucet: string; faucetName: string; choose: string };
  /** The most MNBR pays, in that coin's smallest unit, to start one payment. */
  maxFee: bigint;
  /** Can Coinbase upgrade an ordinary address here (EIP-7702)? Its contract must be on the network. */
  coinbaseUpgrade: boolean;
};

const COINBASE_FAUCET = { faucet: "https://portal.cdp.coinbase.com/onchain-tools/faucet", faucetName: "Coinbase's faucet" };

/** In order of preference when two people share more than one. Base is the default. */
export const NETWORKS: readonly Network[] = [
  {
    key: "base", name: "Base", fullName: "Base Sepolia", chain: baseSepolia,
    usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", usdcName: "USDC", walletRpc: "https://sepolia.base.org", finalAfter: "about 20 minutes",
    gas: { symbol: "ETH", ...COINBASE_FAUCET, choose: "Base Sepolia and ETH" }, maxFee: 2_000_000_000_000_000n, coinbaseUpgrade: true,
  },
  {
    key: "ethereum", name: "Ethereum", fullName: "Ethereum Sepolia", chain: sepolia,
    usdc: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", usdcName: "USDC", walletRpc: "https://ethereum-sepolia-rpc.publicnode.com", finalAfter: "about 20 minutes",
    gas: { symbol: "ETH", ...COINBASE_FAUCET, choose: "Ethereum Sepolia and ETH" }, maxFee: 10_000_000_000_000_000n, coinbaseUpgrade: true,
  },
  {
    key: "avalanche", name: "Avalanche", fullName: "Avalanche Fuji", chain: avalancheFuji,
    usdc: "0x5425890298aed601595a70AB815c96711a31Bc65", usdcName: "USD Coin", walletRpc: "https://api.avax-test.network/ext/bc/C/rpc", finalAfter: "a few seconds",
    gas: { symbol: "AVAX", faucet: "https://core.app/tools/testnet-faucet/", faucetName: "Avalanche's faucet", choose: "Fuji (C-Chain) and AVAX" },
    maxFee: 100_000_000_000_000_000n, coinbaseUpgrade: false,
  },
];

export const networkFor = (key: string): Network => {
  const n = NETWORKS.find((x) => x.key === key);
  if (!n) throw new Error(`"${key}" isn't a network MNBR supports`);
  return n;
};
