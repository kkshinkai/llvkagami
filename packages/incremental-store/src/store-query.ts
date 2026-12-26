import {
  ComputedValue,
  EqualityComparer,
  RESET_VALUE,
  WithDiff,
  type IIncrementalValueWithDiff,
  type IReader,
} from '@llvkagami/incremental-value';
import type { AnyRecord, IdOf } from './record.js';
import { diffSets, IncrementalSetConstructor, type CollectionDiff } from './set-utils.js';
import type { StoreCondition } from './store-condition.js';
import type { StoreQueryOptions, StoreTable } from './store-table.js';

/**
 * An incrementally maintained selection from one {@link StoreTable}. Create it once on the
 * model or view that needs it. All four read methods share the same matching ID set. Records,
 * count and first record are evaluated lazily and independently.
 *
 * When the condition stays the same, table history updates membership using only changed
 * records. A changed condition or a history reset rebuilds membership. Pass an active reader
 * to track a result or explicit `undefined` to read a snapshot without subscribing the caller.
 *
 * A query owns no subscriptions that require disposal. Dispose the reactions that observe it
 * and release the query when the owning view closes. Treat returned collections as immutable.
 *
 * @example
 * ```ts
 * const markers = store.getTable(AbstractMarker);
 * const byFile = markers.createIndex(marker => marker.getFilePath());
 * const visible = markers.createQuery(reader => byFile.equalTo(activeFilePath.read(reader)));
 * const count = visible.readCount(undefined);
 * const render = new Autorun(context, reader => {
 *   markerList.setInput(visible.readRecords(reader));
 * });
 * render.dispose();
 * ```
 */
export class StoreQuery<S extends AnyRecord> {
  private readonly _table: StoreTable<S>;
  private readonly _name: string;
  private readonly _ids: ComputedValue<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>>;
  private _records: ComputedValue<readonly S[]> | undefined;
  private _count: ComputedValue<number> | undefined;
  private _first: ComputedValue<S | undefined> | undefined;

  /**
   * Binds a fixed condition or a reactive condition builder to `table`. Omitting the condition
   * or returning `undefined` selects every record in that table.
   */
  public constructor(
    table: StoreTable<S>,
    condition?: StoreCondition<S> | ((reader: IReader) => StoreCondition<S> | undefined),
    options?: StoreQueryOptions
  ) {
    this._table = table;
    this._name = options?.name ?? `query:${table.getType()}`;
    this._ids = this._createIds(condition);
  }

  /**
   * Reads the matching IDs. Editing a record without changing membership preserves the set
   * reference. Use {@link getIdHistory} to consume membership changes incrementally.
   */
  public readIds(reader: IReader | undefined): ReadonlySet<IdOf<S>> {
    return this._ids.read(reader);
  }

  /**
   * Returns the membership value with its bounded history of additions and removals.
   * Rebuild from {@link readIds} when the requested change history is unavailable.
   *
   * @example
   * ```ts
   * const changes = reader.readDiff(query.getIdHistory());
   * if (changes === RESET_VALUE) {
   *   rebuild(query.readIds(reader));
   * } else {
   *   applyChanges(changes);
   * }
   * ```
   */
  public getIdHistory(): IIncrementalValueWithDiff<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>> {
    return this._ids;
  }

  /**
   * Reads all matching records in ID iteration order. A change to a matching record refreshes
   * this result even when its indexed fields are unchanged. Equal arrays retain their previous
   * reference under the table's record comparer.
   */
  public readRecords(reader: IReader | undefined): readonly S[] {
    this._records ??= new ComputedValue<readonly S[]>(
      this._table.getContext(),
      (reader) => this._table._readRecordsByIds(this.readIds(reader), reader),
      {
        name: `records:${this._name}`,
        isEqual: EqualityComparer.forArray((a, b) => this._table._areRecordsEqual(a, b)),
      }
    );
    return this._records.read(reader);
  }

  /**
   * Reads only the number of matches. Replacing one matching ID with another in a single
   * transaction leaves count-only observers unchanged.
   */
  public readCount(reader: IReader | undefined): number {
    this._count ??= new ComputedValue(
      this._table.getContext(),
      (reader) => this.readIds(reader).size,
      { name: `count:${this._name}` }
    );
    return this._count.read(reader);
  }

  /**
   * Reads the first matching record in ID iteration order or `undefined`. This reads only
   * the first slot. The query makes no sorting or insertion-order guarantee.
   */
  public readFirstRecord(reader: IReader | undefined): S | undefined {
    this._first ??= new ComputedValue<S | undefined>(
      this._table.getContext(),
      (reader) => this._table._readFirstRecordByIds(this.readIds(reader), reader),
      {
        name: `first:${this._name}`,
        isEqual: EqualityComparer.forNullable<S>((a, b) => this._table._areRecordsEqual(a, b)),
      }
    );
    return this._first.read(reader);
  }

  private _createIds(
    source: StoreCondition<S> | ((reader: IReader) => StoreCondition<S> | undefined) | undefined
  ): ComputedValue<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>> {
    const table = this._table;
    const type = table.getType();
    const context = table.getContext();
    const fixedCondition = typeof source === 'function' ? undefined : source;
    fixedCondition?._validateOwner(table);
    const typeHistory = table.history();
    const dynamicCondition =
      typeof source === 'function'
        ? new ComputedValue<StoreCondition<S> | undefined>(
            context,
            (reader) => {
              const condition = source(reader);
              condition?._validateOwner(table);
              return condition;
            },
            {
              name: `condition:${this._name}`,
              isEqual: EqualityComparer.forNullable(
                EqualityComparer.forEquatable<StoreCondition<S>>()
              ),
            }
          )
        : undefined;

    const buildFromScratch = (
      reader: IReader,
      condition: StoreCondition<S> | undefined
    ): Set<IdOf<S>> => {
      typeHistory.read(reader);
      if (condition === undefined || condition.isMatchAll()) {
        return table._collectAllIds();
      }
      // The table history drives subsequent membership changes. Tracking the indexes here
      // would also invalidate this selection when an unrelated bucket changes.
      return condition._execute(undefined);
    };

    const rebuildWithDiff = (
      reader: IReader,
      prevValue: ReadonlySet<IdOf<S>>,
      condition: StoreCondition<S> | undefined
    ): ReadonlySet<IdOf<S>> | WithDiff<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>> => {
      const nextSet = buildFromScratch(reader, condition);
      const diff = diffSets(prevValue, nextSet);
      if (diff !== undefined) {
        return WithDiff.of<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>>(nextSet, diff);
      }
      return prevValue;
    };

    return new ComputedValue<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>>(
      context,
      (reader, prevValue) => {
        const conditionChanged =
          dynamicCondition !== undefined && reader.hasChanged(dynamicCondition);
        const condition = dynamicCondition?.read(reader) ?? fixedCondition;

        if (ComputedValue.isUninitialized(prevValue)) {
          return buildFromScratch(reader, condition);
        }

        if (conditionChanged) {
          return rebuildWithDiff(reader, prevValue, condition);
        }

        const historyDiffs = reader.readDiff(typeHistory);
        if (historyDiffs === RESET_VALUE) {
          return rebuildWithDiff(reader, prevValue, condition);
        }

        const setConstructor = new IncrementalSetConstructor<IdOf<S>>(prevValue);
        const matches = (record: S): boolean =>
          condition === undefined || condition.isMatchAll() || condition.matches(record);

        for (let i = 0; i < historyDiffs.length; i++) {
          const changes = historyDiffs[i];

          for (const rawId in changes.added) {
            const added = changes.added[rawId as IdOf<S>];
            if (added.type === type && matches(added)) {
              setConstructor.add(added.id as IdOf<S>);
            }
          }

          for (const rawId in changes.updated) {
            const updated = changes.updated[rawId as IdOf<S>][1];
            if (updated.type === type) {
              if (matches(updated)) {
                setConstructor.add(updated.id as IdOf<S>);
              } else {
                setConstructor.remove(updated.id as IdOf<S>);
              }
            }
          }

          for (const rawId in changes.removed) {
            const removed = changes.removed[rawId as IdOf<S>];
            if (removed.type === type) {
              setConstructor.remove(removed.id as IdOf<S>);
            }
          }
        }

        const result = setConstructor.get();
        if (result === undefined) {
          return prevValue;
        }
        return WithDiff.of<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>>(
          result.value,
          result.diff
        );
      },
      {
        name: `ids:${this._name}`,
        historyLength: 50,
      }
    );
  }
}
