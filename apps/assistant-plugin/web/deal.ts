/**
 * The deal page: shows the terms, connects a wallet the person already has, and asks it to
 * approve. Keys never reach this page; the wallet shows its own confirmation.
 */
import type { DealView, Step } from "../src/payments/deals";

type Provider = { request(a: { method: string; params?: unknown[] }): Promise<any> };
type Wallet = { name: string; icon?: string; get: () => Promise<Provider> };
type View = DealView;

const root = document.getElementById("deal")!;
const api = `/api${location.pathname}`;
let view: View;
let busy = "";
let problem = "";
let choosing = false;
/** Networks ticked but not saved yet. */
let ticked: Set<string> | null = null;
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
    return createBaseAccountSDK({ appName: "MNBR", appChainIds: chainIds(), preference: { telemetry: false } }).getProvider() as Provider;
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
// Some wallet apps' own browsers only offer the older way in.
const older = () => {
  const p = (window as { ethereum?: Provider }).ethereum;
  if (wallets.size > 1 || typeof p?.request !== "function") return;
  wallets.set("older", { name: "The wallet in this browser", get: async () => p });
  render();
};
setTimeout(older, 500);
window.addEventListener("ethereum#initialized", () => setTimeout(older, 500), { once: true });

const onPhone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
/** Wallets already in this browser come first, because they work without leaving the page. */
const installed = () => [...wallets].filter(([key]) => key !== "coinbase").map(([, w]) => w);
const hasMetaMask = () => [...wallets.keys()].some((key) => key.startsWith("io.metamask"));
/** Which "how do I use this wallet" steps are open. */
let help: "" | "metamask" | "other" = "";

/** Every network on offer, with this deal's own first. */
const chainIds = () => [...new Set([...(view.network ? [view.network.chainId] : []), ...view.choices.map((c) => c.chainId)])];
/** Base unless they said otherwise. */
const ticks = () => (ticked ??= new Set(view.myNetworks.length ? view.myNetworks : view.choices.slice(0, 1).map((c) => c.key)));

const same = (a?: string | null, b?: string | null) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

async function useNetwork(p: Provider) {
  const n = view.network!;
  const chainId = `0x${n.chainId.toString(16)}`;
  if (Number(await p.request({ method: "eth_chainId" })) === n.chainId) return;
  try {
    await p.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (e: any) {
    if (e?.code === 4001) throw e;
    await p.request({
      method: "wallet_addEthereumChain",
      params: [{ chainId, chainName: n.fullName, nativeCurrency: n.coin, rpcUrls: [n.rpc], blockExplorerUrls: [n.explorer] }],
    });
  }
}

/** Connect, and remember which address will be used for this deal. */
async function connect(w: Wallet) {
  const p = await w.get();
  const [address] = (await p.request({ method: "eth_requestAccounts" })) as string[];
  if (!address) throw new Error("That wallet didn't share an address.");
  provider = p;
  if (!view.canChangeWallet && same(address, view.wallet)) return;
  if (!view.canChangeWallet) throw new Error(`This deal uses ${short(view.wallet!)}. Switch to that account in your wallet, then try again.`);
  await save(address);
}

async function save(address: string) {
  if (!ticks().size) throw new Error("Tick at least one network.");
  await call("/wallet", { address, networks: [...ticks()] });
  ticked = null;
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
  say("Check the request in your wallet… If it asks you to add " + view.network!.faucet.coin + ", close it and don't buy any. This page shows how to get it free.");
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

const list = (names: string[]) => new Intl.ListFormat("en").format(names);
const mine = (v: View) => v.choices.filter((c) => v.myNetworks.includes(c.key)).map((c) => c.name);
/** In deals agreed by text the other person is "your shopper", which can start a sentence. */
const sentences = (t: string) => t.replace(/(^|[.?!] )(your )/g, (_, before) => `${before}Your `);
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

function explain(v: View): [string, string] {
  const buyer = v.role === "buyer";
  const other = v.other;
  switch (v.state) {
    case "wallets":
      if (v.noSharedNetwork) return ["You don't share a network yet", `You can use ${list(mine(v))}. ${other} can use ${list(v.theirNetworks)}. One of you needs to add a network the other has. MNBR doesn't move USDC between networks.`];
      return v.wallet
        ? [`Waiting for ${other}`, `Your wallet is connected. ${other} needs to connect theirs.`]
        : ["Connect your wallet", buyer ? "Use a wallet you already have. You'll pay from it, and any refund goes back to it." : "Use a wallet you already have. You'll be paid into it."];
    case "traveler":
      return buyer ? [`Waiting for ${other}`, `${other} needs to approve the deal. Then you can pay.`]
        : ["Approve this deal", `You'll be paid on ${v.network!.fullName}. Your wallet will ask you to sign. Signing moves no money.`];
    case "buyer":
      if (!buyer) return [`Waiting for ${other}`, `${other} needs to pay. Don't buy the item yet.`];
      return v.short ? [`Add ${v.short} in test USDC`, `Send it to your wallet on ${v.network!.fullName}, then reload this page. USDC on another network doesn't count. It's free from faucet.circle.com. Never send real money.`]
        : ["Pay into the lockbox", `Your wallet will ask you to sign a payment of ${v.total} on ${v.network!.fullName}. The money stays locked until the item is delivered.`];
    case "sending":
      return ["Payment on its way", buyer ? "This usually takes a few seconds. Don't pay again." : "Don't buy the item yet."];
    case "securing":
      return ["Payment received, not final yet", `${v.network!.name} needs ${v.network!.finalAfter} before a payment can't be undone. ${buyer ? "You don't need to do anything." : "Don't buy the item yet."}`];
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
    case "paying":
      return [buyer ? `${other}'s payment was sent` : "Your payment was sent", `${v.network!.name} needs ${v.network!.finalAfter} to make it final.`];
    case "refunding":
      return [buyer ? "Your refund was sent" : `${other}'s refund was sent`, `${v.network!.name} needs ${v.network!.finalAfter} to make it final.`];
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

/** How to use a wallet this browser doesn't have. The private link isn't known here, so it is never sent to a wallet company. */
function walletHelp(which: "metamask" | "other") {
  const metamask = which === "metamask";
  const link = (href: string, text: string) => el("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
  const steps: (Node | string)[][] = onPhone
    ? [
        ["Copy your MNBR link from your chat."],
        metamask ? [link(`https://link.metamask.io/dapp/${location.host}${location.pathname}`, "Open MetaMask"), ". This page opens inside it."] : ["Open your wallet app and find its browser. It may be called Browser, Explore or Discover."],
        [metamask ? "Paste your link there if it asks." : "Paste your link there."],
        [`Choose ${metamask ? "MetaMask" : "your wallet"} on this page.`],
      ]
    : [
        metamask ? ["Add MetaMask to this browser from ", link("https://metamask.io/download", "metamask.io"), "."] : ["Add your wallet to this browser from its official website."],
        ["Reload this page."],
        [`Choose ${metamask ? "MetaMask" : "your wallet"} here.`],
      ];
  return el("div", { className: "now", role: "note" },
    el("strong", {}, metamask ? "Use MetaMask" : "Use another wallet"),
    el("ol", {}, ...steps.map((s) => el("li", {}, ...s))),
    el("p", {}, "Your link is private, so paste it only into your own wallet app or browser. MNBR never asks for your recovery phrase."));
}

const freeCoins = (v: View) => [
  el("p", {}, "Get it free: open ", el("a", { href: v.network!.faucet.url, target: "_blank", rel: "noopener noreferrer" }, v.network!.faucet.name),
    `, choose ${v.network!.faucet.choose}, and paste your wallet address:`),
  el("p", {}, el("code", {}, v.wallet ?? "")),
];

async function run(work: () => Promise<void>) {
  if (busy) return;
  problem = "";
  say("One moment…");
  try {
    await work();
    choosing = false;
    help = "";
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
  const [title, detail] = explain(v).map(sentences) as [string, string];
  const row = (k: string, val: string, cls = "") => [el("dt", { className: cls }, k), el("dd", { className: cls }, val)];
  const button = (text: string, onclick: () => void, className = "") => el("button", { type: "button", disabled: Boolean(busy), onclick, className }, text);
  const picker = choosing || (!v.wallet && v.canChangeWallet);
  if (picker) loadKit().catch(() => {});
  const n = v.network;
  const networks = () => el("fieldset", {},
    el("legend", {}, "Which networks can you use?"),
    el("p", {}, "Tick every one where you can use USDC. The deal is paid on one you both ticked."),
    ...v.choices.map((c) => el("label", {},
      el("input", { type: "checkbox", checked: ticks().has(c.key), disabled: Boolean(busy), onchange: (e: Event) => void ((e.target as HTMLInputElement).checked ? ticks().add(c.key) : ticks().delete(c.key)) }),
      ` ${c.name} `, el("small", {}, `(${c.fullName})`))));
  const steps = v.steps.filter((s) => !(s === "pay" && v.short));

  root.replaceChildren(...([
    el("span", { className: "test" }, "Test money only"),
    el("h1", {}, v.item),
    el("p", {}, sentences(v.role === "buyer" ? `${v.other} brings it to you.` : `You bring it to ${v.other}.`)),
    el("div", { className: "now" }, el("strong", {}, title), el("p", {}, detail)),
    !v.reachable && el("p", { role: "status" }, `${n?.name ?? "The network"} can't be reached right now, so this may be out of date. Money in the lockbox is safe.`),
    n && v.walletSetup === "fee" && !picker && el("div", { className: "now", role: "note" },
      el("strong", {}, `Your wallet needs a little test ${n.faucet.coin} first`),
      el("p", {}, `Coinbase sets up your wallet on ${n.fullName} once, and charges it a tiny fee. Without test ${n.faucet.coin} it will ask you to top up. Don't buy any.`),
      ...freeCoins(v)),
    n && v.walletSetup === "unsupported" && !picker && el("div", { className: "now", role: "note" },
      el("strong", {}, `Your wallet may not work on ${n.fullName}`),
      el("p", {}, "Coinbase may not be able to set up this kind of wallet there. If it refuses, use a different wallet or network. No money will move.")),
    problem && el("p", { className: "bad", role: "alert" }, problem),
    busy && el("p", { role: "status" }, busy),
    picker && v.canChangeWallet && networks(),
    choosing && v.canChangeWallet && Boolean(v.wallet) && button("Save networks", () => void run(() => save(v.wallet!))),
    ...(picker
      ? [
          ...[...installed(), wallets.get("coinbase")!].map((w) => {
            const b = button("", () => void run(() => connect(w)), "wallet");
            if (w.icon) b.append(el("img", { src: w.icon, alt: "" }));
            b.append(w.name);
            return b;
          }),
          ...([["metamask", "MetaMask"], ["other", "Another wallet"]] as const).filter(([key]) => key === "other" || !hasMetaMask()).flatMap(([key, name]) => {
            const b = button(name, () => { help = help === key ? "" : key; render(); }, "wallet");
            b.setAttribute("aria-expanded", String(help === key));
            return help === key ? [b, walletHelp(key)] : [b];
          }),
        ]
      : steps.map((s, i) =>
          button(LABEL[s](v), () => {
            const sure = SURE[s]?.(v);
            if (!sure || confirm(sentences(sure))) void run(() => approve(s));
          }, i > 0 || s === "cancel" || s === "report" ? "second" : ""))),
    choosing && Boolean(v.wallet) && button("Back", () => { choosing = false; ticked = null; problem = ""; help = ""; render(); }, "plain"),
    el("h2", {}, "The deal"),
    n && el("dl", {}, ...row("Network", `${n.fullName} (test)`)),
    n && el("p", {}, `The payment, the payout and any refund all happen on ${n.name}.`),
    el("dl", {},
      ...row("Item price", v.itemPrice), ...row("Traveler's fee", v.travelerFee), ...row("MNBR fee", v.mnbrFee), ...row("Shopper pays", v.total, "total"),
      ...(v.role === "traveler" ? row("You receive", v.travelerReceives) : [])),
    el("p", {}, v.role === "traveler"
      ? "Customs isn't included. You're responsible for any charge at the border, so check the rules before you agree."
      : "Customs isn't included. Your traveler is responsible for any charge at the border."),
    el("dl", {}, ...row("Trip", `${v.from} to ${v.to}`), ...row("Leaves", v.departs), ...row("Deliver by", v.deliverBy)),
    v.link && el("p", {}, el("a", { href: v.link, target: "_blank", rel: "noopener noreferrer" }, "See the product")),
    v.wallet && el("p", {}, "Your wallet: ", el("code", {}, v.wallet)),
    v.wallet && v.canChangeWallet && !choosing && button("Change my wallet or networks", () => { choosing = true; problem = ""; render(); }, "plain"),
    n && !v.walletSetup && v.steps.length > 0 && el("details", {},
      el("summary", {}, `Asked for ${n.faucet.coin}?`),
      el("p", {}, `Some wallets pay a tiny fee once to be set up on ${n.fullName}. It goes to the network, not to MNBR or ${v.other}. Don't buy any for this test.`),
      ...freeCoins(v)),
    n && v.lastTx && el("p", {}, el("a", { href: `${n.explorer}/tx/${v.lastTx}`, target: "_blank", rel: "noopener noreferrer" }, `See the latest step on ${n.explorerName}`)),
    n && v.agreement && el("details", {},
      el("summary", {}, "Full agreement"), el("pre", {}, v.agreement),
      el("p", {}, `Lockbox on ${n.fullName}: `, el("a", { href: `${n.explorer}/address/${v.lockbox}`, target: "_blank", rel: "noopener noreferrer" }, el("code", {}, v.lockbox ?? ""))),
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
