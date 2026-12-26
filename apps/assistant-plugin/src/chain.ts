/**
 * MNBR's side of the lockbox: it reads deals and passes on what people signed. The relayer
 * key only pays network fees. It has no role in any deal and can't move anyone's USDC.
 *
 * Base's test network only. Real money needs an audit, legal review and a decision first.
 */
import { DealLockboxAbi, LOCKBOX_STATES } from "@manebra/settlement";
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, NonceTooLowError,
  isAddressEqual, parseErc6492Signature, type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { Refused } from "./places";

/**
 * Coinbase's wallet factories. A new Coinbase wallet has an address before it exists on a
 * network, and lockbox signatures need it to exist, so the relayer creates it. Only these:
 * a signature names its own factory, and calling any other could be made to do anything.
 */
const WALLET_FACTORIES: Address[] = ["0x0BA5ED0c6AA8c49038F819E587E2633c4A9F428a", "0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842"];
/**
 * A smart wallet's signature check runs its own code; don't let it burn the relayer's funds.
 * Two passkey wallets paying is the most expensive real case (see the integration tests).
 */
const MAX_GAS = 3_000_000n;
/** Coinbase quoted 0.0000029 ETH to set up a wallet on a new network (Dec 2026). */
const SETUP_ETH = 5_000_000_000_000n;

export type ChainConfig = { rpcUrl: string; lockbox: Address; treasury: Address; arbitrator: Address; relayerKey: Hex; /** Where Coinbase wallets normally live: Base itself. Only read. */ homeRpcUrl?: string };
export type OnChainDeal = { state: (typeof LOCKBOX_STATES)[number]; deadline: Date };

export type Chain = Awaited<ReturnType<typeof connectChain>>;

const REASONS: Record<string, string> = {
  BadSignature: "That approval doesn't match this deal. Try again with the wallet you connected.",
  SignatureExpired: "That approval ran out of time. Try again.",
  TooEarly: "It's too early for that step.",
  TooLate: "The time for that step has passed.",
  WrongState: "This deal has already moved on. Reload the page.",
  OfferExpired: "The time to pay for this deal has passed. Reload the page.",
};

export async function connectChain(c: ChainConfig) {
  const chain = baseSepolia;
  const transport = http(c.rpcUrl, { retryCount: 3 });
  const pub = createPublicClient({ chain, transport, pollingInterval: 1000 });
  const home = createPublicClient({ chain: base, transport: http(c.homeRpcUrl, { retryCount: 0, timeout: 4000 }) });
  const relayer = createWalletClient({ chain, transport, account: privateKeyToAccount(c.relayerKey) });
  const box = { address: c.lockbox, abi: DealLockboxAbi } as const;

  if ((await pub.getChainId()) !== chain.id) throw new Error("payments work only on Base's test network");
  const usdc = await pub.readContract({ ...box, functionName: "usdc" });
  const [limit, tokenName] = await Promise.all([
    pub.readContract({ ...box, functionName: "maxDealTotal" }),
    pub.readContract({ address: usdc, abi: erc20Abi, functionName: "name" }),
  ]);
  const roles = [c.lockbox, usdc, c.treasury, c.arbitrator, relayer.account.address];
  if (isAddressEqual(c.treasury, c.arbitrator)) throw new Error("the arbitrator can't also receive MNBR's fee");

  /**
   * One transaction at a time, numbered from the chain each time. Counting in memory instead
   * would leave every later transaction stuck behind one that got lost.
   */
  let last: Promise<unknown> = Promise.resolve();
  function relay(to: Address, data: Hex): Promise<bigint> {
    const mine = last.then(() => send(to, data));
    last = mine.catch(() => {});
    return mine;
  }

  async function send(to: Address, data: Hex): Promise<bigint> {
    let gas: bigint;
    try {
      gas = await pub.estimateGas({ account: relayer.account, to, data });
    } catch (e) {
      // estimateGas doesn't name the contract's error; a plain call does.
      throw await explain(to, data, e);
    }
    if (gas > MAX_GAS) throw new Refused("This wallet needs too much network power to approve. Use a different wallet.");
    const submit = async (triesLeft: number): Promise<Hex> => {
      const nonce = await pub.getTransactionCount({ address: relayer.account.address, blockTag: "pending" });
      try {
        return await relayer.sendTransaction({ to, data, gas: (gas * 13n) / 10n, nonce });
      } catch (e) {
        // A node that lags behind gave an old number, so nothing was sent. Ask again.
        if (!triesLeft || !(e instanceof BaseError && e.walk((x) => x instanceof NonceTooLowError))) throw e;
        await new Promise((r) => setTimeout(r, 1000));
        return submit(triesLeft - 1);
      }
    };
    const hash = await submit(4);
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (receipt.status !== "success") throw new Error(`transaction ${hash} failed`);
    return receipt.blockNumber;
  }

  async function explain(to: Address, data: Hex, original: unknown): Promise<unknown> {
    if (!isAddressEqual(to, c.lockbox)) return original;
    try {
      await pub.call({ account: relayer.account, to, data });
    } catch (e) {
      const raw = e instanceof BaseError ? (e.walk((x) => typeof (x as { data?: unknown }).data === "string") as { data?: Hex } | null)?.data : undefined;
      if (raw) {
        const name = new ContractFunctionRevertedError({ abi: DealLockboxAbi, data: raw, functionName: "settle" }).data?.errorName;
        if (name && REASONS[name]) return new Refused(REASONS[name]);
      }
    }
    return original;
  }

  return {
    chainId: chain.id, networkName: "Base Sepolia (test network)", explorer: chain.blockExplorers.default.url,
    lockbox: c.lockbox, usdc, tokenName, limit, treasury: c.treasury, arbitrator: c.arbitrator,

    /** Wallets that can't be a buyer or a traveler. */
    isReserved: (a: Address) => roles.some((r) => isAddressEqual(r, a)),

    balance: (a: Address) => pub.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [a] }),
    /**
     * Will Coinbase charge this wallet to set it up here before it can sign? True for an ordinary
     * address that Coinbase upgraded on Base (EIP-7702) but not on this network yet, and that
     * can't cover the fee. We can't see every such wallet, so false means "not that we know".
     */
    async needsSetupEth(a: Address): Promise<boolean> {
      try {
        const [here, eth] = await Promise.all([pub.getCode({ address: a }), pub.getBalance({ address: a })]);
        if (here || eth >= SETUP_ETH) return false;
        return Boolean((await home.getCode({ address: a }))?.startsWith("0xef0100"));
      } catch {
        return false; // Only a hint. Never hold up a deal for it.
      }
    },
    now: async () => (await pub.getBlock()).timestamp,

    /** `after`: a block this read must include, since public nodes can lag behind each other. */
    async read(dealId: Hex, after?: bigint): Promise<OnChainDeal> {
      for (let i = 0; after && i < 10 && (await pub.getBlockNumber({ cacheTime: 0 })) < after; i++) {
        await new Promise((r) => setTimeout(r, 500));
      }
      const r = await pub.readContract({ ...box, functionName: "getDeal", args: [dealId] });
      return { state: LOCKBOX_STATES[r.state]!, deadline: new Date(Number(r.deadline) * 1000) };
    },

    /**
     * Check a signature the way the lockbox will, and return the form it accepts. Creates a
     * new Coinbase wallet on this network if that is all that's missing.
     */
    async checkSignature(wallet: Address, hash: Hex, signature: Hex): Promise<Hex> {
      // A network fault throws, so it is never mistaken for a wrong signature.
      const valid = await pub.verifyHash({ address: wallet, hash, signature });
      if (!valid) throw new Refused(REASONS.BadSignature!);
      const wrapped = parseErc6492Signature(signature);
      if (!wrapped.address) return signature;
      if (!(await pub.getCode({ address: wallet }))) {
        if (!WALLET_FACTORIES.some((f) => isAddressEqual(f, wrapped.address!))) {
          throw new Refused("This wallet isn't set up on Base's test network yet. Use it there once, or pick a different wallet.");
        }
        const block = await relay(wrapped.address, wrapped.data!);
        if (!(await pub.getCode({ address: wallet, blockNumber: block }))) throw new Refused("This wallet couldn't be set up. Use a different wallet.");
      }
      return wrapped.signature;
    },

    fund: (a: { deal: Parameters<typeof encodeDeal>[0]; travelerSignature: Hex; validBefore: bigint; paymentSignature: Hex }) =>
      relay(c.lockbox, encodeFunctionData({
        abi: DealLockboxAbi, functionName: "fundWithAuthorization",
        args: [encodeDeal(a.deal), a.travelerSignature, 0n, a.validBefore, a.paymentSignature],
      })),
    act: (dealId: Hex, action: number, expiresAt: bigint, signature: Hex) =>
      relay(c.lockbox, encodeFunctionData({ abi: DealLockboxAbi, functionName: "actWithSignature", args: [dealId, action, expiresAt, signature] })),
    settle: (dealId: Hex) => relay(c.lockbox, encodeFunctionData({ abi: DealLockboxAbi, functionName: "settle", args: [dealId] })),
  };
}

const encodeDeal = (d: import("@manebra/settlement").LockboxDeal) => d;
