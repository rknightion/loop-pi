// When the root may send an automatic or coordinator-requested lane refill (SEAMS.md).
export const REFILL_COOLDOWN_MS = 15 * 60_000;
export const REFILL_IDLE_LIMIT = 3;

export type RefillInput = {
  /** A fresh coordinator kick. */
  manual: boolean;
  /** Lanes still needed to reach the target minimum. */
  deficit: number;
  now: number;
  lastRefill: number;
  /** Automatic refills sent in a row with no lane started since the first of them. */
  idleNudges: number;
};

/** A kick always passes. Otherwise a deficit, the cooldown and the idle limit must all allow it. */
export function refillAllowed({ manual, deficit, now, lastRefill, idleNudges }: RefillInput): boolean {
  if (manual) return true;
  return deficit > 0 && now - lastRefill >= REFILL_COOLDOWN_MS && idleNudges < REFILL_IDLE_LIMIT;
}
