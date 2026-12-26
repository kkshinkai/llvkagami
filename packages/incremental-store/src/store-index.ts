import {
  ComputedValue,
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
 * Incremental diff emitted by a {@link StoreIndex}, mapping each affected property value `TKey`
 * to the {@link CollectionDiff} of record IDs added to or removed from that value's bucket.
 */
export type IndexDiff<S extends AnyRecord, TKey> = ReadonlyMap<TKey, CollectionDiff<IdOf<S>>>;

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
export class StoreIndex<S extends AnyRecord, TKey> extends ComputedValue<
  IndexMap<S, TKey>,
  IndexDiff<S, TKey>
> {
  private readonly _table: StoreTable<S>;
  private readonly _extractor: (record: S) => TKey | undefined;

  public constructor(
    table: StoreTable<S>,
    extractor: (record: S) => TKey | undefined,
    compute: (
      reader: IReader,
      previousValue: IndexMap<S, TKey> | UNINITIALIZED
    ) => IndexMap<S, TKey> | WithDiff<IndexMap<S, TKey>, IndexDiff<S, TKey>>,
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
   * Returns the record `type` discriminator indexed by this `StoreIndex`.
   */
  public getRecordType(): S['type'] {
    return this._table.getType();
  }

  /**
   * @internal
   */
  public _extract(record: S): TKey | undefined {
    return this._extractor(record);
  }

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
