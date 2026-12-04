/**
 * Maximum number of elements stored in flat array mode before promoting to a `Set`.
 *
 * @internal
 */
export const ARRAY_SIZE_THRESHOLD = 8;

/**
 * Compact hybrid set used for dependency-graph `children` and `parentSet` collections.
 *
 * Allocates no backing storage when empty, uses a dense fixed-length array up to
 * {@link ARRAY_SIZE_THRESHOLD} elements to avoid `Set` overhead on low-fanout nodes, and promotes
 * permanently to a `Set` once capacity is exceeded.
 *
 * @internal
 */
export class ArraySet<T> implements Iterable<T> {
  private _set: Set<T> | null = null;
  private _array: (T | undefined)[] | null = null;
  private _arraySize = 0;

  public isEmpty(): boolean {
    if (this._set !== null) {
      return this._set.size === 0;
    }
    return this._arraySize === 0;
  }

  public add(element: T): boolean {
    if (this._set !== null) {
      if (this._set.has(element)) {
        return false;
      }
      this._set.add(element);
      return true;
    }

    if (this._array === null) {
      this._array = new Array<T | undefined>(ARRAY_SIZE_THRESHOLD);
    } else if (this._array.indexOf(element) !== -1) {
      return false;
    }

    if (this._arraySize < ARRAY_SIZE_THRESHOLD) {
      this._array[this._arraySize] = element;
      this._arraySize++;
      return true;
    }

    this._set = new Set<T>(this._array as T[]);
    this._set.add(element);
    this._array = null;
    this._arraySize = 0;
    return true;
  }

  public remove(element: T): boolean {
    if (this._set !== null) {
      return this._set.delete(element);
    }

    if (this._array === null) {
      return false;
    }

    const index = this._array.indexOf(element);
    if (index === -1) {
      return false;
    }

    this._arraySize--;
    // Swap the last active item into the vacated slot so [0, _arraySize) stays dense.
    this._array[index] = this._array[this._arraySize];
    this._array[this._arraySize] = undefined;
    return true;
  }

  public visit(visitor: (item: T) => void): void {
    if (this._set !== null) {
      this._set.forEach(visitor);
      return;
    }

    if (this._array === null) {
      return;
    }

    for (let i = 0; i < this._arraySize; i++) {
      visitor(this._array[i]!);
    }
  }

  public *[Symbol.iterator](): IterableIterator<T> {
    if (this._set !== null) {
      yield* this._set;
    } else if (this._array !== null) {
      for (let i = 0; i < this._arraySize; i++) {
        yield this._array[i]!;
      }
    }
  }

  public has(element: T): boolean {
    if (this._set !== null) {
      return this._set.has(element);
    }
    return this._array !== null ? this._array.indexOf(element) !== -1 : false;
  }

  public clear(): void {
    if (this._set !== null) {
      this._set.clear();
    } else if (this._array !== null) {
      // Blank occupied slots in place rather than reallocating on every recompute/effect pass.
      this._array.fill(undefined, 0, this._arraySize);
      this._arraySize = 0;
    }
  }

  public size(): number {
    if (this._set !== null) {
      return this._set.size;
    }
    return this._arraySize;
  }
}
