/**
 * Delta between two sets, omitting empty `added` or `removed` collections so callers can test
 * `diff.added !== undefined` or `diff.removed !== undefined` directly.
 */
export interface CollectionDiff<T> {
  readonly added?: ReadonlySet<T>;
  readonly removed?: ReadonlySet<T>;
}

interface MutableCollectionDiff<T> {
  added?: Set<T>;
  removed?: Set<T>;
}

/**
 * Result returned by {@link IncrementalSetConstructor.get} when at least one net addition or
 * removal occurred.
 */
export interface IncrementalSetResult<T> {
  readonly value: Set<T>;
  readonly diff: CollectionDiff<T>;
}

/**
 * Returns a new `Set` containing the elements present in every set of `sets`.
 *
 * - An empty `sets` array yields an empty `Set`.
 * - A single-element `sets` array yields a shallow copy of that set.
 * - Multi-set intersections iterate the smallest input set first and short-circuit immediately when
 *   any set is empty.
 */
export function intersectSets<T>(sets: readonly ReadonlySet<T>[]): Set<T> {
  if (sets.length === 0) {
    return new Set<T>();
  }
  if (sets.length === 1) {
    return new Set<T>(sets[0]);
  }

  let smallestIndex = 0;
  let smallestSize = sets[0].size;
  for (let i = 1; i < sets.length; i++) {
    const size = sets[i].size;
    if (size === 0) {
      return new Set<T>();
    }
    if (size < smallestSize) {
      smallestSize = size;
      smallestIndex = i;
    }
  }

  if (smallestSize === 0) {
    return new Set<T>();
  }

  const smallest = sets[smallestIndex];
  const result = new Set<T>();
  outer: for (const item of smallest) {
    for (let i = 0; i < sets.length; i++) {
      if (i !== smallestIndex && !sets[i].has(item)) {
        continue outer;
      }
    }
    result.add(item);
  }
  return result;
}

/**
 * Computes the element-wise difference from `prev` to `next`, returning `undefined` when both sets
 * contain identical members.
 */
export function diffSets<T>(
  prev: ReadonlySet<T>,
  next: ReadonlySet<T>
): CollectionDiff<T> | undefined {
  let added: Set<T> | undefined;
  let removed: Set<T> | undefined;

  for (const item of next) {
    if (!prev.has(item)) {
      added ??= new Set<T>();
      added.add(item);
    }
  }

  for (const item of prev) {
    if (!next.has(item)) {
      removed ??= new Set<T>();
      removed.add(item);
    }
  }

  if (added === undefined && removed === undefined) {
    return undefined;
  }

  const diff: MutableCollectionDiff<T> = {};
  if (added !== undefined) {
    diff.added = added;
  }
  if (removed !== undefined) {
    diff.removed = removed;
  }
  return diff;
}

/**
 * Incrementally constructs a modified copy of an existing set while tracking net additions and
 * removals relative to `previousValue`.
 *
 * No clone of `previousValue` is allocated unless an actual change occurs, and add/remove round
 * trips within the same construction cancel out so {@link get} returns `undefined` when the final
 * membership matches `previousValue`.
 */
export class IncrementalSetConstructor<T> {
  private readonly _previousValue: ReadonlySet<T>;
  private _nextValue: Set<T> | undefined;
  private _diff: MutableCollectionDiff<T> | undefined;

  public constructor(previousValue: ReadonlySet<T>) {
    this._previousValue = previousValue;
  }

  /**
   * Adds `item` to the set if not already present (or restores it if removed earlier during this
   * construction).
   */
  public add(item: T): void {
    const wasAlreadyPresent = this._previousValue.has(item);
    if (wasAlreadyPresent) {
      const wasRemoved = this._diff?.removed?.has(item) ?? false;
      if (!wasRemoved) {
        return;
      }
      this._applyAdd(item, true);
      return;
    }
    if (this._nextValue?.has(item)) {
      return;
    }
    this._applyAdd(item, false);
  }

  /**
   * Removes `item` from the set if present (or cancels a prior addition made during this
   * construction).
   */
  public remove(item: T): void {
    const wasAlreadyPresent = this._previousValue.has(item);
    if (!wasAlreadyPresent) {
      const wasAdded = this._diff?.added?.has(item) ?? false;
      if (!wasAdded) {
        return;
      }
      this._applyRemove(item, false);
      return;
    }
    if (this._diff?.removed?.has(item)) {
      return;
    }
    this._applyRemove(item, true);
  }

  /**
   * Finalizes the construction, returning `{ value, diff }` if net membership changed or
   * `undefined` if all operations were no-ops or canceled out.
   */
  public get(): IncrementalSetResult<T> | undefined {
    const numRemoved = this._diff?.removed?.size ?? 0;
    const numAdded = this._diff?.added?.size ?? 0;
    if (numRemoved === 0 && numAdded === 0) {
      return undefined;
    }
    if (numAdded === 0) {
      delete this._diff!.added;
    }
    if (numRemoved === 0) {
      delete this._diff!.removed;
    }
    return {
      value: this._nextValue!,
      diff: this._diff!,
    };
  }

  private _applyAdd(item: T, wasAlreadyPresent: boolean): void {
    this._nextValue ??= new Set<T>(this._previousValue);
    this._nextValue.add(item);

    this._diff ??= {};
    if (wasAlreadyPresent) {
      this._diff.removed?.delete(item);
    } else {
      this._diff.added ??= new Set<T>();
      this._diff.added.add(item);
    }
  }

  private _applyRemove(item: T, wasAlreadyPresent: boolean): void {
    this._nextValue ??= new Set<T>(this._previousValue);
    this._nextValue.delete(item);

    this._diff ??= {};
    if (wasAlreadyPresent) {
      this._diff.removed ??= new Set<T>();
      this._diff.removed.add(item);
    } else {
      this._diff.added?.delete(item);
    }
  }
}
