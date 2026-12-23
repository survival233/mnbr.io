/** Starts the real service and checks who may call it. The jobs themselves are tested in apps/api. */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { afterEach, expect, it } from "vitest";

const BASE = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none",
  RPC_URL: "http://127.0.0.1:1",
  HANDOVER_ESCROW_ADDRESS: "0x000000000000000000000000000000000000dEaD",
  // Anvil's public dev key.
  ATTESTOR_PRIVATE_KEY: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
};
const SIGNED = { INNGEST_SIGNING_KEY: `signkey-test-${"ab".repeat(32)}`, INNGEST_EVENT_KEY: "test" };

let child: ChildProcess | undefined;
afterEach(() => void child?.kill("SIGKILL"));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/** Resolves with the base URL once ready, or rejects with the output if it exits. */
async function start(env: Record<string, string>): Promise<string> {
  const port = await freePort();
  const proc = spawn(process.execPath, ["--import", "tsx", "src/main.mts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...BASE, PORT: String(port), ...env } as NodeJS.ProcessEnv,
  });
  child = proc;
  let output = "";
  return new Promise((resolve, reject) => {
    const onData = (d: Buffer) => {
      output += d;
      if (output.includes("jobs ready")) resolve(`http://127.0.0.1:${port}`);
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("exit", () => reject(new Error(output)));
  });
}

it("runs only signed requests, and serves nothing else", async () => {
  const url = await start(SIGNED);
  expect((await fetch(`${url}/health`)).status).toBe(200);
  expect((await fetch(`${url}/anything`)).status).toBe(404);
  const run = (headers: Record<string, string>) =>
    fetch(`${url}/api/inngest?fnId=manebra-escrow-release&stepId=step`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ event: { data: { bidId: "x", notBefore: 0 } }, events: [], steps: {}, ctx: {} }),
    });
  expect((await run({})).status).toBe(401);
  expect((await run({ "x-inngest-signature": `t=${Math.floor(Date.now() / 1000)}&s=${"0".repeat(64)}` })).status).toBe(401);
}, 30_000);

it("lists every job in local dev mode", async () => {
  const url = await start({ INNGEST_DEV: "1" });
  expect(await (await fetch(`${url}/api/inngest`)).json()).toMatchObject({ function_count: 9, mode: "dev" });
}, 30_000);

it.each([
  ["no signing key", { INNGEST_EVENT_KEY: "test" }, /INNGEST_SIGNING_KEY is required/],
  ["no event key", { INNGEST_SIGNING_KEY: SIGNED.INNGEST_SIGNING_KEY }, /INNGEST_EVENT_KEY is required/],
  ["signatures turned off on Render", { ...SIGNED, INNGEST_DEV: "1", RENDER: "true" }, /turns off request signatures/],
  ["a bad escrow address", { ...SIGNED, HANDOVER_ESCROW_ADDRESS: "nope" }, /invalid EVM address/],
])("refuses to start with %s", async (_name, env, message) => {
  await expect(start(env as Record<string, string>)).rejects.toThrow(message);
}, 30_000);
