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
import { IncrementalSetConstructor, type CollectionDiff } from './set-utils.js';
import type { StoreCondition } from './store-condition.js';
import {
  StoreIndex,
  StoreMultiValueIndex,
  type IndexComputation,
  type IndexDiff,
  type IndexMap,
} from './store-index.js';
import { StoreQuery } from './store-query.js';
import type {
  StoreDidCreateHandler,
  StoreDidDeleteHandler,
  StoreDidUpdateHandler,
  StoreSideEffectsRegistry,
  StoreWillCreateHandler,
  StoreWillDeleteHandler,
  StoreWillUpdateHandler,
} from './store-side-effects.js';

type IndexEntryVisitor<S extends AnyRecord, TKey> = (key: TKey, id: IdOf<S>) => void;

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
 * Configuration options for {@link Store.getTable}.
 */
export interface StoreTableOptions<S extends AnyRecord> {
  /**
   * Optional record equality comparer used for records of type `S` across `Store.put`,
   * `onDidUpdate` deduplication, `RecordsDiff` squashing and query result stabilization.
   * Defaults to {@link EqualityComparer.strict}.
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

/**
 * The shared view of one record type in a {@link Store}. Obtain it with {@link Store.getTable}.
 * Create indexes once and reuse them across conditions. For a repeated selection, retain a
 * {@link StoreQuery} on the model or view. All reads take an explicit reader or `undefined`.
 *
 * @example
 * ```ts
 * // The file index covers both bookmarks and breakpoints.
 * const markers = store.getTable(AbstractMarker);
 * const byFile = markers.createIndex(marker => marker.getFilePath());
 * const inMain = markers.readRecords(byFile.equalTo('Main.java'), undefined);
 * ```
 */
export class StoreTable<S extends AnyRecord> {
  private readonly _host: IStoreTableHost<any>;
  private readonly _type: S['type'];
  private _recordEquals: EqualityComparer<S>;
  private _hasCustomEquals: boolean;
  private _allQuery: StoreQuery<S> | undefined;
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
   * Returns the incremental context shared by the owning store and this table's indexes.
   */
  public getContext(): IncrementalContext {
    return this._host.getContext();
  }

  /**
   * Returns the record `type` discriminator managed by this table view.
   */
  public getType(): S['type'] {
    return this._type;
  }

  /**
   * Generates an `IdOf<S>` of the form `<type>:<uniquePart>`. Custom suffixes must be
   * unique across all subclasses in this table.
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
   * Creates a new incremental secondary {@link StoreIndex} keyed by `extractor(record)`.
   * Reuse it across reads. Each call produces an independent index local to this table.
   *
   * `extractor` may invoke public methods on immutable `class` records (reading private fields) or
   * access deeply nested properties on plain objects. Records where `extractor(record)` returns
   * `undefined` are excluded from the index. The result type of a record query remains
   * the table's record type, even when only one subclass supplies keys.
   *
   * @example
   * ```ts
   * const byEnabled = markers.createIndex(marker =>
   *   marker instanceof Breakpoint ? marker.isEnabled() : undefined
   * );
   * const disabled = markers.readIds(byEnabled.equalTo(false), reader);
   * ```
   */
  public createIndex<TKey>(
    extractor: (record: S) => TKey | undefined,
    options?: StoreQueryOptions
  ): StoreIndex<S, Exclude<TKey, undefined>> {
    type TIndexedKey = Exclude<TKey, undefined>;
    const extract = extractor as (record: S) => TIndexedKey | undefined;
    const compute = this._createIndexComputation<TIndexedKey>(
      (record, visit) => {
        const key = extract(record);
        if (key !== undefined) {
          visit(key, record.id);
        }
      },
      (from, to, remove, add) => {
        const previous = extract(from);
        const next = extract(to);
        if (!EqualityComparer.strict(previous, next)) {
          if (previous !== undefined) {
            remove(previous, to.id);
          }
          if (next !== undefined) {
            add(next, to.id);
          }
        }
      }
    );
    return new StoreIndex(this, extract, compute, {
      name: options?.name ?? `index:${this._type}:${extractor.name || 'anonymous'}`,
      historyLength: 100,
    });
  }

  /**
   * Creates a lazy secondary index with one entry per distinct key supplied by a record.
   * Keep the index on the model and reuse it across reads. Each call creates an independent
   * index owned by this table. It uses the same history and rollback rules as {@link createIndex}.
   *
   * The extractor must depend only on the immutable record. Return an array, a set or a fresh
   * iterable on each call. An empty iterable or `undefined` excludes the record. Individual
   * `undefined` entries are skipped. Keys use JavaScript `Map` equality, so duplicate values and
   * key order have no effect on membership. Wrap a single string in an array to keep it intact.
   *
   * @example
   * ```ts
   * const files = store.getTable(SourceFile);
   * const byImport = files.createMultiValueIndex(file => file.getImportedModuleNames());
   * const byProject = files.createIndex(file => file.getProjectId());
   * const usesEvent = byImport.contains('@llvkagami/event');
   * const references = files.readRecords(usesEvent, reader);
   * const inProject = files.createQuery(usesEvent.and(byProject.equalTo(projectId)));
   * ```
   */
  public createMultiValueIndex<TKey>(
    extractor: (record: S) => Iterable<TKey | undefined> | undefined,
    options?: StoreQueryOptions
  ): StoreMultiValueIndex<S, Exclude<TKey, undefined>> {
    type TIndexedKey = Exclude<TKey, undefined>;
    const extract = extractor as (record: S) => Iterable<TIndexedKey | undefined> | undefined;
    const compute = this._createIndexComputation<TIndexedKey>(
      (record, visit) => {
        const keys = extract(record);
        if (keys !== undefined) {
          for (const key of keys) {
            if (key !== undefined) {
              visit(key, record.id);
            }
          }
        }
      },
      (from, to, remove, add) => {
        const previous = extract(from);
        const next = extract(to);
        if (previous === next) {
          return;
        }

        // Touch only changed keys. Removing and re-adding a shared key would copy its ID set.
        const before = previous instanceof Set ? previous : new Set(previous);
        const after = next instanceof Set ? next : new Set(next);
        for (const key of before) {
          if (key !== undefined && !after.has(key)) {
            remove(key, to.id);
          }
        }
        for (const key of after) {
          if (key !== undefined && !before.has(key)) {
            add(key, to.id);
          }
        }
      }
    );
    return new StoreMultiValueIndex(this, extract, compute, {
      name: options?.name ?? `multiValueIndex:${this._type}:${extractor.name || 'anonymous'}`,
      historyLength: 100,
    });
  }

  private _createIndexComputation<TKey>(
    visitKeys: (record: S, visit: IndexEntryVisitor<S, TKey>) => void,
    visitChanges: (
      from: S,
      to: S,
      remove: IndexEntryVisitor<S, TKey>,
      add: IndexEntryVisitor<S, TKey>
    ) => void
  ): IndexComputation<S, TKey> {
    const recordMap = this._host._records;
    const type = this._type;
    const typeHistory = this.history();

    const buildFromScratch = (reader: IReader): Map<TKey, Set<IdOf<S>>> => {
      // Capture typeHistory on initial build so subsequent evaluations receive incremental diffs.
      typeHistory.read(reader);
      const result = new Map<TKey, Set<IdOf<S>>>();
      const add: IndexEntryVisitor<S, TKey> = (key, id) => {
        let bucket = result.get(key);
        if (bucket === undefined) {
          bucket = new Set<IdOf<S>>();
          result.set(key, bucket);
        }
        bucket.add(id);
      };
      for (const record of recordMap.readValues(undefined)) {
        if (record.type === type) {
          visitKeys(record as S, add);
        }
      }
      return result;
    };

    return (reader, prevValue) => {
      if (ComputedValue.isUninitialized(prevValue)) {
        return buildFromScratch(reader);
      }

      const historyDiffs = reader.readDiff(typeHistory);
      if (historyDiffs === RESET_VALUE) {
        return buildFromScratch(reader);
      }

      const setConstructors = new Map<TKey, IncrementalSetConstructor<IdOf<S>>>();
      const getSetConstructor = (value: TKey): IncrementalSetConstructor<IdOf<S>> => {
        let ctor = setConstructors.get(value);
        if (ctor === undefined) {
          ctor = new IncrementalSetConstructor<IdOf<S>>(prevValue.get(value) ?? new Set());
          setConstructors.set(value, ctor);
        }
        return ctor;
      };

      const add: IndexEntryVisitor<S, TKey> = (key, id) => getSetConstructor(key).add(id);
      const remove: IndexEntryVisitor<S, TKey> = (key, id) => getSetConstructor(key).remove(id);

      for (let i = 0; i < historyDiffs.length; i++) {
        const changes = historyDiffs[i];

        for (const rawId in changes.added) {
          const record = changes.added[rawId as IdOf<S>];
          if (record.type === type) {
            visitKeys(record, add);
          }
        }

        for (const rawId in changes.updated) {
          const [from, to] = changes.updated[rawId as IdOf<S>];
          if (to.type === type) {
            visitChanges(from, to, remove, add);
          }
        }

        for (const rawId in changes.removed) {
          const record = changes.removed[rawId as IdOf<S>];
          if (record.type === type) {
            visitKeys(record, remove);
          }
        }
      }

      let nextMap: Map<TKey, ReadonlySet<IdOf<S>>> | undefined;
      let nextDiff: Map<TKey, CollectionDiff<IdOf<S>>> | undefined;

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
        return WithDiff.of<IndexMap<S, TKey>, IndexDiff<S, TKey>>(nextMap, nextDiff);
      }

      return prevValue;
    };
  }

  /**
   * Creates a reusable query for a fixed condition or a reactive condition builder.
   * A missing condition or a builder returning `undefined` selects the entire table.
   * Every index must belong to this table. Fixed conditions are checked immediately and
   * dynamic ones each time the builder runs. Keep the query to reuse its incremental state.
   *
   * @example
   * ```ts
   * const main = markers.createQuery(byFile.equalTo('Main.java'));
   * const visible = markers.createQuery(reader => byFile.equalTo(activeFilePath.read(reader)));
   * const first = visible.readFirstRecord(undefined);
   * ```
   */
  public createQuery(
    condition?: StoreCondition<S> | ((reader: IReader) => StoreCondition<S> | undefined),
    options?: StoreQueryOptions
  ): StoreQuery<S> {
    return new StoreQuery(this, condition, options);
  }

  /**
   * Reads the cached set of all IDs in this table. A tracked read observes membership only.
   * Treat the returned set as immutable.
   */
  public readAllIds(reader: IReader | undefined): ReadonlySet<IdOf<S>> {
    return this._getAllQuery().readIds(reader);
  }

  /**
   * Reads the cached array of all records in this table. The table shares one lazy query
   * across full-table reads. Pass `undefined` for an untracked snapshot.
   */
  public readAllRecords(reader: IReader | undefined): readonly S[] {
    return this._getAllQuery().readRecords(reader);
  }

  /**
   * Evaluates a condition immediately. When supplied, `reader` tracks the indexes consulted
   * during evaluation, including an empty bucket. Changes to other buckets can also invalidate
   * this read. Use {@link createQuery} for a stable set with its own membership history.
   */
  public readIds(
    condition: StoreCondition<S>,
    reader: IReader | undefined
  ): ReadonlySet<IdOf<S>> {
    if (condition.isMatchAll()) {
      return this.readAllIds(reader);
    }
    condition._validateOwner(this);
    return condition._execute(reader);
  }

  /**
   * Reads the matching records immediately without constructing a per-condition query.
   * The reader observes both the indexes and the matching records, including changes to
   * non-indexed fields. Pass `undefined` to read without subscribing.
   *
   * @example
   * ```ts
   * const inFile = markers.readRecords(byFile.equalTo(filePath), reader);
   * ```
   */
  public readRecords(condition: StoreCondition<S>, reader: IReader | undefined): readonly S[] {
    if (condition.isMatchAll()) {
      return this.readAllRecords(reader);
    }
    return this._readRecordsByIds(this.readIds(condition, reader), reader);
  }

  /**
   * Reads the first match in ID iteration order or `undefined`, without loading other matching
   * records. No sort order is guaranteed.
   */
  public readFirstRecord(condition: StoreCondition<S>, reader: IReader | undefined): S | undefined {
    if (condition.isMatchAll()) {
      return this._getAllQuery().readFirstRecord(reader);
    }
    return this._readFirstRecordByIds(this.readIds(condition, reader), reader);
  }

  /** @internal */
  public _collectAllIds(): Set<IdOf<S>> {
    const allIds = new Set<IdOf<S>>();
    for (const record of this._host._records.readValues(undefined)) {
      if (record.type === this._type) {
        allIds.add(record.id as IdOf<S>);
      }
    }
    return allIds;
  }

  /** @internal */
  public _readRecordsByIds(ids: ReadonlySet<IdOf<S>>, reader: IReader | undefined): readonly S[] {
    if (ids.size === 0) {
      return EMPTY_ARRAY as readonly S[];
    }
    const records: S[] = [];
    for (const id of ids) {
      const record = this._host._records.read(id, reader);
      if (record !== undefined && record.type === this._type) {
        records.push(record as S);
      }
    }
    return records.length === 0 ? (EMPTY_ARRAY as readonly S[]) : records;
  }

  /** @internal */
  public _readFirstRecordByIds(
    ids: ReadonlySet<IdOf<S>>,
    reader: IReader | undefined
  ): S | undefined {
    for (const id of ids) {
      return this._host._records.read(id, reader) as S | undefined;
    }
    return undefined;
  }

  /**
   * Intercepts a new record before insertion. Return the record to store. Interceptors run
   * in registration order and each sees the previous result. Dispose the returned subscription
   * to remove the interceptor.
   *
   * @example
   * ```ts
   * const subscription = comments.onWillCreate((comment, source) =>
   *   source === 'user' ? comment.withText(comment.getText().trim()) : comment
   * );
   * ```
   */
  public onWillCreate(handler: StoreWillCreateHandler<S>): IDisposable {
    return this._host._sideEffects.registerWillCreate(this._type, handler);
  }

  /**
   * Runs inside the transaction after a record is created. The handler sees the final record
   * for this pass. A creation followed by deletion in the same pass produces no notification.
   * Dispose the returned subscription to stop listening.
   */
  public onDidCreate(handler: StoreDidCreateHandler<S>): IDisposable {
    return this._host._sideEffects.registerDidCreate(this._type, handler);
  }

  /**
   * Intercepts each proposed update. Return the next record to accept it, a replacement to
   * adjust it, or the previous record to cancel it. Dispose the subscription to remove the hook.
   *
   * @example
   * ```ts
   * const subscription = comments.onWillUpdate((previous, next) =>
   *   previous.isLocked() ? previous : next
   * );
   * ```
   */
  public onWillUpdate(handler: StoreWillUpdateHandler<S>): IDisposable {
    return this._host._sideEffects.registerWillUpdate(this._type, handler);
  }

  /**
   * Runs inside the transaction with the original and final record for this pass. Equal values
   * under the table's comparer are skipped. Dispose the subscription to stop listening.
   */
  public onDidUpdate(handler: StoreDidUpdateHandler<S>): IDisposable {
    return this._host._sideEffects.registerDidUpdate(this._type, handler);
  }

  /**
   * Intercepts each deletion. Return `false` to keep this record and continue processing other
   * IDs in the same call. Dispose the subscription to remove the interceptor.
   */
  public onWillDelete(handler: StoreWillDeleteHandler<S>): IDisposable {
    return this._host._sideEffects.registerWillDelete(this._type, handler);
  }

  /**
   * Runs inside the transaction with the removed record. Writes made here join the transaction
   * and settle before `Store.onWillCommit`. Dispose the subscription to stop listening.
   *
   * @example
   * ```ts
   * const subscription = files.onDidDelete((file) => {
   *   store.remove([...markers.readIds(byFile.equalTo(file.path), undefined)]);
   * });
   * ```
   */
  public onDidDelete(handler: StoreDidDeleteHandler<S>): IDisposable {
    return this._host._sideEffects.registerDidDelete(this._type, handler);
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

  private _getAllQuery(): StoreQuery<S> {
    this._allQuery ??= this.createQuery();
    return this._allQuery;
  }
}
