/**
 * The deal page: shows the terms, connects a wallet the person already has, and asks it to
 * approve. Keys never reach this page; the wallet shows its own confirmation.
 */
type Provider = { request(a: { method: string; params?: unknown[] }): Promise<any> };
type Wallet = { name: string; icon?: string; get: () => Promise<Provider> };
type Step = "accept" | "pay" | "confirm" | "report" | "claim" | "cancel";
type View = {
  role: "buyer" | "traveler"; other: string; state: string; item: string; link: string | null; from: string; to: string; departs: string; deliverBy: string;
  itemPrice: string; travelerFee: string; mnbrFee: string; total: string; travelerReceives: string;
  wallet: string | null; canChangeWallet: boolean; otherConnected: boolean; short: string | null; deadline: string | null; steps: Step[]; setupEth: boolean;
  agreement: string | null; dealId: string | null; lockbox: string; explorer: string; network: string; chainId: number;
};

const root = document.getElementById("deal")!;
const api = `/api${location.pathname}`;
let view: View;
let busy = "";
let problem = "";
let choosing = false;
/** The wallet picked on this page load. */
let provider: Provider | null = null;

async function call<T>(path: string, body?: object): Promise<T> {
  const res = await fetch(api + path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({ error: "MNBR can't be reached. Try again." }));
  if (res.status === 401) location.reload();
  if (!res.ok) throw new Error(data.error ?? "Something went wrong. Try again.");
  return data;
}

// ── wallets ──────────────────────────────────────────────────────────────────
const wallets = new Map<string, Wallet>();
/** Loaded before it's needed: browsers block a wallet window that opens long after the click. */
let kit: Promise<typeof import("@base-org/account")> | undefined;
const loadKit = () => (kit ??= import("@base-org/account").catch((e) => { kit = undefined; throw e; }));
wallets.set("coinbase", {
  name: "Coinbase Wallet",
  get: async () => {
    const { createBaseAccountSDK } = await loadKit();
    return createBaseAccountSDK({ appName: "MNBR", appChainIds: [view.chainId], preference: { telemetry: false } }).getProvider() as Provider;
  },
});
// Wallets installed in this browser announce themselves (EIP-6963).
window.addEventListener("eip6963:announceProvider", (e) => {
  const { info, provider: p } = (e as CustomEvent).detail ?? {};
  if (!info?.uuid || !p) return;
  const icon = typeof info.icon === "string" && info.icon.startsWith("data:image/") ? info.icon : undefined;
  wallets.set(String(info.rdns ?? info.uuid), { name: String(info.name).slice(0, 40), icon, get: async () => p });
  render();
});
window.dispatchEvent(new Event("eip6963:requestProvider"));

const same = (a?: string | null, b?: string | null) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

async function useNetwork(p: Provider) {
  const chainId = `0x${view.chainId.toString(16)}`;
  if (Number(await p.request({ method: "eth_chainId" })) === view.chainId) return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (e: any) {
    if (e?.code === 4001) throw e;
    await p.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId, chainName: "Base Sepolia", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: ["https://sepolia.base.org"], blockExplorerUrls: [view.explorer] }],
    });
  }
}

/** Connect, and remember which address will be used for this deal. */
async function connect(w: Wallet) {
  const p = await w.get();
  const [address] = (await p.request({ method: "eth_requestAccounts" })) as string[];
  if (!address) throw new Error("That wallet didn't share an address.");
  provider = p;
  if (same(address, view.wallet)) return;
  if (!view.canChangeWallet) throw new Error(`This deal uses ${short(view.wallet!)}. Switch to that account in your wallet, then try again.`);
  await call("/wallet", { address });
}

async function approve(step: Step) {
  const accounts = provider ? ((await provider.request({ method: "eth_accounts" }).catch(() => [])) as string[]) : [];
  if (!accounts.some((a) => same(a, view.wallet))) {
    provider = null;
    choosing = true;
    throw new Error(`Connect ${short(view.wallet!)} again to continue.`);
  }
  const ask = await call<{ wallet: string; dealId: string; until: string; typedData: string }>("/prepare", { step });
  if (ask.dealId !== view.dealId) {
    await load();
    throw new Error("The deal was updated. Check it, then try again.");
  }
  await useNetwork(provider!);
  say("Check the request in your wallet… If it asks you to add ETH, close it and don't buy any. This page shows how to get it free.");
  const signature = await provider!.request({ method: "eth_signTypedData_v4", params: [ask.wallet, ask.typedData] });
  say(step === "accept" ? "Saving your approval…" : "Sending it to the lockbox. This can take a minute…");
  await call("/submit", { step, dealId: ask.dealId, until: ask.until, signature });
}

// ── the page ─────────────────────────────────────────────────────────────────
function el(tag: string, props: Record<string, unknown> = {}, ...children: (Node | string | null | false | undefined)[]) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) if (v !== undefined && v !== false) k in n ? ((n as any)[k] = v) : n.setAttribute(k, String(v));
  n.append(...(children.filter(Boolean) as (Node | string)[]));
  return n;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

function explain(v: View): [string, string] {
  const buyer = v.role === "buyer";
  const other = v.other;
  switch (v.state) {
    case "wallets":
      return v.wallet
        ? [`Waiting for ${other}`, `Your wallet is connected. ${other} needs to connect theirs.`]
        : ["Connect your wallet", buyer ? "Use a wallet you already have. You'll pay from it, and any refund goes back to it." : "Use a wallet you already have. You'll be paid into it."];
    case "traveler":
      return buyer ? [`Waiting for ${other}`, `${other} needs to approve the deal. Then you can pay.`]
        : ["Approve this deal", "Your wallet will ask you to sign. It costs nothing and moves no money."];
    case "buyer":
      if (!buyer) return [`Waiting for ${other}`, `${other} needs to pay. Don't buy the item yet.`];
      return v.short ? [`Add ${v.short} in test USDC`, "Send it to your wallet on Base Sepolia, then reload this page. It's free from faucet.circle.com. Never send real money."]
        : ["Pay into the lockbox", `Your wallet will ask you to sign a payment of ${v.total}. The money stays locked until the item is delivered.`];
    case "sending":
      return ["Payment on its way", buyer ? "This usually takes a few seconds. Don't pay again." : "Don't buy the item yet."];
    case "funded":
      return buyer ? ["Your money is locked", `Confirm only after you have the item. If ${other} never says it was delivered, you're refunded after ${when(v.deadline)}.`]
        : ["The money is locked. You can buy the item", `From ${v.deliverBy} you can say it was delivered, until ${when(v.deadline)}. After that ${other} is refunded.`];
    case "claimed":
      return buyer ? [`${other} says it was delivered`, `Confirm it, or report a problem before ${when(v.deadline)}. If you do nothing, ${other} is paid.`]
        : [`Waiting for ${other}`, `If ${other} says nothing by ${when(v.deadline)}, you're paid.`];
    case "confirmed":
      return buyer ? ["Delivery confirmed", `${other} is paid after ${when(v.deadline)}. You can still report a problem until then.`]
        : [`${other} confirmed delivery`, `You're paid after ${when(v.deadline)} unless ${other} reports a problem.`];
    case "disputed":
      return ["The arbitrator is deciding", `They have until ${when(v.deadline)}. In this test, MNBR's own test key is the arbitrator.`];
    case "paid":
      return ["Finished", buyer ? `${other} was paid.` : `${v.travelerReceives} was sent to your wallet.`];
    case "refunded":
      return ["Refunded", buyer ? `${v.total} went back to your wallet.` : `${other} got the money back.`];
    default:
      return ["", ""];
  }
}

const LABEL: Record<Step, (v: View) => string> = {
  accept: () => "Approve in my wallet", pay: (v) => `Pay ${v.total}`, confirm: () => "I have the item",
  report: () => "Report a problem", claim: () => "I delivered it", cancel: () => "Cancel and refund",
};
const SURE: Partial<Record<Step, (v: View) => string>> = {
  confirm: (v) => `Do you have the item, and is it right? ${v.other} will be paid after 48 hours unless you report a problem.`,
  cancel: (v) => `Cancel this deal? ${v.other} gets all the money back and you won't be paid.`,
  report: () => "Report a problem? The arbitrator will decide who gets the money. You can't undo this.",
};

const freeEth = (v: View) => [
  el("p", {}, "Get it free: open ", el("a", { href: "https://portal.cdp.coinbase.com/onchain-tools/faucet", target: "_blank", rel: "noopener noreferrer" }, "Coinbase's faucet"),
    ", choose Base Sepolia and ETH, and paste your wallet address:"),
  el("p", {}, el("code", {}, v.wallet ?? "")),
];

async function run(work: () => Promise<void>) {
  if (busy) return;
  problem = "";
  say("One moment…");
  try {
    await work();
    choosing = false;
  } catch (e: any) {
    problem = e?.code === 4001 ? "You closed the request in your wallet. Nothing happened." : String(e?.message ?? "That didn't work. Try again.").slice(0, 300);
  }
  await load().catch((e) => (problem ||= e.message));
  say("");
}

function say(text: string) {
  busy = text;
  render();
}

function render() {
  if (!view) return;
  const v = view;
  const [title, detail] = explain(v);
  const row = (k: string, val: string, cls = "") => [el("dt", { className: cls }, k), el("dd", { className: cls }, val)];
  const button = (text: string, onclick: () => void, className = "") => el("button", { type: "button", disabled: Boolean(busy), onclick, className }, text);
  const picker = choosing || (!v.wallet && v.canChangeWallet);
  if (picker) loadKit().catch(() => {});
  const steps = v.steps.filter((s) => !(s === "pay" && v.short));

  root.replaceChildren(...([
    el("span", { className: "test" }, "Test money only"),
    el("h1", {}, v.item),
    el("p", {}, v.role === "buyer" ? `${v.other} brings it to you.` : `You bring it to ${v.other}.`),
    el("div", { className: "now" }, el("strong", {}, title), el("p", {}, detail)),
    v.setupEth && !picker && el("div", { className: "now", role: "note" },
      el("strong", {}, "Your wallet needs a little test ETH first"),
      el("p", {}, `Coinbase sets up your wallet on ${v.network} once, and charges it a tiny fee. Without test ETH it will ask you to top up. Don't buy ETH.`),
      ...freeEth(v)),
    problem && el("p", { className: "bad", role: "alert" }, problem),
    busy && el("p", { role: "status" }, busy),
    ...(picker
      ? [...wallets.values()].map((w) => {
          const b = button("", () => void run(() => connect(w)), "wallet");
          if (w.icon) b.append(el("img", { src: w.icon, alt: "" }));
          b.append(w.name);
          return b;
        })
      : steps.map((s, i) =>
          button(LABEL[s](v), () => {
            const sure = SURE[s]?.(v);
            if (!sure || confirm(sure)) void run(() => approve(s));
          }, i > 0 || s === "cancel" || s === "report" ? "second" : ""))),
    choosing && Boolean(v.wallet) && button("Back", () => { choosing = false; problem = ""; render(); }, "plain"),
    el("h2", {}, "The deal"),
    el("dl", {},
      ...row("Item price", v.itemPrice), ...row("Traveler's fee", v.travelerFee), ...row("MNBR fee", v.mnbrFee), ...row("Shopper pays", v.total, "total"),
      ...(v.role === "traveler" ? row("You receive", v.travelerReceives) : [])),
    el("dl", {}, ...row("Trip", `${v.from} to ${v.to}`), ...row("Leaves", v.departs), ...row("Deliver by", v.deliverBy)),
    v.link && el("p", {}, el("a", { href: v.link, target: "_blank", rel: "noopener noreferrer" }, "See the product")),
    v.wallet && el("p", {}, "Your wallet: ", el("code", {}, v.wallet)),
    v.wallet && v.canChangeWallet && !choosing && button("Use a different wallet", () => { choosing = true; problem = ""; render(); }, "plain"),
    !v.setupEth && v.steps.length > 0 && el("details", {},
      el("summary", {}, "Asked for ETH?"),
      el("p", {}, `Some Coinbase wallets pay a tiny fee once to be set up on ${v.network}. It goes to the network, not to MNBR or ${v.other}. Don't buy ETH for this test.`),
      ...freeEth(v)),
    v.agreement && el("details", {},
      el("summary", {}, "Full agreement"), el("pre", {}, v.agreement),
      el("p", {}, `Lockbox on ${v.network}: `, el("a", { href: `${v.explorer}/address/${v.lockbox}`, target: "_blank", rel: "noopener noreferrer" }, el("code", {}, v.lockbox))),
      el("p", {}, "Deal id: ", el("code", {}, v.dealId ?? ""))),
    button("Sign out", () => void fetch("/signout", { method: "POST" }).then(() => location.reload()), "plain"),
  ].filter(Boolean) as Node[]));
}

async function load() {
  view = await call<View>("");
}

load().then(render, (e) => root.replaceChildren(el("h1", {}, "This deal can't be shown"), el("p", {}, e.message)));
// The other person may act at any time.
setInterval(() => {
  if (busy || choosing || document.visibilityState !== "visible") return;
  const before = JSON.stringify(view);
  // Redrawing would close the agreement while someone reads it, so only do it for news.
  load().then(() => { if (!busy && JSON.stringify(view) !== before) render(); }, () => {});
}, 15_000);
