import { TRPCError } from "@trpc/server";
import {
  DisputeAlreadyResolvedError,
  EscrowNotResumableError,
  EscrowStateError,
  EscrowUnconfirmedError,
} from "@manebra/settlement/server";

/** Translate escrow failures for clients: TIMEOUT means retry, CONFLICT means it cannot succeed. */
export function rethrowEscrowError(e: unknown): never {
  if (e instanceof EscrowUnconfirmedError) {
    throw new TRPCError({ code: "TIMEOUT", message: e.message, cause: e });
  }
  if (
    e instanceof EscrowNotResumableError ||
    e instanceof EscrowStateError ||
    e instanceof DisputeAlreadyResolvedError
  ) {
    throw new TRPCError({ code: "CONFLICT", message: e.message, cause: e });
  }
  throw e;
}
