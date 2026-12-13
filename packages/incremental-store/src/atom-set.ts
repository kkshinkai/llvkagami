import type { IncrementalContext, IReader } from '@llvkagami/incremental-value';
import { AtomMap } from './atom-map.js';

/**
 * Configuration options for {@link AtomSet}.
 */
export interface AtomSetOptions {
  /**
   * Optional diagnostic name prefix used for the backing {@link AtomMap}.
   */
  readonly name?: string;
}

/**
 * Incremental set backed by an {@link AtomMap} bound to an explicit {@link IncrementalContext}.
 *
 * Untracked reads (`has`, `getSize`, `values`, `keys`, `entries`, `forEach`, `[Symbol.iterator]`)
 * never capture dependencies; tracked reads (`readHas`, `readSize`, `readValues`, `readEntries`,
 * `readForEach`) subscribe `reader` when defined.
 */
export class AtomSet<T> implements Iterable<T> {
  public readonly [Symbol.toStringTag]: string = 'AtomSet';

  private readonly _map: AtomMap<T, T>;

  public constructor(
    context: IncrementalContext,
    items?: Iterable<T>,
    options?: AtomSetOptions
  ) {
    const initialEntries =
      items !== undefined ? Array.from(items, (item) => [item, item] as const) : undefined;
    this._map = new AtomMap<T, T>(context, initialEntries, {
      name: options?.name ?? 'AtomSet',
    });
  }

  /**
   * Returns the owning {@link IncrementalContext} of this set.
   */
  public getContext(): IncrementalContext {
    return this._map.getContext();
  }

  /**
   * Diagnostic name prefix of this set.
   */
  public getName(): string {
    return this._map.getName();
  }

  /**
   * Adds `value` to the set and returns `this` for chaining.
   */
  public add(value: T): this {
    this._map.set(value, value);
    return this;
  }

  /**
   * Removes `value` from the set, returning `true` if it was present.
   */
  public delete(value: T): boolean {
    return this._map.delete(value);
  }

  /**
   * Removes all present elements in `values` within a single transaction and returns the elements
   * that were actually deleted.
   */
  public deleteMany(values: Iterable<T>): T[] {
    return this._map.deleteMany(values).map(([key]) => key);
  }

  /**
   * Removes all elements from the set within a single transaction.
   */
  public clear(): void {
    this._map.clear();
  }

  /**
   * Returns `true` if `value` is in the set **without** capturing a dependency.
   */
  public has(value: T): boolean {
    return this._map.has(value);
  }

  /**
   * Returns `true` if `value` is in the set, subscribing `reader` to `value`'s membership when
   * `reader` is defined.
   */
  public readHas(value: T, reader: IReader | undefined): boolean {
    return this._map.readHas(value, reader);
  }

  /**
   * Returns the number of elements in the set **without** capturing a dependency.
   */
  public getSize(): number {
    return this._map.getSize();
  }

  /**
   * Returns the number of elements in the set, subscribing `reader` to element additions and
   * removals when `reader` is defined.
   */
  public readSize(reader: IReader | undefined): number {
    return this._map.readSize(reader);
  }

  /**
   * Iterates `[value, value]` pairs **without** capturing dependencies (matching `Set.entries()`).
   */
  public entries(): Generator<[T, T], undefined, unknown> {
    return this._map.entries();
  }

  /**
   * Iterates `[value, value]` pairs, subscribing `reader` to membership changes when `reader` is
   * defined.
   */
  public readEntries(reader: IReader | undefined): Generator<[T, T], undefined, unknown> {
    return this._map.readEntries(reader);
  }

  /**
   * Iterates elements **without** capturing dependencies.
   */
  public keys(): Generator<T, undefined, unknown> {
    return this._map.keys();
  }

  /**
   * Iterates elements **without** capturing dependencies.
   */
  public values(): Generator<T, undefined, unknown> {
    return this._map.keys();
  }

  /**
   * Iterates elements, subscribing `reader` to additions and removals when `reader` is defined.
   */
  public readValues(reader: IReader | undefined): Generator<T, undefined, unknown> {
    return this._map.readKeys(reader);
  }

  /**
   * Invokes `callbackfn` for each live element **without** capturing dependencies.
   */
  public forEach(
    callbackfn: (value: T, value2: T, set: AtomSet<T>) => void,
    thisArg?: unknown
  ): void {
    for (const value of this._map.keys()) {
      callbackfn.call(thisArg, value, value, this);
    }
  }

  /**
   * Invokes `callbackfn` for each live element, subscribing `reader` to additions and removals
   * when `reader` is defined.
   */
  public readForEach(
    reader: IReader | undefined,
    callbackfn: (value: T, value2: T, set: AtomSet<T>) => void,
    thisArg?: unknown
  ): void {
    for (const value of this._map.readKeys(reader)) {
      callbackfn.call(thisArg, value, value, this);
    }
  }

  /**
   * Default untracked iterator yielding live elements.
   */
  public [Symbol.iterator](): Generator<T, undefined, unknown> {
    return this._map.keys();
  }
}
