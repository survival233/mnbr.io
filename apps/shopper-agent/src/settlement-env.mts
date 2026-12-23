/** Settings for paying through the real escrow, from the host or apps/api/.env. */
import { readFileSync } from "node:fs";

export function settlementEnabled(): boolean {
  return process.env.SETTLEMENT_ENABLED === "1" || process.env.SETTLEMENT_ENABLED === "true";
}

const REQUIRED = ["DATABASE_URL", "RPC_URL", "HANDOVER_ESCROW_ADDRESS", "USDC_ADDRESS", "ATTESTOR_PRIVATE_KEY", "OPERATOR_PRIVATE_KEY", "HANDOVER_CODE_SECRET"];

export function loadSettlementEnv(): void {
  try {
    for (const line of readFileSync(new URL("../../api/.env", import.meta.url), "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m && !process.env[m[1]!]) process.env[m[1]!] = m[2]!.trim();
    }
  } catch {
    /* hosted: settings come from the environment */
  }
  process.env.DIRECT_URL ??= process.env.DATABASE_URL;
  process.env.CHAIN_ENV ??= "testnet";
  const required = process.env.WALLET_PROVIDER === "cdp" ? REQUIRED : [...REQUIRED, "LOCAL_WALLET_SEED"];
  const missing = required.filter((k) => !process.env[k]?.trim());
  if (missing.length) throw new Error(`SETTLEMENT_ENABLED=1 needs ${missing.join(", ")}`);
}
