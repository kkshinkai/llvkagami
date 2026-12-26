import { EqualityComparer } from '@llvkagami/incremental-value';
import type { AnyRecord, IdOf } from './record.js';

/**
 * Change-set of added, updated (`[from, to]`), and removed records keyed by record `id`.
 */
export interface RecordsDiff<R extends AnyRecord = AnyRecord> {
  added: Record<IdOf<R>, R>;
  updated: Record<IdOf<R>, [from: R, to: R]>;
  removed: Record<IdOf<R>, R>;
}

/**
 * Options for {@link squashRecordDiffs}.
 */
export interface SquashRecordDiffsOptions<R extends AnyRecord = AnyRecord> {
  /**
   * When `true`, mutates and returns `diffs[0]` in place (copying its `[from, to]` tuples first so
   * shared tuple arrays are not modified) instead of allocating a fresh diff container.
   */
  readonly mutateFirstDiff?: boolean;

  /**
   * Optional record equality comparer used when cancelling `update -> update` or `remove -> add`
   * transitions back to an equal record. Defaults to {@link EqualityComparer.strict}.
   */
  readonly isEqual?: EqualityComparer<R>;
}

/**
 * Allocates a fresh empty {@link RecordsDiff}.
 */
export function createEmptyRecordsDiff<R extends AnyRecord = AnyRecord>(): RecordsDiff<R> {
  return {
    added: {} as Record<IdOf<R>, R>,
    updated: {} as Record<IdOf<R>, [from: R, to: R]>,
    removed: {} as Record<IdOf<R>, R>,
  };
}

/**
 * @internal
 */
export function hasAnyKey(obj: object): boolean {
  for (const _ in obj) {
    return true;
  }
  return false;
}

/**
 * Returns `true` when `diff` contains no added, updated, or removed records.
 */
export function isRecordsDiffEmpty<R extends AnyRecord>(diff: RecordsDiff<R>): boolean {
  return !hasAnyKey(diff.added) && !hasAnyKey(diff.updated) && !hasAnyKey(diff.removed);
}

/**
 * Computes the inverse of `diff` (for undo/rollback replay via `Store.applyDiff`):
 * swaps `added` and `removed`, and reverses every `[from, to]` pair in `updated`.
 *
 * Always returns newly allocated collections and tuples so subsequent in-place squashing cannot
 * mutate `diff`.
 */
export function reverseRecordsDiff<R extends AnyRecord>(diff: RecordsDiff<R>): RecordsDiff<R> {
  const result: RecordsDiff<R> = {
    added: { ...diff.removed },
    removed: { ...diff.added },
    updated: {} as Record<IdOf<R>, [from: R, to: R]>,
  };
  for (const rawId in diff.updated) {
    const id = rawId as IdOf<R>;
    const [from, to] = diff.updated[id];
    result.updated[id] = [to, from];
  }
  return result;
}

/**
 * Combines an ordered sequence of {@link RecordsDiff} objects into a single net diff.
 *
 * Per-record transition rules:
 * - `add -> update`: single `added` entry with the latest `to` value.
 * - `add -> remove`: cancels out completely.
 * - `update -> update`: single `updated` entry `[initialFrom, latestTo]` (or cancels out when
 *   `latestTo` equals `initialFrom`).
 * - `update -> remove`: single `removed` entry carrying `initialFrom`.
 * - `remove -> add`: single `updated` entry `[removedRecord, addedRecord]`, unless the two are
 *   equal according to `options?.isEqual` (defaulting to {@link EqualityComparer.strict}), in which
 *   case both cancel out.
 */
export function squashRecordDiffs<R extends AnyRecord>(
  diffs: readonly RecordsDiff<R>[],
  options?: SquashRecordDiffsOptions<R>
): RecordsDiff<R> {
  const isEqual = options?.isEqual ?? EqualityComparer.strict;
  if (options?.mutateFirstDiff) {
    const first = diffs[0];
    if (first === undefined) {
      return createEmptyRecordsDiff<R>();
    }
    for (const rawId in first.updated) {
      const id = rawId as IdOf<R>;
      const [from, to] = first.updated[id];
      first.updated[id] = [from, to];
    }
    squashRecordDiffsMutable(first, diffs, 1, isEqual);
    return first;
  }

  const result = createEmptyRecordsDiff<R>();
  squashRecordDiffsMutable(result, diffs, 0, isEqual);
  return result;
}

/**
 * Applies `diffs` sequentially onto `target` in place starting at `fromIndex`.
 *
 * `target` must own its `updated` tuples (e.g. initialized via {@link createEmptyRecordsDiff}).
 */
export function squashRecordDiffsMutable<R extends AnyRecord>(
  target: RecordsDiff<R>,
  diffs: readonly RecordsDiff<R>[],
  fromIndex = 0,
  isEqual: EqualityComparer<R> = EqualityComparer.strict
): void {
  squashRecordDiffsMutableImpl(target, diffs, fromIndex, isEqual);
}

/**
 * Applies only records matching `type` from `diffs` onto `target` in place, returning a non-zero
 * count of applied operations when at least one record of `type` affected `target`.
 *
 * @internal
 */
export function squashRecordDiffsMutableByType<R extends AnyRecord, S extends R>(
  target: RecordsDiff<S>,
  diffs: readonly RecordsDiff<R>[],
  type: S['type'],
  isEqual: EqualityComparer<S> = EqualityComparer.strict
): number {
  return squashRecordDiffsMutableImpl(
    target as unknown as RecordsDiff<R>,
    diffs,
    0,
    isEqual as unknown as EqualityComparer<R>,
    type
  );
}

function squashRecordDiffsMutableImpl<R extends AnyRecord>(
  target: RecordsDiff<R>,
  diffs: readonly RecordsDiff<R>[],
  fromIndex: number,
  isEqual: EqualityComparer<R>,
  filterType?: R['type']
): number {
  let sizeChange = 0;
  const trackSize = filterType !== undefined;

  for (let i = fromIndex; i < diffs.length; i++) {
    const diff = diffs[i];
    const targetHasRemoved = hasAnyKey(target.removed);

    for (const rawId in diff.added) {
      const id = rawId as IdOf<R>;
      const value = diff.added[id];
      if (filterType !== undefined && value.type !== filterType) {
        continue;
      }
      if (targetHasRemoved && target.removed[id] !== undefined) {
        const original = target.removed[id];
        delete target.removed[id];
        if (trackSize) {
          sizeChange--;
        }
        if (!isEqual(original, value)) {
          target.updated[id] = [original, value];
          if (trackSize) {
            sizeChange++;
          }
        }
      } else {
        if (trackSize && target.added[id] === undefined) {
          sizeChange++;
        }
        target.added[id] = value;
      }
    }

    const targetHasAdded = hasAnyKey(target.added);

    for (const rawId in diff.updated) {
      const id = rawId as IdOf<R>;
      const tuple = diff.updated[id];
      const to = tuple[1];
      if (filterType !== undefined && to.type !== filterType) {
        continue;
      }
      if (targetHasAdded && target.added[id] !== undefined) {
        target.added[id] = to;
        if (trackSize && target.updated[id] !== undefined) {
          sizeChange--;
        }
        delete target.updated[id];
        if (targetHasRemoved) {
          if (trackSize && target.removed[id] !== undefined) {
            sizeChange--;
          }
          delete target.removed[id];
        }
        continue;
      }

      const existing = target.updated[id];
      if (existing !== undefined) {
        if (isEqual(existing[0], to)) {
          delete target.updated[id];
          if (trackSize) {
            sizeChange--;
          }
        } else {
          existing[1] = to;
        }
        if (targetHasRemoved) {
          if (trackSize && target.removed[id] !== undefined) {
            sizeChange--;
          }
          delete target.removed[id];
        }
        continue;
      }

      if (!isEqual(tuple[0], to)) {
        target.updated[id] = [tuple[0], to];
        if (trackSize) {
          sizeChange++;
        }
      }
      if (targetHasRemoved) {
        if (trackSize && target.removed[id] !== undefined) {
          sizeChange--;
        }
        delete target.removed[id];
      }
    }

    for (const rawId in diff.removed) {
      const id = rawId as IdOf<R>;
      const removedRecord = diff.removed[id];
      if (filterType !== undefined && removedRecord.type !== filterType) {
        continue;
      }
      if (target.added[id] !== undefined) {
        delete target.added[id];
        if (trackSize) {
          sizeChange--;
        }
      } else if (target.updated[id] !== undefined) {
        target.removed[id] = target.updated[id][0];
        delete target.updated[id];
      } else {
        if (trackSize && target.removed[id] === undefined) {
          sizeChange++;
        }
        target.removed[id] = removedRecord;
      }
    }
  }

  return sizeChange;
}
