// When the root may send an automatic or coordinator-requested lane refill (SEAMS.md).
export const REFILL_COOLDOWN_MS = 15 * 60_000;
export const REFILL_IDLE_LIMIT = 3;

export type RefillInput = {
  /** A fresh coordinator kick. */
  manual: boolean;
  /** Unknown counts allow only an explicit queue check. */
  freeSlots: number | null;
  runnable: number | null;
  now: number;
  lastRefill: number;
  /** Automatic refills sent in a row with no lane started since the first of them. */
  idleNudges: number;
};

export function refillAllowed({ manual, freeSlots, runnable, now, lastRefill, idleNudges }: RefillInput): boolean {
  if (freeSlots === 0 || runnable === 0) return false;
  if (manual) return true;
  return freeSlots !== null && runnable !== null && now - lastRefill >= REFILL_COOLDOWN_MS && idleNudges < REFILL_IDLE_LIMIT;
}
