import type { Attempt, FallbackReason } from "./types.js";

/** Thrown when no provider could complete a request. Inspect `attempts` to see why. */
export class NanorouteError extends Error {
  override readonly name = "NanorouteError";
  constructor(
    message: string,
    readonly attempts: Attempt[],
  ) {
    super(message);
  }
}

/** Thrown inside providers/validators to signal a categorized failure. */
export class AttemptError extends Error {
  override readonly name = "AttemptError";
  constructor(
    readonly reason: FallbackReason,
    message: string,
  ) {
    super(message);
  }
}

export function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
