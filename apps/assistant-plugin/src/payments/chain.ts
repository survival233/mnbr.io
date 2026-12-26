/**
 * MNBR's side of one network's lockbox: it reads deals and passes on what people signed. The
 * relayer key only pays network fees. It has no role in any deal and can't move anyone's USDC.
 *
 * Each network has its own connection and its own queue, so trouble on one can't hold up another.
 */
import { DealLockboxAbi, LOCKBOX_STATES, type LockboxDeal } from "@manebra/settlement";
import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, HttpRequestError, NonceTooLowError,
  isAddressEqual, parseErc6492Signature, TimeoutError, type Address, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { Refused } from "../common";
import { networkFor, type NetworkKey } from "./networks";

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
/** Starting a deal needs this many times its fee left, so MNBR can also pay to finish it. */
const RESERVE = 5n;
/** Coinbase quoted 0.0000029 ETH to set up a wallet on a new network (Dec 2026). */
const SETUP_ETH = 5_000_000_000_000n;

export type ChainConfig = {
  network: NetworkKey; rpcUrl: string; lockbox: Address; treasury: Address; arbitrator: Address; relayerKey: Hex;
  /** Where Coinbase wallets normally live: Base itself. Only read. */ homeRpcUrl?: string;
};
export type OnChainDeal = { state: (typeof LOCKBOX_STATES)[number]; deadline: Date };
export type Sent = { block: bigint; hash: Hex };
export type Chain = ReturnType<typeof createChain>;

/** The settings are wrong, so waiting won't help. */
export class WrongSettings extends Error {}

export const isUnreachable = (e: unknown) =>
  e instanceof BaseError && Boolean(e.walk((x) => x instanceof HttpRequestError || x instanceof TimeoutError));

const REASONS: Record<string, string> = {
  BadSignature: "That approval doesn't match this deal. Try again with the wallet you connected.",
  SignatureExpired: "That approval ran out of time. Try again.",
  TooEarly: "It's too early for that step.",
  TooLate: "The time for that step has passed.",
  WrongState: "This deal has already moved on. Reload the page.",
  OfferExpired: "The time to pay for this deal has passed. Reload the page.",
};

export function createChain(c: ChainConfig) {
  const network = networkFor(c.network);
  const { chain, usdc, name } = network;
  const transport = http(c.rpcUrl, { retryCount: 2, timeout: 6000 });
  const pub = createPublicClient({ chain, transport, pollingInterval: 1000 });
  const home = createPublicClient({ chain: base, transport: http(c.homeRpcUrl, { retryCount: 0, timeout: 4000 }) });
  const relayer = createWalletClient({ chain, transport, account: privateKeyToAccount(c.relayerKey) });
  const box = { address: c.lockbox, abi: DealLockboxAbi } as const;
  const roles = [c.lockbox, usdc, c.treasury, c.arbitrator, relayer.account.address];
  if (isAddressEqual(c.treasury, c.arbitrator)) throw new WrongSettings("the arbitrator can't also receive MNBR's fee");

  /**
   * Before first use, prove these settings are the test network and lockbox we think they are.
   * A network that is down is tried again next time.
   */
  let checked: Promise<{ limit: bigint }> | undefined;
  const ready = () => (checked ??= check().catch((e) => { checked = undefined; throw e; }));
  async function check() {
    const id = await pub.getChainId();
    if (id !== chain.id) throw new WrongSettings(`the ${name} connection is network ${id}, not the test network ${chain.id}`);
    if (!(await pub.getCode({ address: c.lockbox }))) throw new WrongSettings(`there is no lockbox at that address on ${network.fullName}`);
    const [token, limit, tokenName] = await Promise.all([
      pub.readContract({ ...box, functionName: "usdc" }),
      pub.readContract({ ...box, functionName: "maxDealTotal" }),
      pub.readContract({ address: usdc, abi: erc20Abi, functionName: "name" }),
    ]);
    if (!isAddressEqual(token, usdc) || tokenName !== network.usdcName) throw new WrongSettings(`the ${name} lockbox doesn't use Circle's test USDC`);
    return { limit };
  }

  /**
   * One transaction at a time, numbered from the chain each time. Counting in memory instead
   * would leave every later transaction stuck behind one that got lost.
   */
  let last: Promise<unknown> = Promise.resolve();
  function relay(to: Address, data: Hex, starts = false): Promise<Sent> {
    const mine = last.then(() => send(to, data, starts));
    last = mine.catch(() => {});
    return mine;
  }

  /** `starts`: this begins something new, so it can wait if fees are high. Steps in a paid deal can't. */
  async function send(to: Address, data: Hex, starts: boolean): Promise<Sent> {
    const tx = await plan(to, data, starts).catch((e) => {
      throw isUnreachable(e) ? new Refused(`${name} can't be reached right now. Nothing was sent. Try again in a few minutes.`) : e;
    });
    // From here on, an error doesn't mean nothing was sent.
    const hash = await submit(tx, 4);
    const receipt = await pub.waitForTransactionReceipt({ hash, timeout: 60_000 });
    if (receipt.status !== "success") throw new Error(`transaction ${hash} failed`);
    return { block: receipt.blockNumber, hash };
  }

  async function plan(to: Address, data: Hex, starts: boolean) {
    await ready();
    let gas: bigint;
    try {
      gas = await pub.estimateGas({ account: relayer.account, to, data });
    } catch (e) {
      // estimateGas doesn't name the contract's error; a plain call does.
      throw await explain(to, data, e);
    }
    if (gas > MAX_GAS) throw new Refused("This wallet needs too much network power to approve. Use a different wallet.");
    gas = (gas * 13n) / 10n;
    // Allow for the fee doubling, so a payment isn't stuck when the network gets busy.
    const [{ baseFeePerGas }, tip, balance] = await Promise.all([
      pub.getBlock(), pub.estimateMaxPriorityFeePerGas(), pub.getBalance({ address: relayer.account.address }),
    ]);
    const price = (baseFeePerGas ?? 0n) + tip;
    if (starts) {
      if (gas * price > network.maxFee) throw new Refused(`Network fees on ${name} are too high right now. Nothing was sent. Try again later.`);
      if (balance < gas * price * RESERVE) {
        console.error(`[mnbr-plugin] ${network.fullName}: the relayer ${relayer.account.address} is running out of ${network.gas.symbol}`);
        throw new Refused(`MNBR can't start new payments on ${name} right now. Nothing was sent. Try again later.`);
      }
    }
    return { to, data, gas, maxFeePerGas: price + (baseFeePerGas ?? 0n), maxPriorityFeePerGas: tip };
  }

  async function submit(tx: Awaited<ReturnType<typeof plan>>, triesLeft: number): Promise<Hex> {
    const nonce = await pub.getTransactionCount({ address: relayer.account.address, blockTag: "pending" });
    try {
      return await relayer.sendTransaction({ ...tx, nonce });
    } catch (e) {
      // A node that lags behind gave an old number, so nothing was sent. Ask again.
      if (!triesLeft || !(e instanceof BaseError && e.walk((x) => x instanceof NonceTooLowError))) throw e;
      await new Promise((r) => setTimeout(r, 1000));
      return submit(tx, triesLeft - 1);
    }
  }

  async function explain(to: Address, data: Hex, original: unknown): Promise<unknown> {
    if (!isAddressEqual(to, c.lockbox)) return original;
    try {
      await pub.call({ account: relayer.account, to, data });
    } catch (e) {
      const raw = e instanceof BaseError ? (e.walk((x) => typeof (x as { data?: unknown }).data === "string") as { data?: Hex } | null)?.data : undefined;
      if (raw) {
        const error = new ContractFunctionRevertedError({ abi: DealLockboxAbi, data: raw, functionName: "settle" }).data?.errorName;
        if (error && REASONS[error]) return new Refused(REASONS[error]);
      }
    }
    return original;
  }

  const dealAt = async (dealId: Hex, blockTag: "latest" | "finalized"): Promise<OnChainDeal> => {
    const r = await pub.readContract({ ...box, functionName: "getDeal", args: [dealId], blockTag });
    return { state: LOCKBOX_STATES[r.state]!, deadline: new Date(Number(r.deadline) * 1000) };
  };

  return {
    network, ready, lockbox: c.lockbox, treasury: c.treasury, arbitrator: c.arbitrator,

    /** Wallets that can't be a buyer or a traveler. */
    isReserved: (a: Address) => roles.some((r) => isAddressEqual(r, a)),

    balance: async (a: Address) => {
      await ready();
      return pub.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [a] });
    },
    /** A contract wallet lives here. An upgraded ordinary address (EIP-7702) works everywhere, so it doesn't count. */
    hasContractWallet: async (a: Address) => {
      const code = await pub.getCode({ address: a });
      return Boolean(code && !code.startsWith("0xef0100"));
    },
    /**
     * An ordinary address that Coinbase upgraded on Base (EIP-7702) needs the same upgrade here
     * before it can sign. "fee": Coinbase will charge for it and the wallet can't cover that.
     * "unsupported": Coinbase can't do it here. We can't see every such wallet, so null means
     * "nothing that we know of".
     */
    async walletSetup(a: Address): Promise<"fee" | "unsupported" | null> {
      try {
        const [here, coins] = await Promise.all([pub.getCode({ address: a }), pub.getBalance({ address: a })]);
        if (here || (network.coinbaseUpgrade && coins >= SETUP_ETH)) return null;
        if (!(await home.getCode({ address: a }))?.startsWith("0xef0100")) return null;
        return network.coinbaseUpgrade ? "fee" : "unsupported";
      } catch {
        return null; // Only a hint. Never hold up a deal for it.
      }
    },
    now: async () => (await pub.getBlock()).timestamp,

    /**
     * The deal as it stands, and as it stood at the last block that can't be undone.
     * `after`: a block this read must include, since public nodes can lag behind each other.
     */
    async read(dealId: Hex, after?: bigint): Promise<{ latest: OnChainDeal; final: OnChainDeal; finalTime: Date }> {
      await ready();
      for (let i = 0; after && i < 10 && (await pub.getBlockNumber({ cacheTime: 0 })) < after; i++) {
        await new Promise((r) => setTimeout(r, 500));
      }
      // The time is read first: the deal read after it is at least that fresh.
      const { timestamp } = await pub.getBlock({ blockTag: "finalized" });
      const [final, latest] = await Promise.all([dealAt(dealId, "finalized"), dealAt(dealId, "latest")]);
      return { latest, final, finalTime: new Date(Number(timestamp) * 1000) };
    },

    /**
     * Check a signature the way the lockbox will, and return the form it accepts. Creates a
     * new Coinbase wallet on this network if that is all that's missing; `mayCreate` can refuse.
     */
    async checkSignature(wallet: Address, hash: Hex, signature: Hex, mayCreate: () => Promise<void>): Promise<Hex> {
      await ready();
      // A network fault throws, so it is never mistaken for a wrong signature.
      const valid = await pub.verifyHash({ address: wallet, hash, signature });
      if (!valid) throw new Refused(REASONS.BadSignature!);
      const wrapped = parseErc6492Signature(signature);
      if (!wrapped.address) return signature;
      if (!(await pub.getCode({ address: wallet }))) {
        if (!WALLET_FACTORIES.some((f) => isAddressEqual(f, wrapped.address!))) {
          throw new Refused(`This wallet isn't set up on ${network.fullName} yet. Use it there once, or pick a different wallet or network.`);
        }
        await mayCreate();
        const { block } = await relay(wrapped.address, wrapped.data!, true);
        if (!(await pub.getCode({ address: wallet, blockNumber: block }))) throw new Refused("This wallet couldn't be set up. Use a different wallet.");
      }
      return wrapped.signature;
    },

    fund: (a: { deal: LockboxDeal; travelerSignature: Hex; validBefore: bigint; paymentSignature: Hex }) =>
      relay(c.lockbox, encodeFunctionData({
        abi: DealLockboxAbi, functionName: "fundWithAuthorization",
        args: [a.deal, a.travelerSignature, 0n, a.validBefore, a.paymentSignature],
      }), true),
    act: (dealId: Hex, action: number, expiresAt: bigint, signature: Hex) =>
      relay(c.lockbox, encodeFunctionData({ abi: DealLockboxAbi, functionName: "actWithSignature", args: [dealId, action, expiresAt, signature] })),
    settle: (dealId: Hex) => relay(c.lockbox, encodeFunctionData({ abi: DealLockboxAbi, functionName: "settle", args: [dealId] })),
  };
}
