// Incremental session state for lane-worktrees (SEAMS S9). Writing the whole of the state into the
// session on every change makes the bytes grow with the square of the lanes. The journal appends a
// full copy (the entry shape that has always been written) when nothing is known to be in the session,
// and otherwise only the keys that changed since the last write, as a delta entry of its own type.
// A reader folds the branch in order: a full copy replaces everything, a delta changes keys. A full copy
// is also written whenever the deltas since the last one outgrow it, so the total stays linear in the
// number of changes and a replay never walks more than about one state's worth of deltas.
//
// Nothing here knows what the collections hold; the keys and values are the caller's.

/** Named collections of the state, each key to its value. Values must survive a JSON round trip. */
export type Collections = Record<string, Map<string, unknown>>;

/** The keys that changed in each collection: new or changed values, and removed keys. */
export interface Delta {
  set?: Record<string, [string, unknown][]>;
  del?: Record<string, string[]>;
}

export const STATE_DELTA_CUSTOM_TYPE = "lane-worktrees-state-delta";
export const PATCH_STATE_DELTA_CUSTOM_TYPE = "lane-patches-state-delta";

type Written = Record<string, Map<string, string>>;

export class StateJournal {
  private written: Written | null = null;
  private deltaBytes = 0;

  /** Nothing is known to be in this session branch: the next write is a full copy. Call on session start and after a tree switch. */
  invalidate(): void {
    this.written = null;
  }

  /**
   * Append what changed since the last write, or a full copy. `append(null)` must append the full state;
   * `append(delta)` the delta. No change appends nothing. A throw from `append` propagates and leaves the
   * baseline alone, so the next write still carries this change.
   */
  write(now: Collections, append: (delta: Delta | null) => void): void {
    const next: Written = {};
    let fullBytes = 0;
    for (const [name, items] of Object.entries(now)) {
      const encoded = new Map<string, string>();
      for (const [key, value] of items) {
        const text = JSON.stringify(value);
        encoded.set(key, text);
        fullBytes += key.length + text.length;
      }
      next[name] = encoded;
    }
    const base = this.written;
    let delta: Delta | null = null;
    let bytes = 0;
    if (base) {
      const set: Record<string, [string, unknown][]> = {};
      const del: Record<string, string[]> = {};
      for (const [name, encoded] of Object.entries(next)) {
        const before = base[name] ?? new Map<string, string>();
        for (const [key, text] of encoded) {
          if (before.get(key) === text) continue;
          (set[name] ??= []).push([key, JSON.parse(text)]);
          bytes += key.length + text.length;
        }
        for (const key of before.keys()) {
          if (encoded.has(key)) continue;
          (del[name] ??= []).push(key);
          bytes += key.length;
        }
      }
      if (!Object.keys(set).length && !Object.keys(del).length) return;
      delta = { ...(Object.keys(set).length ? { set } : {}), ...(Object.keys(del).length ? { del } : {}) };
      if (this.deltaBytes + bytes > fullBytes) delta = null;
    }
    append(delta);
    this.written = next;
    this.deltaBytes = delta ? this.deltaBytes + bytes : 0;
  }
}

/** Apply one delta entry's data to collections being rebuilt. Unknown collections and malformed parts are skipped. */
export function applyDelta(into: Collections, data: unknown): void {
  const delta = data as Delta | null | undefined;
  for (const [name, pairs] of Object.entries(delta?.set ?? {})) {
    if (!into[name] || !Array.isArray(pairs)) continue;
    for (const pair of pairs) if (Array.isArray(pair) && typeof pair[0] === "string") into[name].set(pair[0], pair[1]);
  }
  for (const [name, keys] of Object.entries(delta?.del ?? {})) {
    if (!into[name] || !Array.isArray(keys)) continue;
    for (const key of keys) into[name].delete(key);
  }
}
