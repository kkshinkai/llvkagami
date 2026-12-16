import {
  ComputedValue,
  EMPTY_ARRAY,
  EqualityComparer,
  RESET_VALUE,
  WithDiff,
  type IIncrementalValue,
  type IncrementalContext,
  type IReader,
  type UNINITIALIZED,
  type WritableValue,
} from '@llvkagami/incremental-value';
import type { IDisposable } from '@llvkagami/lifecycle';
import type { AtomMap } from './atom-map.js';
import type { AnyRecord, IdOf } from './record.js';
import {
  createEmptyRecordsDiff,
  squashRecordDiffsMutableByType,
  type RecordsDiff,
} from './records-diff.js';
import {
  diffSets,
  IncrementalSetConstructor,
  type CollectionDiff,
} from './set-utils.js';
import { StoreIndex, StoreQuery, type IndexDiff, type IndexMap } from './store-query.js';
import type {
  StoreAfterChangeHandler,
  StoreAfterCreateHandler,
  StoreAfterDeleteHandler,
  StoreBeforeChangeHandler,
  StoreBeforeCreateHandler,
  StoreBeforeDeleteHandler,
  StoreSideEffectsRegistry,
} from './store-side-effects.js';

const ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

/**
 * @internal
 */
export function generateRandomUniquePart(length = 16): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj !== undefined && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(length);
    cryptoObj.getRandomValues(bytes);
    let out = '';
    for (let i = 0; i < length; i++) {
      out += ID_ALPHABET[bytes[i] & 63];
    }
    return out;
  }
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ID_ALPHABET[Math.floor(Math.random() * 64)];
  }
  return out;
}

/**
 * @internal
 */
export function formatRecordId<S extends AnyRecord>(
  type: S['type'],
  customUniquePart?: string
): IdOf<S> {
  return `${type}:${customUniquePart ?? generateRandomUniquePart()}` as IdOf<S>;
}

/**
 * @internal
 */
export function isRecordIdOfType<S extends AnyRecord>(
  type: S['type'],
  id: string | undefined
): id is IdOf<S> {
  return typeof id === 'string' && id.startsWith(`${type}:`);
}

/**
 * @internal
 */
export function parseRecordIdOfType<S extends AnyRecord>(
  type: S['type'],
  id: IdOf<S>
): string {
  if (!isRecordIdOfType<S>(type, id)) {
    throw new Error(`Record ID "${String(id)}" does not belong to record type "${type}".`);
  }
  return id.slice(type.length + 1);
}

/**
 * Per-record memoized derivation cache bound to a {@link Store} or {@link StoreTable}.
 *
 * Cached derivations are stored in a `WeakMap` keyed by each record's internal `WritableValue`
 * slot, so entries for deleted records are eligible for garbage collection automatically.
 */
export interface IComputedCache<TData, S extends AnyRecord> {
  /**
   * Evaluates and returns the derived data for `id`, subscribing `reader` to `id`'s cached
   * derivation when `reader` is defined (or to `id`'s insertion when currently absent), or
   * performing an explicit untracked evaluation when `reader` is `undefined`.
   */
  read(id: IdOf<S>, reader: IReader | undefined): TData | undefined;
}

/**
 * Configuration options for {@link Store.table}.
 */
export interface StoreTableOptions<S extends AnyRecord> {
  /**
   * Optional record equality comparer used for records of type `S` across `Store.put`,
   * `afterChange` deduplication, `RecordsDiff` squashing, and `StoreTable.records()` array
   * stabilization. Defaults to {@link EqualityComparer.strict}.
   */
  readonly isEqual?: EqualityComparer<S>;
}

/**
 * Options for {@link Store.createComputedCache} and {@link StoreTable.createComputedCache}.
 */
export interface CreateComputedCacheOptions<TData, S extends AnyRecord> {
  /**
   * Optional pre-derivation record comparator. When `areRecordsEqual(prev, next)` returns `true`,
   * `derive` is skipped and the previously cached result is retained.
   */
  readonly areRecordsEqual?: EqualityComparer<S>;

  /**
   * Optional post-derivation result comparator. When `areResultsEqual(prevResult, nextResult)`
   * returns `true`, the previous result reference is retained so downstream readers do not
   * re-evaluate.
   */
  readonly areResultsEqual?: EqualityComparer<TData>;
}

/**
 * Naming options for {@link StoreTable} indexes and queries.
 */
export interface StoreQueryOptions {
  /**
   * Optional diagnostic name passed to the underlying {@link ComputedValue}.
   */
  readonly name?: string;
}

/**
 * @internal
 */
export interface IStoreTableHost<R extends AnyRecord> {
  getContext(): IncrementalContext;
  readonly _records: AtomMap<IdOf<R>, R>;
  readonly _history: WritableValue<number, RecordsDiff<R>>;
  readonly _sideEffects: StoreSideEffectsRegistry<R>;
  createComputedCache<TData, S extends R = R>(
    name: string,
    derive: (record: S, reader: IReader) => TData | undefined,
    options?: CreateComputedCacheOptions<TData, S>,
    filterType?: S['type']
  ): IComputedCache<TData, S>;
  createCache<TData, S extends R = R>(
    create: (
      id: IdOf<S>,
      recordValue: IIncrementalValue<S | UNINITIALIZED>
    ) => IIncrementalValue<TData>,
    filterType?: S['type']
  ): IComputedCache<TData, S>;
}

export class StoreTable<S extends AnyRecord> {
  private readonly _host: IStoreTableHost<any>;
  private readonly _type: S['type'];
  private _recordEquals: EqualityComparer<S>;
  private _hasCustomEquals: boolean;
  private _filteredHistory: ComputedValue<number, RecordsDiff<S>> | undefined;

  /**
   * @internal
   */
  public constructor(
    host: IStoreTableHost<any>,
    type: S['type'],
    options?: StoreTableOptions<S>
  ) {
    this._host = host;
    this._type = type;
    this._recordEquals = options?.isEqual ?? EqualityComparer.strict;
    this._hasCustomEquals = options?.isEqual !== undefined;
  }

  /**
   * @internal
   */
  public _configureEquals(isEqual: EqualityComparer<S>): void {
    if (this._hasCustomEquals && this._recordEquals !== isEqual) {
      throw new Error(
        `StoreTable "${this._type}" is already configured with a different isEqual comparer.`
      );
    }
    this._recordEquals = isEqual;
    this._hasCustomEquals = true;
  }

  /**
   * @internal
   */
  public _areRecordsEqual(a: S, b: S): boolean {
    return this._recordEquals(a, b);
  }

  /**
   * Returns the record `type` discriminator managed by this table view.
   */
  public getType(): S['type'] {
    return this._type;
  }

  /**
   * Generates a branded `RecordId<S>` of the form `<type>:<uniquePart>`.
   */
  public createId(customUniquePart?: string): IdOf<S> {
    return formatRecordId<S>(this._type, customUniquePart);
  }

  /**
   * Type guard returning `true` when `id` is a string starting with `<type>:`.
   */
  public isId(id?: string): id is IdOf<S> {
    return isRecordIdOfType<S>(this._type, id);
  }

  /**
   * Extracts the `<uniquePart>` suffix after `<type>:`, throwing if `id` does not belong to this
   * table's record type.
   */
  public parseId(id: IdOf<S>): string {
    return parseRecordIdOfType<S>(this._type, id);
  }

  /**
   * Returns a cached {@link ComputedValue} tracking a strictly increasing counter whose diff
   * history contains only squashed {@link RecordsDiff} entries for records of type `S`.
   *
   * Mutations to other record types do not advance this value; rolled-back transactions that
   * mutated the store advance the counter with a {@link RESET_VALUE} diff so downstream indexes
   * and queries rebuild cleanly rather than retaining rolled-back state.
   */
  public history(): ComputedValue<number, RecordsDiff<S>> {
    if (this._filteredHistory !== undefined) {
      return this._filteredHistory;
    }

    const context = this._host.getContext();
    const storeHistory = this._host._history;
    const type = this._type;

    this._filteredHistory = new ComputedValue<number, RecordsDiff<S>>(
      context,
      (reader, lastValue) => {
        const currentStoreVersion = storeHistory.read(reader);
        if (ComputedValue.isUninitialized(lastValue)) {
          return currentStoreVersion;
        }

        // Must strictly increase on every reset or relevant change so rolled-back transactions
        // whose store history version wound back to `lastValue` still invalidate downstream
        // indexes and queries (`QH4`).
        const nextCounter = Math.max(currentStoreVersion, lastValue + 1);
        const diffs = reader.readDiff(storeHistory);
        if (diffs === RESET_VALUE) {
          return nextCounter;
        }

        const filteredDiff = createEmptyRecordsDiff<S>();
        const netSizeChange = squashRecordDiffsMutableByType<any, S>(
          filteredDiff,
          diffs,
          type,
          (a, b) => this._recordEquals(a, b)
        );
        if (netSizeChange !== 0) {
          return WithDiff.of(nextCounter, filteredDiff);
        }
        return lastValue;
      },
      {
        name: `filterHistory:${type}`,
        historyLength: 100,
      }
    );

    return this._filteredHistory;
  }

  /**
   * Creates an incremental secondary {@link StoreIndex} keyed by `extractor(record)`.
   *
   * `extractor` may invoke public methods on immutable `class` records (reading private fields) or
   * access deeply nested properties on plain objects. Records where `extractor(record)` returns
   * `undefined` are excluded from the index.
   */
  public index<TKey>(
    extractor: (record: S) => TKey | undefined,
    options?: StoreQueryOptions
  ): StoreIndex<S, Exclude<TKey, undefined>> {
    type TIndexedKey = Exclude<TKey, undefined>;
    const context = this._host.getContext();
    const recordMap = this._host._records;
    const type = this._type;
    const typeHistory = this.history();
    const typedExtractor = extractor as (record: S) => TIndexedKey | undefined;

    const buildFromScratch = (reader: IReader): Map<TIndexedKey, Set<IdOf<S>>> => {
      // Capture `typeHistory` on initial build so subsequent evaluations receive incremental diffs.
      typeHistory.read(reader);
      const result = new Map<TIndexedKey, Set<IdOf<S>>>();
      for (const record of recordMap.readValues(undefined)) {
        if (record.type === type) {
          const typedRecord = record as S;
          const value = typedExtractor(typedRecord);
          if (value !== undefined) {
            let bucket = result.get(value);
            if (bucket === undefined) {
              bucket = new Set<IdOf<S>>();
              result.set(value, bucket);
            }
            bucket.add(typedRecord.id as IdOf<S>);
          }
        }
      }
      return result;
    };

    const indexName = options?.name ?? `index:${type}:${extractor.name || 'anonymous'}`;

    return new StoreIndex<S, TIndexedKey>(
      context,
      type,
      typedExtractor,
      (reader, prevValue) => {
        if (ComputedValue.isUninitialized(prevValue)) {
          return buildFromScratch(reader);
        }

        const historyDiffs = reader.readDiff(typeHistory);
        if (historyDiffs === RESET_VALUE) {
          return buildFromScratch(reader);
        }

        const setConstructors = new Map<TIndexedKey, IncrementalSetConstructor<IdOf<S>>>();
        const getSetConstructor = (value: TIndexedKey): IncrementalSetConstructor<IdOf<S>> => {
          let ctor = setConstructors.get(value);
          if (ctor === undefined) {
            ctor = new IncrementalSetConstructor<IdOf<S>>(prevValue.get(value) ?? new Set());
            setConstructors.set(value, ctor);
          }
          return ctor;
        };

        for (let i = 0; i < historyDiffs.length; i++) {
          const changes = historyDiffs[i];

          for (const rawId in changes.added) {
            const record = changes.added[rawId as IdOf<S>];
            if (record.type === type) {
              const value = typedExtractor(record);
              if (value !== undefined) {
                getSetConstructor(value).add(record.id as IdOf<S>);
              }
            }
          }

          for (const rawId in changes.updated) {
            const [from, to] = changes.updated[rawId as IdOf<S>];
            if (to.type === type) {
              const prevKey = typedExtractor(from);
              const nextKey = typedExtractor(to);
              if (!EqualityComparer.strict(prevKey, nextKey)) {
                if (prevKey !== undefined) {
                  getSetConstructor(prevKey).remove(to.id as IdOf<S>);
                }
                if (nextKey !== undefined) {
                  getSetConstructor(nextKey).add(to.id as IdOf<S>);
                }
              }
            }
          }

          for (const rawId in changes.removed) {
            const record = changes.removed[rawId as IdOf<S>];
            if (record.type === type) {
              const value = typedExtractor(record);
              if (value !== undefined) {
                getSetConstructor(value).remove(record.id as IdOf<S>);
              }
            }
          }
        }

        let nextMap: Map<TIndexedKey, ReadonlySet<IdOf<S>>> | undefined;
        let nextDiff: Map<TIndexedKey, CollectionDiff<IdOf<S>>> | undefined;

        for (const [key, ctor] of setConstructors) {
          const result = ctor.get();
          if (result === undefined) {
            continue;
          }
          nextMap ??= new Map(prevValue);
          nextDiff ??= new Map();
          if (result.value.size === 0) {
            nextMap.delete(key);
          } else {
            nextMap.set(key, result.value);
          }
          nextDiff.set(key, result.diff);
        }

        if (nextMap !== undefined && nextDiff !== undefined) {
          return WithDiff.of<IndexMap<S, TIndexedKey>, IndexDiff<S, TIndexedKey>>(
            nextMap,
            nextDiff
          );
        }

        return prevValue;
      },
      {
        name: indexName,
        historyLength: 100,
      }
    );
  }

  /**
   * Returns a reactive {@link ComputedValue} holding the set of record IDs of type `S` matching
   * `queryCreator(reader)` (or all record IDs of type `S` when `queryCreator` is omitted or returns
   * `undefined` / `StoreQuery.all()`), together with {@link CollectionDiff} history.
   */
  public ids(
    queryCreator?: (reader: IReader) => StoreQuery<S> | undefined,
    options?: StoreQueryOptions
  ): ComputedValue<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>> {
    const context = this._host.getContext();
    const recordMap = this._host._records;
    const type = this._type;
    const typeHistory = this.history();
    const baseName = options?.name ?? `ids:${type}`;

    const cachedQuery =
      queryCreator !== undefined
        ? new ComputedValue<StoreQuery<S> | undefined>(
            context,
            (reader) => {
              const q = queryCreator(reader);
              q?._validateOwner(context, type);
              return q;
            },
            {
              name: `ids_query:${baseName}`,
              isEqual: EqualityComparer.forNullable(
                EqualityComparer.forEquatable<StoreQuery<S>>()
              ),
            }
          )
        : undefined;

    const collectAllIdsOfType = (): Set<IdOf<S>> => {
      const allIds = new Set<IdOf<S>>();
      for (const record of recordMap.readValues(undefined)) {
        if (record.type === type) {
          allIds.add(record.id as IdOf<S>);
        }
      }
      return allIds;
    };

    const buildFromScratch = (
      reader: IReader,
      query: StoreQuery<S> | undefined
    ): Set<IdOf<S>> => {
      typeHistory.read(reader);
      if (query === undefined || query.isMatchAll()) {
        return collectAllIdsOfType();
      }
      return query._execute();
    };

    const rebuildWithDiff = (
      reader: IReader,
      prevValue: ReadonlySet<IdOf<S>>,
      query: StoreQuery<S> | undefined
    ): ReadonlySet<IdOf<S>> | WithDiff<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>> => {
      const nextSet = buildFromScratch(reader, query);
      const diff = diffSets(prevValue, nextSet);
      if (diff !== undefined) {
        return WithDiff.of<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>>(nextSet, diff);
      }
      return prevValue;
    };

    return new ComputedValue<ReadonlySet<IdOf<S>>, CollectionDiff<IdOf<S>>>(
      context,
      (reader, prevValue) => {
        const queryChanged = cachedQuery !== undefined && reader.hasChanged(cachedQuery);
        const query = cachedQuery !== undefined ? cachedQuery.read(reader) : undefined;

        if (ComputedValue.isUninitialized(prevValue)) {
          return buildFromScratch(reader, query);
        }

        if (queryChanged) {
          return rebuildWithDiff(reader, prevValue, query);
        }

        const historyDiffs = reader.readDiff(typeHistory);
        if (historyDiffs === RESET_VALUE) {
          return rebuildWithDiff(reader, prevValue, query);
        }

        const setConstructor = new IncrementalSetConstructor<IdOf<S>>(prevValue);
        const matches = (record: S): boolean =>
          query === undefined || query.isMatchAll() ? true : query.matches(record);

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
        name: `query:${baseName}`,
        historyLength: 50,
      }
    );
  }

  /**
   * Returns a reactive {@link ComputedValue} holding all records of type `S` matching
   * `queryCreator(reader)` (or all records of type `S` when `queryCreator` is omitted).
   *
   * Subscribes to both the matching ID set and each matching record's slot so non-indexed field
   * updates on matching records refresh the array, while shallow array equality retains the
   * previous array reference when members are unchanged.
   */
  public records(
    queryCreator?: (reader: IReader) => StoreQuery<S> | undefined,
    options?: StoreQueryOptions
  ): ComputedValue<readonly S[]> {
    const context = this._host.getContext();
    const recordMap = this._host._records;
    const baseName = options?.name ?? `records:${this._type}`;
    const matchingIds = this.ids(queryCreator, { name: `ids:${baseName}` });

    return new ComputedValue<readonly S[]>(
      context,
      (reader) => {
        const idSet = matchingIds.read(reader);
        if (idSet.size === 0) {
          return EMPTY_ARRAY as readonly S[];
        }
        const out: S[] = [];
        for (const id of idSet) {
          const record = recordMap.read(id, reader);
          if (record !== undefined) {
            out.push(record as S);
          }
        }
        return out;
      },
      {
        name: baseName,
        isEqual: EqualityComparer.forArray((a, b) => this._recordEquals(a, b)),
      }
    );
  }

  /**
   * Returns a reactive {@link ComputedValue} holding the first record of type `S` matching
   * `queryCreator(reader)`, or `undefined` when no record matches.
   */
  public record(
    queryCreator?: (reader: IReader) => StoreQuery<S> | undefined,
    options?: StoreQueryOptions
  ): ComputedValue<S | undefined> {
    const context = this._host.getContext();
    const recordMap = this._host._records;
    const baseName = options?.name ?? `record:${this._type}`;
    const matchingIds = this.ids(queryCreator, { name: `ids:${baseName}` });

    return new ComputedValue<S | undefined>(
      context,
      (reader) => {
        for (const id of matchingIds.read(reader)) {
          return recordMap.read(id, reader) as S | undefined;
        }
        return undefined;
      },
      {
        name: baseName,
      }
    );
  }

  /**
   * Executes a one-shot, untracked query against the store's current state without creating a
   * {@link ComputedValue} or capturing dependencies.
   *
   * Returns the shared `EMPTY_ARRAY` when no records match.
   */
  public exec(query?: StoreQuery<S>): readonly S[] {
    const recordMap = this._host._records;
    const type = this._type;

    if (query === undefined || query.isMatchAll()) {
      const all: S[] = [];
      for (const record of recordMap.readValues(undefined)) {
        if (record.type === type) {
          all.push(record as S);
        }
      }
      return all.length === 0 ? (EMPTY_ARRAY as readonly S[]) : all;
    }

    query._validateOwner(this._host.getContext(), type);
    const matchedIds = query._execute();
    if (matchedIds.size === 0) {
      return EMPTY_ARRAY as readonly S[];
    }
    const results: S[] = [];
    for (const id of matchedIds) {
      const record = recordMap.read(id, undefined);
      if (record !== undefined && record.type === type) {
        results.push(record as S);
      }
    }
    return results.length === 0 ? (EMPTY_ARRAY as readonly S[]) : results;
  }

  /**
   * Registers a synchronous interceptor called before a record of type `S` is created.
   */
  public onBeforeCreate(handler: StoreBeforeCreateHandler<S>): IDisposable {
    return this._host._sideEffects.registerBeforeCreate(this._type, handler);
  }

  /**
   * Registers a side-effect handler called during commit flush after a record of type `S` is
   * created.
   */
  public onAfterCreate(handler: StoreAfterCreateHandler<S>): IDisposable {
    return this._host._sideEffects.registerAfterCreate(this._type, handler);
  }

  /**
   * Registers a synchronous interceptor called before an existing record of type `S` is updated.
   */
  public onBeforeChange(handler: StoreBeforeChangeHandler<S>): IDisposable {
    return this._host._sideEffects.registerBeforeChange(this._type, handler);
  }

  /**
   * Registers a side-effect handler called during commit flush after an existing record of type `S`
   * is updated to an unequal value.
   */
  public onAfterChange(handler: StoreAfterChangeHandler<S>): IDisposable {
    return this._host._sideEffects.registerAfterChange(this._type, handler);
  }

  /**
   * Registers a synchronous interceptor called before an existing record of type `S` is deleted.
   * Return `false` to block deletion of that record.
   */
  public onBeforeDelete(handler: StoreBeforeDeleteHandler<S>): IDisposable {
    return this._host._sideEffects.registerBeforeDelete(this._type, handler);
  }

  /**
   * Registers a side-effect handler called during commit flush after an existing record of type `S`
   * is deleted.
   */
  public onAfterDelete(handler: StoreAfterDeleteHandler<S>): IDisposable {
    return this._host._sideEffects.registerAfterDelete(this._type, handler);
  }

  /**
   * Creates a per-record memoized derivation cache scoped to records of type `S`.
   */
  public createComputedCache<TData>(
    name: string,
    derive: (record: S, reader: IReader) => TData | undefined,
    options?: CreateComputedCacheOptions<TData, S>
  ): IComputedCache<TData, S> {
    return this._host.createComputedCache<TData, S>(name, derive, options, this._type);
  }

  /**
   * Low-level per-record cache factory scoped to records of type `S`.
   */
  public createCache<TData>(
    create: (
      id: IdOf<S>,
      recordValue: IIncrementalValue<S | UNINITIALIZED>
    ) => IIncrementalValue<TData>
  ): IComputedCache<TData, S> {
    return this._host.createCache<TData, S>(create, this._type);
  }
}
