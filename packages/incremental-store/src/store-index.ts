import {
  ComputedValue,
  EqualityComparer,
  type IReader,
  type UNINITIALIZED,
  type ValueOptions,
  type WithDiff,
} from '@llvkagami/incremental-value';
import type { AnyRecord, IdOf } from './record.js';
import type { CollectionDiff } from './set-utils.js';
import { StoreCondition } from './store-condition.js';
import type { StoreTable } from './store-table.js';

/**
 * Read-only secondary index mapping each distinct extracted property value `TKey` to the set of
 * record IDs currently holding that value.
 */
export type IndexMap<S extends AnyRecord, TKey> = ReadonlyMap<TKey, ReadonlySet<IdOf<S>>>;

/**
 * Incremental diff emitted by a single-value or multi-value index, mapping each affected key
 * to the {@link CollectionDiff} of record IDs added to or removed from its bucket.
 */
export type IndexDiff<S extends AnyRecord, TKey> = ReadonlyMap<TKey, CollectionDiff<IdOf<S>>>;

/** Computes the next index snapshot and any available changes since the previous one. */
export type IndexComputation<S extends AnyRecord, TKey> = (
  reader: IReader,
  previousValue: IndexMap<S, TKey> | UNINITIALIZED
) => IndexMap<S, TKey> | WithDiff<IndexMap<S, TKey>, IndexDiff<S, TKey>>;

abstract class AbstractStoreIndex<S extends AnyRecord, TKey, TValue> extends ComputedValue<
  IndexMap<S, TKey>,
  IndexDiff<S, TKey>
> {
  private readonly _table: StoreTable<S>;
  private readonly _extractor: (record: S) => TValue | undefined;

  public constructor(
    table: StoreTable<S>,
    extractor: (record: S) => TValue | undefined,
    compute: IndexComputation<S, TKey>,
    options?: ValueOptions<IndexMap<S, TKey>, IndexDiff<S, TKey>>
  ) {
    super(table.getContext(), compute, options);
    this._table = table;
    this._extractor = extractor;
  }

  /**
   * Returns this index's owning table. Tables in distinct stores own distinct indexes even
   * when they share a record class and an incremental context.
   */
  public getTable(): StoreTable<S> {
    return this._table;
  }

  /**
   * Returns the record `type` discriminator of this index.
   */
  public getRecordType(): S['type'] {
    return this._table.getType();
  }

  /**
   * @internal
   */
  public _extract(record: S): TValue | undefined {
    return this._extractor(record);
  }
}

/**
 * Reactive secondary index owned by the table that created it. Keep the index on the model
 * and reuse it to build conditions or to read individual buckets of record IDs.
 *
 * A key of `undefined` excludes the record. A bucket disappears when its last record leaves.
 * Treat the map and its sets as immutable. Reading the map tracks the whole index, even when
 * the caller looks up only one bucket. Use {@link StoreTable.createQuery} to isolate consumers
 * from changes to unrelated buckets.
 *
 * @example
 * ```ts
 * const markers = store.getTable(AbstractMarker);
 * const byFile = markers.createIndex(marker => marker.getFilePath());
 * const ids = byFile.read(reader).get('Main.java');
 * const inMain = markers.createQuery(byFile.equalTo('Main.java'));
 * ```
 */
export class StoreIndex<S extends AnyRecord, TKey> extends AbstractStoreIndex<S, TKey, TKey> {
  /**
   * Creates an index-backed equality condition matching records whose extracted value equals `value`
   * (using `SameValueZero`, matching JavaScript `Map` key semantics).
   */
  public equalTo(value: TKey): StoreCondition<S> {
    return StoreCondition._fromClause<S>({
      index: this,
      operator: 'equalTo',
      target: value,
    });
  }

  /**
   * Creates an index-backed inequality condition matching records whose extracted value is defined
   * (not `undefined`) and does not equal `value`.
   */
  public notEqualTo(value: TKey): StoreCondition<S> {
    return StoreCondition._fromClause<S>({
      index: this,
      operator: 'notEqualTo',
      target: value,
    });
  }

  /**
   * Creates an index-backed greater-than condition matching records whose extracted numeric value is
   * strictly greater than `value`. Statically restricted to numeric indexes.
   */
  public greaterThan(this: StoreIndex<S, number>, value: number): StoreCondition<S> {
    return StoreCondition._fromClause<S>({
      index: this,
      operator: 'greaterThan',
      target: value,
    });
  }
}

/**
 * Incremental index in which a record can belong to several key buckets. Create one with
 * {@link StoreTable.createMultiValueIndex} and reuse it across reads and queries.
 *
 * Each bucket holds a record ID at most once. Reordering keys or repeating a key leaves
 * membership unchanged. Treat the map and its ID sets as immutable. Reading the map tracks
 * the whole index. Pass a {@link contains} condition to {@link StoreTable.createQuery} to
 * track just the matches.
 *
 * @example
 * ```ts
 * const byImport = files.createMultiValueIndex(file => file.getImportedModuleNames());
 * const references = files.createQuery(byImport.contains('@llvkagami/event'));
 * const ids = references.readIds(reader);
 * ```
 */
export class StoreMultiValueIndex<S extends AnyRecord, TKey> extends AbstractStoreIndex<
  S,
  TKey,
  Iterable<TKey | undefined>
> {
  /**
   * Matches records that supply `key` at least once, using the same equality as JavaScript
   * `Map`. Combine two `contains` conditions with {@link StoreCondition.and} to require both keys.
   */
  public contains(key: TKey): StoreCondition<S> {
    return StoreCondition._fromClause<S>({ index: this, operator: 'contains', target: key });
  }

  /** @internal */
  public _contains(record: S, key: TKey): boolean {
    const keys = this._extract(record);
    if (keys === undefined || key === undefined) {
      return false;
    }
    if (keys instanceof Set) {
      return keys.has(key);
    }
    for (const candidate of keys) {
      if (EqualityComparer.strict(candidate, key)) {
        return true;
      }
    }
    return false;
  }
}
