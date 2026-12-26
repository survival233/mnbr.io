/** The sign-in pages. Plain HTML, no scripts, and nothing loaded from elsewhere. */
import type { Response } from "express";
import type { PluginSignIn } from "@manebra/db";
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

export function emailPage(res: Response, s: PluginSignIn, client: OAuthClientInformationFull, error?: string) {
  const name = (client.client_name ?? "").trim().slice(0, 60);
  send(res, error ? 400 : 200, "Connect", `<h1>Connect MNBR to your assistant</h1>
<p>${name ? `An app calling itself <b>${esc(name)}</b>` : "An app"} at <b>${esc(destination(s.redirectUri))}</b> wants to use MNBR for you. Continue only if you started this.</p>
${problem(error)}<form method="post" action="/signin/email">${flow(s)}
<label for="email">Your email</label><input id="email" name="email" type="email" autocomplete="email" maxlength="254" required autofocus>
<button>Email me a code</button></form>${cancelForm(s)}`, s.redirectUri);
}

export function codePage(res: Response, s: PluginSignIn, email: string, error?: string) {
  send(res, error ? 400 : 200, "Enter your code", `<h1>Enter your code</h1>
<p>We sent a 6-digit code to <b>${esc(email)}</b>. It works for 10 minutes.</p>
${problem(error)}<form method="post" action="/signin/code">${flow(s)}
<label for="code">Code</label><input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="7" required autofocus>
<label for="name">First name</label><input id="name" name="name" autocomplete="given-name" maxlength="40" required>
<p><b>${esc(destination(s.redirectUri))}</b> will be able to see and add your trips and requests, and make or accept offers for you. It can't move money. Other people see only your first name.</p>
<button>Allow and connect</button></form>
<form method="post" action="/signin/email">${flow(s)}<input type="hidden" name="email" value="${esc(email)}"><button class="plain">Send a new code</button></form>${cancelForm(s)}`, s.redirectUri);
}

export const messagePage = (res: Response, status: number, title: string, text: string) =>
  send(res, status, title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`);
