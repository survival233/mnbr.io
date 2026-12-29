/** The sign-in pages. Plain HTML, no scripts, and nothing loaded from elsewhere. */
import type { Response } from "express";
import type { PluginSignIn } from "@manebra/db";
import { isWebSignIn } from "./auth";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Where the person is sent back to. Unlike its name, an assistant can't fake this. */
function destination(redirectUri: string): string {
  const u = new URL(redirectUri);
  return u.host ? u.host : `the ${u.protocol.slice(0, -1)} app`;
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f5f2;--card:#fff;--ink:#1c1b19;--soft:#65625b;--line:#d9d6ce;--go:#14532d;--bad:#b42318}
@media(prefers-color-scheme:dark){:root{--bg:#161513;--card:#201f1c;--ink:#f3f1ec;--soft:#aaa69c;--line:#3b3933;--go:#2f8f57;--bad:#ff8a7a}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{width:100%;max-width:400px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}
h1{font-size:22px;line-height:1.25;margin:0 0 8px}p{margin:0 0 16px;color:var(--soft)}b{color:var(--ink);overflow-wrap:anywhere}
label{display:block;font-weight:600;margin:0 0 6px}input{width:100%;font:inherit;padding:11px 12px;margin:0 0 16px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit}
input:focus-visible,button:focus-visible{outline:3px solid var(--go);outline-offset:2px}
button{width:100%;font:inherit;font-weight:600;padding:12px;border:0;border-radius:8px;background:var(--go);color:#fff;cursor:pointer}
button.plain{background:none;color:var(--soft);margin-top:8px;font-weight:400}.bad{color:var(--bad)}small{color:var(--soft)}`;

function send(res: Response, status: number, title: string, body: string, redirectUri?: string) {
  // Browsers also apply form-action to where a form's reply redirects.
  const back = redirectUri ? new URL(redirectUri) : null;
  const target = back ? (back.host && /^https?:$/.test(back.protocol) ? back.origin : back.protocol) : "";
  res.status(status).set({
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
    "x-frame-options": "DENY", "x-content-type-options": "nosniff",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${target}; frame-ancestors 'none'; base-uri 'none'`,
  }).send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · MNBR</title><style>${STYLE}</style><main>${body}</main></html>`);
}

const problem = (text?: string) => (text ? `<p class="bad" role="alert">${esc(text)}</p>` : "");
const flow = (s: PluginSignIn) => `<input type="hidden" name="flow" value="${s.id}">`;
const cancelForm = (s: PluginSignIn) => `<form method="post" action="/signin/cancel">${flow(s)}<button class="plain">Cancel</button></form>`;

export function emailPage(res: Response, s: PluginSignIn, client: OAuthClientInformationFull | null, error?: string) {
  if (!client) {
    return send(res, error ? 400 : 200, "Sign in", `<h1>Sign in to MNBR</h1>
<p>Use the email you connected your assistant with.</p>
${problem(error)}<form method="post" action="/signin/email">${flow(s)}
<label for="email">Your email</label><input id="email" name="email" type="email" autocomplete="email" maxlength="254" required autofocus>
<button>Email me a code</button></form>`);
  }
  const name = (client.client_name ?? "").trim().slice(0, 60);
  send(res, error ? 400 : 200, "Connect", `<h1>Connect MNBR to your assistant</h1>
<p>${name ? `An app calling itself <b>${esc(name)}</b>` : "An app"} at <b>${esc(destination(s.redirectUri))}</b> wants to use MNBR for you. Continue only if you started this.</p>
${problem(error)}<form method="post" action="/signin/email">${flow(s)}
<label for="email">Your email</label><input id="email" name="email" type="email" autocomplete="email" maxlength="254" required autofocus>
<button>Email me a code</button></form>${cancelForm(s)}`, s.redirectUri);
}

export function codePage(res: Response, s: PluginSignIn, email: string, error?: string) {
  const resend = `<form method="post" action="/signin/email">${flow(s)}<input type="hidden" name="email" value="${esc(email)}"><button class="plain">Send a new code</button></form>`;
  if (isWebSignIn(s)) {
    return send(res, error ? 400 : 200, "Enter your code", `<h1>Enter your code</h1>
<p>We sent a 6-digit code to <b>${esc(email)}</b>. It works for 10 minutes.</p>
${problem(error)}<form method="post" action="/signin/code">${flow(s)}
<label for="code">Code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required autofocus>
<button>Sign in</button></form>${resend}`);
  }
  send(res, error ? 400 : 200, "Enter your code", `<h1>Enter your code</h1>
<p>We sent a 6-digit code to <b>${esc(email)}</b>. It works for 10 minutes.</p>
${problem(error)}<form method="post" action="/signin/code">${flow(s)}
<label for="code">Code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required autofocus>
<label for="name">First name</label><input id="name" name="name" autocomplete="given-name" maxlength="40" required>
<p><b>${esc(destination(s.redirectUri))}</b> will be able to see and add your trips and requests, and make or accept offers for you. It can't move money. Other people see only your first name.</p>
<button>Allow and connect</button></form>
${resend}${cancelForm(s)}`, s.redirectUri);
}

export const messagePage = (res: Response, status: number, title: string, text: string) =>
  send(res, status, title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);

/** For someone whose browser isn't signed in, such as the one inside a wallet app. */
export const linkPage = (res: Response, text: string, error?: string, status = error ? 400 : 401) =>
  send(res, status, "Open your private link", `<h1>Open your private link</h1><p>${esc(text)}</p>
${problem(error)}<form method="post" action="/open">
<label for="link">Your private link</label><input id="link" name="link" type="text" inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="500" placeholder="Paste it here" required>
<button>Open my deal</button></form>`);

/**
 * The deal page. Its script talks to the person's own wallet, so unlike the sign-in pages it
 * may load our own script and reach Coinbase's wallet service. Nothing else.
 */
export function dealPage(res: Response) {
  res.set({
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer",
    "x-frame-options": "DENY", "x-content-type-options": "nosniff",
    // The Coinbase wallet opens in its own window and must be able to answer this one.
    "cross-origin-opener-policy": "same-origin-allow-popups",
    "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'self' https://rpc.wallet.coinbase.com https://keys.coinbase.com; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  }).send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your deal · MNBR</title><style>${STYLE}${DEAL_STYLE}</style><main id="deal" aria-live="polite"><p>Loading your deal…</p></main><script type="module" src="/assets/deal.js"></script></html>`);
}

const DEAL_STYLE = `
main{max-width:460px}h2{font-size:16px;margin:24px 0 8px}dl{margin:0 0 16px;display:grid;grid-template-columns:1fr auto;row-gap:6px}dt{color:var(--soft);padding-right:16px}dd{margin:0;text-align:right;overflow-wrap:anywhere}
.total{font-weight:700;color:var(--ink);border-top:1px solid var(--line);padding-top:8px}.test{display:inline-block;font-size:13px;border:1px solid var(--line);border-radius:99px;padding:2px 10px;margin:0 0 14px;color:var(--soft)}
.now{border:1px solid var(--line);border-radius:10px;padding:16px;margin:0 0 16px}.now p:last-child{margin:0}fieldset{border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:0 0 16px}fieldset label{display:block;padding:6px 0;margin:0;cursor:pointer}fieldset input{display:inline;width:auto;margin:0 6px 0 0}fieldset small{color:var(--soft)}.now ol{margin:0 0 12px;padding-left:20px;color:var(--soft)}.now li{margin:0 0 6px}button.wallet+.now{margin-top:8px}.now+button{margin-top:0}.now strong{display:block;margin:0 0 4px}
button+button{margin-top:8px}button.second{background:none;color:var(--ink);border:1px solid var(--line)}button:disabled{opacity:.55;cursor:default}
button.wallet{display:flex;align-items:center;gap:10px;background:none;color:var(--ink);border:1px solid var(--line);text-align:left}button.wallet img{width:24px;height:24px;border-radius:6px}
details{border-top:1px solid var(--line);padding:12px 0 0;margin-top:20px}summary{cursor:pointer;color:var(--soft)}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.5 ui-monospace,monospace}code{font:13px ui-monospace,monospace;overflow-wrap:anywhere}a{color:inherit}`;
