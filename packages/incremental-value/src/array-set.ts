/**
 * Maximum number of elements stored inline + array before promoting to a `Set`.
 *
 * @internal
 */
export const ARRAY_SIZE_THRESHOLD = 8;

const EMPTY = Symbol('EMPTY');

/**
 * Compact hybrid set used for dependency-graph `_children` collections.
 *
 * Stores the first element inline without allocating any backing collection, allocates a small
 * array of capacity `ARRAY_SIZE_THRESHOLD - 1` only when a second element is inserted, and
 * promotes permanently to a `Set` once capacity is exceeded.
 *
 * @internal
 */
export class ArraySet<T> implements Iterable<T> {
  private _first: T | typeof EMPTY = EMPTY;
  private _rest: T[] | null = null;
  private _set: Set<T> | null = null;

  public isEmpty(): boolean {
    return this._set !== null ? this._set.size === 0 : this._first === EMPTY;
  }

  public add(element: T): boolean {
    if (this._set !== null) {
      const size = this._set.size;
      this._set.add(element);
      return this._set.size !== size;
    }

    if (this._first === EMPTY) {
      this._first = element;
      return true;
    }
    if (this._first === element) {
      return false;
    }

    if (this._rest === null) {
      this._rest = new Array<T>(ARRAY_SIZE_THRESHOLD - 1);
      this._rest.length = 1;
      this._rest[0] = element;
    } else if (this._rest.indexOf(element) !== -1) {
      return false;
    } else if (this._rest.length < ARRAY_SIZE_THRESHOLD - 1) {
      this._rest.push(element);
    } else {
      this._set = new Set<T>([this._first, ...this._rest, element]);
      this._first = EMPTY;
      this._rest = null;
    }

    return true;
  }

  public remove(element: T): boolean {
    if (this._set !== null) {
      return this._set.delete(element);
    }

    if (this._first === element) {
      this._first = this._rest !== null && this._rest.length > 0 ? this._rest.pop()! : EMPTY;
      return true;
    }

    if (this._rest === null) {
      return false;
    }

    const index = this._rest.indexOf(element);
    if (index === -1) {
      return false;
    }

    const last = this._rest.pop()!;
    if (index < this._rest.length) {
      this._rest[index] = last;
    }
    return true;
  }

  public visit(visitor: (item: T) => void): void {
    if (this._set !== null) {
      this._set.forEach(visitor);
    } else if (this._first !== EMPTY) {
      visitor(this._first);
      for (let i = 0; this._rest !== null && i < this._rest.length; i++) {
        visitor(this._rest[i]);
      }
    }
  }

  public *[Symbol.iterator](): IterableIterator<T> {
    if (this._set !== null) {
      yield* this._set;
    } else if (this._first !== EMPTY) {
      yield this._first;
      for (let i = 0; this._rest !== null && i < this._rest.length; i++) {
        yield this._rest[i];
      }
    }
  }

  public has(element: T): boolean {
    if (this._set !== null) {
      return this._set.has(element);
    }
    return this._first === element || (this._rest !== null && this._rest.indexOf(element) !== -1);
  }

  public clear(): void {
    if (this._set !== null) {
      this._set.clear();
    } else {
      this._first = EMPTY;
      while (this._rest !== null && this._rest.length > 0) {
        this._rest.pop();
      }
    }
  }

  public size(): number {
    if (this._set !== null) {
      return this._set.size;
    }
    return this._first === EMPTY ? 0 : 1 + (this._rest?.length ?? 0);
  }
}
