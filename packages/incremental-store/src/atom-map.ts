import {
  UNINITIALIZED,
  WritableValue,
  type EqualityComparer,
  type IncrementalContext,
  type IReader,
} from '@llvkagami/incremental-value';
import { emptyMap, ImmutableMap } from './immutable-map.js';

/**
 * Configuration options for {@link AtomMap}.
 */
export interface AtomMapOptions<V = unknown> {
  /**
   * Optional diagnostic name prefix used for the key-set atom and per-key value slots.
   */
  readonly name?: string;

  /**
   * Optional custom equality comparator used by per-key value slots when deciding whether a
   * `set` or `update` changed an entry's value. Defaults to `EqualityComparer.strict`.
   */
  readonly isEqual?: EqualityComparer<V>;
}

function formatKeyName(key: unknown): string {
  if (typeof key === 'string') {
    return key;
  }
  if (
    typeof key === 'number' ||
    typeof key === 'boolean' ||
    typeof key === 'bigint' ||
    typeof key === 'symbol' ||
    key === null ||
    key === undefined
  ) {
    return String(key);
  }
  return '[object]';
}

/**
 * Incremental key-value dictionary backed by a persistent HAMT (`ImmutableMap`) of per-key
 * {@link WritableValue} slots bound to an explicit {@link IncrementalContext}.
 *
 * Dependency-tracking semantics:
 * - All read methods (`read`, `readHas`, `readSize`, `readEntries`, `readKeys`, `readValues`,
 *   `readForEach`, `getOrInsert`, `getOrInsertComputed`) require an explicit
 *   `reader: IReader | undefined` argument:
 *   - Passing `undefined` performs an explicit untracked read with zero dependency capture.
 *   - Passing a live `reader` for a **present** key subscribes only to that key's slot, isolating
 *     `reader` from additions, updates, or deletions of other keys.
 *   - Passing a live `reader` for an **absent** key subscribes to the map's key-set slot so
 *     `reader` is invalidated if that key is later inserted.
 * - Mutations made inside an {@link IncrementalContext} transaction roll back cleanly if the
 *   enclosing transaction aborts.
 *
 * @example
 * ```ts
 * const context = new IncrementalContext();
 * const prices = new AtomMap<string, number>(context, [['apple', 3]]);
 * const appleTaxed = new ComputedValue(context, (reader) => (prices.read('apple', reader) ?? 0) * 1.1);
 *
 * prices.set('banana', 5); // Does not invalidate `appleTaxed`
 * ```
 */
export class AtomMap<K, V> {
  public readonly [Symbol.toStringTag]: string = 'AtomMap';

  private readonly _context: IncrementalContext;
  private readonly _name: string;
  private readonly _slotIsEqual: EqualityComparer<V | UNINITIALIZED> | undefined;
  private readonly _slots: WritableValue<ImmutableMap<K, WritableValue<V | UNINITIALIZED>>>;

  public constructor(
    context: IncrementalContext,
    entries?: Iterable<readonly [K, V]>,
    options?: AtomMapOptions<V>
  ) {
    this._context = context;
    this._name = options?.name ?? 'AtomMap';
    const customIsEqual = options?.isEqual;
    this._slotIsEqual =
      customIsEqual !== undefined
        ? (a, b) => {
            if (a === UNINITIALIZED || b === UNINITIALIZED) {
              return a === b;
            }
            return customIsEqual(a, b);
          }
        : undefined;

    let initialSlots = emptyMap<K, WritableValue<V | UNINITIALIZED>>();
    if (entries !== undefined) {
      initialSlots = initialSlots.withMutations((mutable) => {
        for (const [k, v] of entries) {
          const existing = mutable.get(k);
          if (existing !== undefined) {
            existing.set(v);
          } else {
            mutable.set(k, this._createSlot(k, v));
          }
        }
      });
    }
    this._slots = new WritableValue(context, initialSlots, {
      name: `${this._name}:slots`,
    });
  }

  /**
   * Returns the owning {@link IncrementalContext} of this map.
   */
  public getContext(): IncrementalContext {
    return this._context;
  }

  /**
   * Diagnostic name prefix of this map.
   */
  public getName(): string {
    return this._name;
  }

  /**
   * @internal
   */
  public _getSlotWithoutCapture(key: K): WritableValue<V | UNINITIALIZED> | undefined {
    return this._slots.read(undefined).get(key);
  }

  /**
   * @internal
   */
  public _readSlot(
    key: K,
    reader: IReader | undefined
  ): WritableValue<V | UNINITIALIZED> | undefined {
    const slot = this._slots.read(undefined).get(key);
    if (slot === undefined) {
      this._slots.read(reader);
      return undefined;
    }
    return slot;
  }

  /**
   * Returns the value associated with `key`, capturing a per-key dependency on `reader` when
   * `reader` is defined (or a key-set dependency when `key` is currently absent), or performing an
   * explicit untracked read when `reader` is `undefined`.
   */
  public read(key: K, reader: IReader | undefined): V | undefined {
    const slot = this._readSlot(key, reader);
    if (slot === undefined) {
      return undefined;
    }
    const value = slot.read(reader);
    return value === UNINITIALIZED ? undefined : value;
  }

  /**
   * Returns `true` if `key` exists in the map, capturing a per-key dependency on `reader` when
   * `reader` is defined (or a key-set dependency when `key` is currently absent), or performing an
   * explicit untracked check when `reader` is `undefined`.
   */
  public readHas(key: K, reader: IReader | undefined): boolean {
    const slot = this._readSlot(key, reader);
    if (slot === undefined) {
      return false;
    }
    return slot.read(reader) !== UNINITIALIZED;
  }

  /**
   * Returns the number of live entries in the map, subscribing `reader` to key additions and
   * removals when `reader` is defined, or performing an explicit untracked read when `reader` is
   * `undefined`.
   */
  public readSize(reader: IReader | undefined): number {
    return this._slots.read(reader).size;
  }

  /**
   * Sets `key` to `value`, updating the existing per-key slot in place when present or inserting a
   * new slot when absent. Returns `this` for chaining.
   */
  public set(key: K, value: V): this {
    const existingSlot = this._slots.read(undefined).get(key);
    if (existingSlot !== undefined) {
      existingSlot.set(value);
    } else {
      const slot = this._createSlot(key, value);
      this._slots.update((slots) => slots.set(key, slot));
    }
    return this;
  }

  /**
   * Returns the existing value for `key` if present, or inserts `defaultValue` and returns it if
   * `key` is absent. Subscribes `reader` to `key`'s slot when `reader` is defined.
   */
  public getOrInsert(key: K, defaultValue: V, reader: IReader | undefined): V {
    return this.getOrInsertComputed(key, () => defaultValue, reader);
  }

  /**
   * Returns the existing value for `key` if present, or invokes `compute(key)`, inserts the
   * computed value, and returns it if `key` is absent. Subscribes `reader` to `key`'s slot when
   * `reader` is defined.
   */
  public getOrInsertComputed(
    key: K,
    compute: (key: K) => V,
    reader: IReader | undefined
  ): V {
    const existingSlot = this._slots.read(undefined).get(key);
    if (existingSlot !== undefined) {
      const existingValue = existingSlot.read(reader);
      if (existingValue !== UNINITIALIZED) {
        return existingValue;
      }
    }
    const nextValue = compute(key);
    this.set(key, nextValue);
    if (reader !== undefined) {
      this._slots.read(undefined).get(key)?.read(reader);
    }
    return nextValue;
  }

  /**
   * Replaces the value of an existing `key` with `updater(currentValue)`.
   *
   * Throws an `Error` if `key` is not present in the map.
   */
  public update(key: K, updater: (value: V) => V): this {
    const slot = this._slots.read(undefined).get(key);
    if (slot === undefined) {
      throw new Error(`AtomMap: key "${formatKeyName(key)}" not found.`);
    }
    const currentValue = slot.read(undefined);
    if (currentValue === UNINITIALIZED) {
      throw new Error(`AtomMap: key "${formatKeyName(key)}" not found.`);
    }
    slot.set(updater(currentValue));
    return this;
  }

  /**
   * Removes `key` from the map if present, returning `true` if an entry was removed or `false` if
   * `key` was absent.
   */
  public delete(key: K): boolean {
    const slot = this._slots.read(undefined).get(key);
    if (slot === undefined || slot.read(undefined) === UNINITIALIZED) {
      return false;
    }

    const tx = this._context.joinOrBeginTransaction();
    try {
      slot.set(UNINITIALIZED);
      this._slots.update((slots) => slots.delete(key));
      tx.commit();
    } finally {
      tx.dispose();
    }
    return true;
  }

  /**
   * Removes all present keys in `keys` within a single transaction and returns the `[key, value]`
   * pairs that were actually deleted. Missing keys are ignored.
   */
  public deleteMany(keys: Iterable<K>): [K, V][] {
    const deleted: [K, V][] = [];
    const tx = this._context.joinOrBeginTransaction();
    try {
      const nextSlots = this._slots.read(undefined).withMutations((mutable) => {
        for (const key of keys) {
          const slot = mutable.get(key);
          if (slot === undefined) {
            continue;
          }
          const previousValue = slot.read(undefined);
          if (previousValue === UNINITIALIZED) {
            continue;
          }
          deleted.push([key, previousValue]);
          mutable.delete(key);
          slot.set(UNINITIALIZED);
        }
      });

      if (deleted.length > 0) {
        this._slots.set(nextSlots);
      }
      tx.commit();
    } finally {
      tx.dispose();
    }
    return deleted;
  }

  /**
   * Removes all entries from the map within a single transaction.
   */
  public clear(): void {
    const currentSlots = this._slots.read(undefined);
    if (currentSlots.size === 0) {
      return;
    }
    const tx = this._context.joinOrBeginTransaction();
    try {
      for (const slot of currentSlots.values()) {
        slot.set(UNINITIALIZED);
      }
      this._slots.set(emptyMap());
      tx.commit();
    } finally {
      tx.dispose();
    }
  }

  /**
   * Iterates `[key, value]` pairs, subscribing `reader` to the key set and each visited entry when
   * `reader` is defined, or iterating without capturing dependencies when `reader` is `undefined`.
   * Entries deleted mid-iteration before being visited are skipped, matching `Map` iteration
   * semantics.
   */
  public *readEntries(reader: IReader | undefined): Generator<[K, V], undefined, unknown> {
    for (const [key, slot] of this._slots.read(reader)) {
      const value = slot.read(reader);
      if (value === UNINITIALIZED) {
        continue;
      }
      yield [key, value];
    }
    return undefined;
  }

  /**
   * Iterates live keys, subscribing `reader` to key additions and deletions when `reader` is
   * defined, or iterating without capturing dependencies when `reader` is `undefined`.
   */
  public *readKeys(reader: IReader | undefined): Generator<K, undefined, unknown> {
    for (const [key, slot] of this._slots.read(reader)) {
      if (slot.read(undefined) === UNINITIALIZED) {
        continue;
      }
      yield key;
    }
    return undefined;
  }

  /**
   * Iterates live values, subscribing `reader` to the key set and each visited value slot when
   * `reader` is defined, or iterating without capturing dependencies when `reader` is `undefined`.
   */
  public *readValues(reader: IReader | undefined): Generator<V, undefined, unknown> {
    for (const slot of this._slots.read(reader).values()) {
      const value = slot.read(reader);
      if (value === UNINITIALIZED) {
        continue;
      }
      yield value;
    }
    return undefined;
  }

  /**
   * Invokes `callbackfn` for every live entry, subscribing `reader` to the key set and each
   * visited entry when `reader` is defined, or running without capturing dependencies when `reader`
   * is `undefined`.
   */
  public readForEach(
    reader: IReader | undefined,
    callbackfn: (value: V, key: K, map: AtomMap<K, V>) => void,
    thisArg?: unknown
  ): void {
    for (const [key, value] of this.readEntries(reader)) {
      callbackfn.call(thisArg, value, key, this);
    }
  }

  private _createSlot(key: K, value: V): WritableValue<V | UNINITIALIZED> {
    return new WritableValue<V | UNINITIALIZED>(this._context, value, {
      name: `${this._name}:${formatKeyName(key)}`,
      isEqual: this._slotIsEqual,
    });
  }
}
