import { Emitter, type Event } from '@llvkagami/event';
import {
  ComputedValue,
  Reaction,
  UNINITIALIZED,
  WritableValue,
  type EqualityComparer,
  type IIncrementalValue,
  type IIncrementalValueWithDiff,
  type IncrementalContext,
  type IReader,
  type IScheduler,
  type ITransactionScope,
  type Transaction,
} from '@llvkagami/incremental-value';
import { AbstractDisposable, toDisposable, type IDisposable } from '@llvkagami/lifecycle';
import { AtomMap } from './atom-map.js';
import {
  resolveRecordType,
  type AnyRecord,
  type IdOf,
  type RecordClass,
  type RecordFromId,
} from './record.js';
import {
  createEmptyRecordsDiff,
  hasAnyKey,
  squashRecordDiffs,
  type RecordsDiff,
} from './records-diff.js';
import {
  StoreSideEffectsRegistry,
  type ChangeSource,
  type StoreOperationCompleteHandler,
} from './store-side-effects.js';
import {
  formatRecordId,
  isRecordIdOfType,
  parseRecordIdOfType,
  StoreTable,
  type CreateComputedCacheOptions,
  type IComputedCache,
  type IStoreTableHost,
  type StoreTableOptions,
} from './store-table.js';

const DELETED_RECORD: unique symbol = Symbol('DELETED_RECORD');

const JOINED_STORE_TRANSACTION_SCOPE: ITransactionScope = Object.freeze({
  commit(): void {},
  dispose(): void {},
});

// A subclass can inherit the discriminator of a wider table. An open Store<AnyRecord>
// has no declared members for a specific discriminator, so keep the caller's record type.
type TableRecord<R extends AnyRecord, S extends R, TType extends S['type'] = S['type']> =
  Extract<R, { type: TType }> extends never ? S : Extract<R, { type: TType }>;

/**
 * Committed or pending history change-set paired with its {@link ChangeSource}.
 */
export interface HistoryEntry<R extends AnyRecord = AnyRecord> {
  readonly changes: RecordsDiff<R>;
  readonly source: ChangeSource;
}

/**
 * Configuration options for {@link Store}.
 */
export interface StoreOptions<R extends AnyRecord = AnyRecord> {
  /**
   * Optional diagnostic name prefix for internal reactive atoms and reactions.
   */
  readonly name?: string;

  /**
   * Optional initial records loaded into the store at construction without firing side-effect
   * handlers or history events.
   */
  readonly initialRecords?: Iterable<R>;

  /**
   * Optional scheduler controlling when accumulated {@link Store.onDidChange} history entries
   * flush.
   *
   * When omitted, `onDidChange` flushes synchronously as soon as the outermost transaction commits.
   * Pass an {@link IScheduler} (such as `new EventScheduler(onAnimationFrame)`) to coalesce
   * multiple committed transactions into a single scheduled delivery turn.
   */
  readonly historyScheduler?: IScheduler;
}

/**
 * Options for {@link Store.beginTransaction}.
 */
export interface StoreTransactionOptions {
  /**
   * Origin attributed to changes made directly in this transaction.
   *
   * Defaults to `'user'` (or inherits `'remote'` when nested inside an active `'remote'`
   * transaction). Passing `{ source: 'remote' }` while already inside an active `'user'`
   * transaction throws an `Error`.
   */
  readonly source?: ChangeSource;

  /**
   * Controls whether side-effect handlers (`before*`, `after*`, `operationComplete`) run.
   * Defaults to `true`.
   *
   * - Top-level `runSideEffects: false` bypasses `before*`, `after*`, and `operationComplete`.
   * - Nested `runSideEffects: false` inside an enabled outer transaction bypasses `before*` during
   *   the nested scope while folding its `after*` events into the outer flush on `commit()`.
   * - Cannot re-enable side effects if disabled globally or by an enclosing transaction.
   */
  readonly runSideEffects?: boolean;
}

/**
 * Options for {@link Store.applyDiff}.
 */
export interface ApplyDiffOptions {
  /**
   * Controls whether side-effect handlers run while applying `diff`. Defaults to `true`.
   */
  readonly runSideEffects?: boolean;

  /**
   * Optional change source when `applyDiff` opens a new transaction.
   */
  readonly source?: ChangeSource;
}

interface AfterEventRecord<R extends AnyRecord> {
  before: R | null;
  after: R | null;
}

interface StoreTransactionFrame<R extends AnyRecord> {
  readonly parent: StoreTransactionFrame<R> | null;
  readonly contextTx: Transaction;
  readonly afterEvents: Map<IdOf<R>, AfterEventRecord<R>>;
  readonly suppressSideEffects: boolean;
  source: ChangeSource;
  settled: boolean;
}

/**
 * Savepoint-capable store transaction scope returned by {@link Store.beginTransaction}.
 *
 * Always pair with `try ... finally` so uncommitted scopes roll back atomically on error:
 *
 * @example
 * ```ts
 * const tx = store.beginTransaction();
 * try {
 *   store.put([noteA, arrowAB]);
 *   tx.commit();
 * } finally {
 *   tx.dispose();
 * }
 * ```
 */
export class StoreTransaction implements ITransactionScope {
  private readonly _store: Store<any>;
  private readonly _frame: StoreTransactionFrame<any>;

  /**
   * @internal
   */
  public constructor(store: Store<any>, frame: StoreTransactionFrame<any>) {
    this._store = store;
    this._frame = frame;
  }

  /**
   * Returns `true` while neither {@link commit} nor {@link abort} / {@link dispose} has settled
   * this transaction.
   */
  public isActive(): boolean {
    return !this._frame.settled;
  }

  /**
   * Flushes cascading `after*` and `operationComplete` side effects (when outermost) and commits
   * all changes in this transaction scope.
   */
  public commit(): void {
    this._store._commitTransactionFrame(this._frame);
  }

  /**
   * Rolls back all record mutations, history counter increments, pending `after*` callbacks, and
   * accumulated `onDidChange` entries recorded since this transaction scope began.
   */
  public abort(): void {
    this._store._abortTransactionFrame(this._frame);
  }

  /**
   * Aborts this transaction scope if it is still active; otherwise does nothing.
   */
  public dispose(): void {
    if (!this._frame.settled) {
      this._store._abortTransactionFrame(this._frame);
    }
  }
}

interface HistoryInterceptor<R extends AnyRecord> {
  onAdd(entry: HistoryEntry<R>, version: number): void;
  onDiscardFrom?(version: number): void;
}

function squashHistoryEntries<R extends AnyRecord>(
  entries: readonly HistoryEntry<R>[],
  isEqual: EqualityComparer<R>
): HistoryEntry<R>[] {
  if (entries.length === 0) {
    return [];
  }

  const chunks: HistoryEntry<R>[][] = [];
  let currentChunk: HistoryEntry<R>[] = [entries[0]];

  for (let i = 1; i < entries.length; i++) {
    const entry = entries[i];
    if (currentChunk[0].source !== entry.source) {
      chunks.push(currentChunk);
      currentChunk = [];
    }
    currentChunk.push(entry);
  }
  chunks.push(currentChunk);

  return chunks.map((chunk) => ({
    source: chunk[0].source,
    changes:
      chunk.length === 1
        ? chunk[0].changes
        : squashRecordDiffs(
            chunk.map((item) => item.changes),
            { isEqual }
          ),
  }));
}

class HistoryAccumulator<R extends AnyRecord> {
  private readonly _isEqual: EqualityComparer<R>;
  private _entries: HistoryEntry<R>[] = [];
  private _versions: number[] = [];
  private readonly _interceptors = new Set<HistoryInterceptor<R>>();

  public constructor(isEqual: EqualityComparer<R>) {
    this._isEqual = isEqual;
  }

  public addInterceptor(interceptor: HistoryInterceptor<R>): IDisposable {
    this._interceptors.add(interceptor);
    return toDisposable(() => {
      this._interceptors.delete(interceptor);
    });
  }

  public hasInterceptors(): boolean {
    return this._interceptors.size > 0;
  }

  public add(entry: HistoryEntry<R>, version: number, retainForListeners: boolean): void {
    this.discardFrom(version);
    if (retainForListeners) {
      this._entries.push(entry);
      this._versions.push(version);
    }
    for (const interceptor of this._interceptors) {
      interceptor.onAdd(entry, version);
    }
  }

  public flush(currentVersion: number): HistoryEntry<R>[] {
    this.discardFrom(currentVersion + 1);
    if (this._entries.length === 0) {
      return [];
    }
    const squashed = squashHistoryEntries(this._entries, this._isEqual);
    this.clearEntriesOnly();
    return squashed;
  }

  public clearEntriesOnly(): void {
    this._entries = [];
    this._versions = [];
  }

  public discardFrom(version: number): void {
    while (
      this._versions.length > 0 &&
      this._versions[this._versions.length - 1] >= version
    ) {
      this._versions.pop();
      this._entries.pop();
    }
    for (const interceptor of this._interceptors) {
      interceptor.onDiscardFrom?.(version);
    }
  }
}

/**
 * Disposable change recorder created via {@link Store.beginChangeRecorder} that captures and
 * squashes all committed store diffs occurring while active, automatically excluding changes from
 * rolled-back nested transactions.
 *
 * @example
 * ```ts
 * const recorder = store.beginChangeRecorder();
 * try {
 *   store.put([note1]);
 *   store.update(note1.id, (n) => n.withText('Updated'));
 *   const diff = recorder.getChanges();
 * } finally {
 *   recorder.dispose();
 * }
 * ```
 */
export class StoreChangeRecorder<R extends AnyRecord> implements IDisposable {
  private readonly _getCurrentVersion: () => number;
  private readonly _isEqual: EqualityComparer<R>;
  private readonly _collected: { readonly version: number; readonly changes: RecordsDiff<R> }[] =
    [];
  private readonly _subscription: IDisposable;
  private _isDisposed = false;

  /**
   * @internal
   */
  public constructor(
    accumulator: HistoryAccumulator<R>,
    getCurrentVersion: () => number,
    isEqual: EqualityComparer<R>
  ) {
    this._getCurrentVersion = getCurrentVersion;
    this._isEqual = isEqual;
    this._subscription = accumulator.addInterceptor({
      onAdd: (entry, version) => {
        this._discardFrom(version);
        this._collected.push({ version, changes: entry.changes });
      },
      onDiscardFrom: (version) => {
        this._discardFrom(version);
      },
    });
  }

  /**
   * Returns a squashed {@link RecordsDiff} representing all committed store mutations recorded so
   * far (excluding any rolled-back transactions).
   */
  public getChanges(): RecordsDiff<R> {
    if (!this._isDisposed) {
      this._discardFrom(this._getCurrentVersion() + 1);
    }
    if (this._collected.length === 0) {
      return createEmptyRecordsDiff<R>();
    }
    return squashRecordDiffs(
      this._collected.map((item) => item.changes),
      { isEqual: this._isEqual }
    );
  }

  /**
   * Stops recording further store mutations and finalizes the recorded snapshot.
   */
  public dispose(): void {
    if (this._isDisposed) {
      return;
    }
    this._isDisposed = true;
    this._discardFrom(this._getCurrentVersion() + 1);
    this._subscription.dispose();
  }

  private _discardFrom(version: number): void {
    while (
      this._collected.length > 0 &&
      this._collected[this._collected.length - 1].version >= version
    ) {
      this._collected.pop();
    }
  }
}

/**
 * In-memory incremental object and record store bound to an {@link IncrementalContext}.
 *
 * Supports both immutable `class` entities and immutable plain-object records implementing
 * {@link IRecord} directly without serialization schemas or wrapper envelopes. Use {@link getTable}
 * for secondary indexes, conjunctive queries, typed lifecycle hooks, and per-record derived caches.
 *
 * @example
 * ```ts
 * const store = new Store<AbstractMarker>(new IncrementalContext());
 * const markers = store.getTable(AbstractMarker);
 *
 * const bookmark = new Bookmark(markers.createId(), 'Main.java', 8);
 * const breakpoint = new Breakpoint(markers.createId(), 'Main.java', 15, true);
 * const disabled = new Breakpoint(markers.createId(), 'Main.java', 23, false);
 * store.put([bookmark, breakpoint, disabled]);
 *
 * const selection = new Set<MarkerId>([bookmark.id, breakpoint.id]);
 * store.remove([...selection]);
 * store.dispose();
 * ```
 */
export class Store<R extends AnyRecord = AnyRecord> extends AbstractDisposable {
  /**
   * Generates an `IdOf<S>` of the form `<type>:<uniquePart>` from a record class.
   */
  public static createId<S extends AnyRecord>(
    recordClass: RecordClass<S>,
    customUniquePart?: string
  ): IdOf<S>;
  /**
   * Generates an `IdOf<S>` of the form `<type>:<uniquePart>` from a `type` literal.
   */
  public static createId<S extends AnyRecord>(
    type: S['type'],
    customUniquePart?: string
  ): IdOf<S>;
  public static createId<S extends AnyRecord>(
    target: RecordClass<S> | S['type'],
    customUniquePart?: string
  ): IdOf<S> {
    return formatRecordId<S>(resolveRecordType(target), customUniquePart);
  }

  /**
   * Type guard returning `true` when `id` starts with `<RecordClass.type>:`.
   */
  public static isId<S extends AnyRecord>(
    recordClass: RecordClass<S>,
    id: string | undefined
  ): id is IdOf<S>;
  /**
   * Type guard returning `true` when `id` starts with `<type>:`.
   */
  public static isId<S extends AnyRecord>(
    type: S['type'],
    id: string | undefined
  ): id is IdOf<S>;
  public static isId<S extends AnyRecord>(
    target: RecordClass<S> | S['type'],
    id: string | undefined
  ): id is IdOf<S> {
    return isRecordIdOfType<S>(resolveRecordType(target), id);
  }

  /**
   * Extracts the `<uniquePart>` suffix after `<RecordClass.type>:`, throwing if `id` does not match
   * `recordClass.type`.
   */
  public static parseId<S extends AnyRecord>(recordClass: RecordClass<S>, id: IdOf<S>): string;
  /**
   * Extracts the `<uniquePart>` suffix after `<type>:`, throwing if `id` does not match `type`.
   */
  public static parseId<S extends AnyRecord>(type: S['type'], id: IdOf<S>): string;
  public static parseId<S extends AnyRecord>(
    target: RecordClass<S> | S['type'],
    id: IdOf<S>
  ): string {
    return parseRecordIdOfType<S>(resolveRecordType(target), id);
  }

  /**
   * Event fired with squashed {@link HistoryEntry} batches (coalescing adjacent same-source
   * entries while preserving `'user'` vs `'remote'` boundaries).
   *
   * Fires synchronously upon outermost transaction commit by default, or according to
   * {@link StoreOptions.historyScheduler} when configured.
   */
  public readonly onDidChange: Event<HistoryEntry<R>>;

  /** @internal */
  public readonly _records: AtomMap<IdOf<R>, R>;
  /** @internal */
  public readonly _history: WritableValue<number, RecordsDiff<R>>;
  /** @internal */
  public readonly _sideEffects: StoreSideEffectsRegistry<R>;

  private readonly _context: IncrementalContext;
  private readonly _name: string;
  private readonly _recordEquals: EqualityComparer<R>;
  private readonly _tables = new Map<string, StoreTable<any>>();
  private readonly _historyAccumulator: HistoryAccumulator<R>;
  private readonly _changeEmitter: Emitter<HistoryEntry<R>>;
  private readonly _historyReaction: Reaction<void>;

  private _activeTxFrame: StoreTransactionFrame<R> | null = null;
  private _globalSideEffectsEnabled = true;
  private _isFlushingHistory = false;
  private _flushErrors: unknown[] | null = null;

  public constructor(context: IncrementalContext, options?: StoreOptions<R>) {
    super();
    this._context = context;
    this._name = options?.name ?? 'Store';
    this._recordEquals = (a, b) => this._areRecordsEqual(a, b);
    this._historyAccumulator = new HistoryAccumulator<R>(this._recordEquals);

    const initialEntries: [IdOf<R>, R][] | undefined =
      options?.initialRecords !== undefined
        ? Array.from(options.initialRecords, (record) => [record.id as IdOf<R>, record])
        : undefined;

    this._records = new AtomMap<IdOf<R>, R>(context, initialEntries, {
      name: `${this._name}:records`,
      isEqual: this._recordEquals,
    });
    this._history = new WritableValue<number, RecordsDiff<R>>(context, 0, {
      name: `${this._name}:history`,
      historyLength: 1000,
    });
    this._sideEffects = new StoreSideEffectsRegistry<R>();

    this._historyReaction = new Reaction(
      context,
      (reader) => {
        this._history.read(reader);
        this._flushHistory();
      },
      {
        name: `${this._name}:historyReaction`,
        scheduler: options?.historyScheduler,
      }
    );

    this._changeEmitter = this._register(
      new Emitter<HistoryEntry<R>>({
        onWillAddFirstListener: () => {
          if (!this._historyReaction.isActivelyListening()) {
            this._historyReaction.start();
            this._historyReaction.execute();
          }
        },
        onWillRemoveListener: () => {
          if (!this._isFlushingHistory) {
            try {
              this._flushHistory();
            } catch (error) {
              console.error(error);
            }
          }
        },
        onDidRemoveLastListener: () => {
          this._historyReaction.stop();
          this._historyAccumulator.clearEntriesOnly();
        },
        onListenerError: (error) => {
          if (this._flushErrors !== null) {
            this._flushErrors.push(error);
          } else {
            throw error;
          }
        },
      })
    );

    this.onDidChange = (listener, thisArgs, disposables) => {
      if (!this._isFlushingHistory) {
        this._flushHistory();
      }
      return this._changeEmitter.event(listener, thisArgs, disposables);
    };
  }

  /**
   * Returns `true` if {@link dispose} has been called on this store.
   */
  public isDisposed(): boolean {
    return this._store.isDisposed;
  }

  /**
   * Flushes any pending {@link onDidChange} history entries to currently attached listeners and
   * disposes internal subscriptions and emitters.
   */
  public override dispose(): void {
    if (this._store.isDisposed) {
      return;
    }
    try {
      this._flushHistory();
    } finally {
      this._historyReaction.dispose();
      super.dispose();
    }
  }

  /**
   * Returns the owning {@link IncrementalContext} of this store.
   */
  public getContext(): IncrementalContext {
    return this._context;
  }

  /**
   * Diagnostic name of this store.
   */
  public getName(): string {
    return this._name;
  }

  /**
   * Returns the read-only incremental history counter carrying per-write {@link RecordsDiff}
   * entries (retaining up to 1000 sequential diffs).
   */
  public getHistory(): IIncrementalValueWithDiff<number, RecordsDiff<R>> {
    return this._history;
  }

  /**
   * Returns the cached {@link StoreTable} for the class's `static readonly type`.
   * When bookmarks and breakpoints inherit `'marker'`, use `getTable(AbstractMarker)`.
   * Passing a subclass with the same `type` still selects the entire table.
   */
  public getTable<S extends R>(
    recordClass: RecordClass<S>,
    options?: StoreTableOptions<TableRecord<R, S>>
  ): StoreTable<TableRecord<R, S>>;
  /**
   * Returns the cached {@link StoreTable} for records matching `type`. For example,
   * `store.getTable('marker')` selects all marker records declared in the store.
   */
  public getTable<S extends R, TType extends S['type'] = S['type']>(
    type: TType,
    options?: StoreTableOptions<TableRecord<R, S, TType>>
  ): StoreTable<TableRecord<R, S, TType>>;
  public getTable<S extends R>(
    target: RecordClass<S> | S['type'],
    options?: StoreTableOptions<S>
  ): StoreTable<S> {
    const type = resolveRecordType(target);
    let existing = this._tables.get(type) as StoreTable<S> | undefined;
    if (existing === undefined) {
      existing = new StoreTable<S>(this, type, options);
      this._tables.set(type, existing);
    } else if (options?.isEqual !== undefined) {
      existing._configureEquals(options.isEqual);
    }
    return existing;
  }

  /**
   * Reads the record for `id`, capturing a per-record dependency on `reader` when `reader` is
   * defined (or a key-set dependency when `id` is currently absent), or performing an explicit
   * untracked read when `reader` is `undefined`.
   */
  public read<K extends IdOf<R>>(id: K, reader: IReader | undefined): RecordFromId<K> | undefined {
    return this._records.read(id, reader) as RecordFromId<K> | undefined;
  }

  /**
   * Returns `true` if `id` exists in the store, capturing a dependency on `reader` when `reader`
   * is defined, or performing an explicit untracked check when `reader` is `undefined`.
   */
  public readHas(id: IdOf<R>, reader: IReader | undefined): boolean {
    return this._records.readHas(id, reader);
  }

  /**
   * Returns an array of all records currently in the store, subscribing `reader` to record
   * additions, updates, and removals when `reader` is defined, or performing an explicit untracked
   * read when `reader` is `undefined`.
   */
  public readAllRecords(reader: IReader | undefined): R[] {
    return Array.from(this._records.readValues(reader));
  }

  /**
   * Inserts new records and updates existing records atomically.
   *
   * - Runs `beforeCreate` / `beforeChange` interceptors when side effects are active.
   * - Skips records equal to the stored value under the table's comparer (strict reference
   *   identity by default) without advancing history or firing `afterChange`.
   * - Folds duplicate IDs appearing within the same `records` array into a single history entry.
   */
  public put(records: readonly R[]): void {
    if (records.length === 0) {
      return;
    }

    const scope = this.joinOrBeginTransaction();
    try {
      const additions = {} as Record<IdOf<R>, R>;
      const updates = {} as Record<IdOf<R>, [from: R, to: R]>;
      const frame = this._activeTxFrame!;
      const source = frame.source;
      const runBefore = this._areBeforeHandlersEnabled();

      for (let i = 0; i < records.length; i++) {
        let candidate = records[i];
        const id = candidate.id as IdOf<R>;
        const currentStored = this._records.read(id, undefined);

        if (currentStored !== undefined) {
          if (runBefore) {
            candidate = this._sideEffects.handleBeforeChange(currentStored, candidate, source);
          }

          if (this._areRecordsEqual(currentStored, candidate)) {
            continue;
          }

          if (additions[id] !== undefined) {
            this._records.set(id, candidate);
            additions[id] = candidate;
          } else {
            const initialFrom = updates[id]?.[0] ?? currentStored;
            if (this._areRecordsEqual(initialFrom, candidate)) {
              // Restored back to the pre-call value within the same `put`: keep the original
              // `initialFrom` reference and drop the transient update (`S12`).
              this._records.set(id, initialFrom);
              delete updates[id];
              this._recordAfterEvent(currentStored, initialFrom);
              continue;
            }
            this._records.set(id, candidate);
            updates[id] = [initialFrom, candidate];
          }

          this._recordAfterEvent(currentStored, candidate);
        } else {
          if (runBefore) {
            candidate = this._sideEffects.handleBeforeCreate(candidate, source);
          }
          const createdId = candidate.id as IdOf<R>;
          additions[createdId] = candidate;
          this._recordAfterEvent(null, candidate);
          this._records.set(createdId, candidate);
        }
      }

      if (hasAnyKey(additions) || hasAnyKey(updates)) {
        this._recordHistoryDiff({
          added: additions,
          updated: updates,
          removed: {} as Record<IdOf<R>, R>,
        });
      }

      scope.commit();
    } finally {
      scope.dispose();
    }
  }

  /**
   * Updates a single existing record by `id` using `updater(currentRecord)`.
   *
   * Returns `true` if `id` existed in the store (even if `updater` returned an equal record), or
   * `false` without throwing or logging if `id` was absent.
   */
  public update<K extends IdOf<R>>(
    id: K,
    updater: (record: RecordFromId<K>) => RecordFromId<K>
  ): boolean {
    const existing = this._records.read(id, undefined) as RecordFromId<K> | undefined;
    if (existing === undefined) {
      return false;
    }
    this.put([updater(existing) as unknown as R]);
    return true;
  }

  /**
   * Removes all present records whose IDs appear in `ids` atomically.
   *
   * Missing IDs and records whose `beforeDelete` interceptor returns `false` are skipped. Produces
   * no history entry when zero records are actually deleted.
   */
  public remove(ids: readonly IdOf<R>[]): void {
    if (ids.length === 0) {
      return;
    }

    const scope = this.joinOrBeginTransaction();
    try {
      const toDelete = new Set<IdOf<R>>(ids);
      const frame = this._activeTxFrame!;
      const source = frame.source;

      if (this._areBeforeHandlersEnabled()) {
        for (const id of toDelete) {
          const existing = this._records.read(id, undefined);
          if (existing === undefined) {
            continue;
          }
          if (!this._sideEffects.handleBeforeDelete(existing, source)) {
            toDelete.delete(id);
          }
        }
      }

      if (toDelete.size > 0) {
        const actuallyDeleted = this._records.deleteMany(toDelete);
        if (actuallyDeleted.length > 0) {
          const removed = {} as Record<IdOf<R>, R>;
          for (let i = 0; i < actuallyDeleted.length; i++) {
            const [deletedId, deletedRecord] = actuallyDeleted[i];
            removed[deletedId] = deletedRecord;
            this._recordAfterEvent(deletedRecord, null);
          }
          this._recordHistoryDiff({
            added: {} as Record<IdOf<R>, R>,
            updated: {} as Record<IdOf<R>, [from: R, to: R]>,
            removed,
          });
        }
      }

      scope.commit();
    } finally {
      scope.dispose();
    }
  }

  /**
   * Removes all records from the store atomically.
   */
  public clear(): void {
    const allIds = Array.from(this._records.readKeys(undefined));
    if (allIds.length > 0) {
      this.remove(allIds);
    }
  }

  /**
   * Applies `diff` (`added`, `updated` target values, and `removed` IDs) within a single
   * transaction.
   *
   * Applying a diff followed by {@link reverseRecordsDiff} restores the store's prior state.
   */
  public applyDiff(diff: RecordsDiff<R>, options?: ApplyDiffOptions): void {
    const tx = this.beginTransaction({
      runSideEffects: options?.runSideEffects,
      source: options?.source,
    });
    try {
      const recordsToPut: R[] = [];
      for (const rawId in diff.added) {
        recordsToPut.push(diff.added[rawId as IdOf<R>]);
      }
      for (const rawId in diff.updated) {
        recordsToPut.push(diff.updated[rawId as IdOf<R>][1]);
      }

      const idsToRemove: IdOf<R>[] = [];
      for (const rawId in diff.removed) {
        idsToRemove.push(rawId as IdOf<R>);
      }

      if (recordsToPut.length > 0) {
        this.put(recordsToPut);
      }
      if (idsToRemove.length > 0) {
        this.remove(idsToRemove);
      }

      tx.commit();
    } finally {
      tx.dispose();
    }
  }

  /**
   * Opens a new savepoint-capable {@link StoreTransaction} scope.
   *
   * Nested `beginTransaction()` calls establish independent rollback savepoints: calling `commit()`
   * folds the nested transaction's changes and `after*` events into the parent transaction, whereas
   * calling `abort()` (or leaving `commit()` uncalled in `finally { tx.dispose(); }`) reverts only
   * the nested transaction's mutations and pending `after*` events.
   */
  public beginTransaction(options?: StoreTransactionOptions): StoreTransaction {
    const parent = this._activeTxFrame;
    if (options?.source === 'remote' && parent !== null && parent.source !== 'remote') {
      throw new Error('Cannot begin a remote StoreTransaction while inside a user transaction.');
    }

    const resolvedSource: ChangeSource =
      options?.source ?? (parent !== null ? parent.source : 'user');
    const runSideEffects = options?.runSideEffects ?? true;
    const suppressSideEffects = !runSideEffects || (parent?.suppressSideEffects ?? false);
    const contextTx = this._context.beginTransaction();

    const frame: StoreTransactionFrame<R> = {
      parent,
      contextTx,
      afterEvents: new Map<IdOf<R>, AfterEventRecord<R>>(),
      suppressSideEffects,
      source: resolvedSource,
      settled: false,
    };
    this._activeTxFrame = frame;
    return new StoreTransaction(this, frame);
  }

  /**
   * Joins the currently active {@link StoreTransaction} with zero allocation if already inside one,
   * or begins a new default `StoreTransaction` otherwise.
   */
  public joinOrBeginTransaction(): ITransactionScope {
    if (this._activeTxFrame !== null) {
      return JOINED_STORE_TRANSACTION_SCOPE;
    }
    return this.beginTransaction();
  }

  /**
   * Returns `true` while a {@link StoreTransaction} is active on this store (or a transaction is
   * active on its {@link IncrementalContext}).
   */
  public isInTransaction(): boolean {
    return this._activeTxFrame !== null || this._context.isInTransaction();
  }

  /**
   * Starts a disposable {@link StoreChangeRecorder} that captures and squashes all committed diffs
   * performed until `recorder.dispose()` is called.
   */
  public beginChangeRecorder(): StoreChangeRecorder<R> {
    return new StoreChangeRecorder<R>(
      this._historyAccumulator,
      () => this._history.read(undefined),
      this._recordEquals
    );
  }

  /**
   * Registers a callback invoked once all pending `after*` handlers settle at the end of an
   * outermost transaction.
   */
  public onOperationComplete(handler: StoreOperationCompleteHandler): IDisposable {
    return this._sideEffects.registerOperationComplete(handler);
  }

  /**
   * Returns `true` when side-effect handlers are currently enabled on this store.
   */
  public areSideEffectsEnabled(): boolean {
    return this._globalSideEffectsEnabled && !(this._activeTxFrame?.suppressSideEffects ?? false);
  }

  /**
   * Globally enables or disables all side-effect handlers (`before*`, `after*`, and
   * `operationComplete`) across subsequent operations on this store.
   */
  public setSideEffectsEnabled(enabled: boolean): void {
    this._globalSideEffectsEnabled = enabled;
  }

  /**
   * Creates a per-record memoized derivation cache across records in this store.
   */
  public createComputedCache<TData, S extends R = R>(
    name: string,
    derive: (record: S, reader: IReader) => TData | undefined,
    options?: CreateComputedCacheOptions<TData, S>,
    filterType?: S['type']
  ): IComputedCache<TData, S> {
    const areRecordsEqual = options?.areRecordsEqual;
    const areResultsEqual = options?.areResultsEqual;

    return this.createCache<TData | undefined, S>((id, recordValue) => {
      const sourceValue: IIncrementalValue<S | UNINITIALIZED> =
        areRecordsEqual !== undefined
          ? new ComputedValue<S | UNINITIALIZED>(
              this._context,
              (reader) => recordValue.read(reader),
              {
                name: `${name}:${id}:recordEquals`,
                isEqual: (a, b) => {
                  if (a === UNINITIALIZED || b === UNINITIALIZED) {
                    return a === b;
                  }
                  return areRecordsEqual(a, b);
                },
              }
            )
          : recordValue;

      return new ComputedValue<TData | undefined>(
        this._context,
        (reader) => {
          const record = sourceValue.read(reader);
          if (
            record === UNINITIALIZED ||
            (filterType !== undefined && record.type !== filterType)
          ) {
            return DELETED_RECORD as unknown as TData | undefined;
          }
          return derive(record, reader);
        },
        {
          name: `${name}:${id}`,
          isEqual:
            areResultsEqual !== undefined
              ? (a, b) => {
                  if (
                    (a as unknown) === DELETED_RECORD ||
                    (b as unknown) === DELETED_RECORD
                  ) {
                    return a === b;
                  }
                  if (a === undefined || b === undefined) {
                    return a === b;
                  }
                  return areResultsEqual(a, b);
                }
              : undefined,
        }
      );
    }, filterType) as IComputedCache<TData, S>;
  }

  /**
   * Low-level per-record cache factory keyed via `WeakMap` to each record's underlying
   * `WritableValue` slot.
   */
  public createCache<TData, S extends R = R>(
    create: (
      id: IdOf<S>,
      recordValue: IIncrementalValue<S | UNINITIALIZED>
    ) => IIncrementalValue<TData>,
    filterType?: S['type']
  ): IComputedCache<TData, S> {
    const slotCache = new WeakMap<
      WritableValue<R | UNINITIALIZED>,
      IIncrementalValue<TData>
    >();

    const getOrCreateDerived = (
      id: IdOf<S>,
      slot: WritableValue<R | UNINITIALIZED>
    ): IIncrementalValue<TData> => {
      let cached = slotCache.get(slot);
      if (cached === undefined) {
        cached = create(id, slot as unknown as IIncrementalValue<S | UNINITIALIZED>);
        slotCache.set(slot, cached);
      }
      return cached;
    };

    return {
      read: (id: IdOf<S>, reader: IReader | undefined): TData | undefined => {
        const slot = this._records._readSlot(id, reader);
        if (slot === undefined) {
          return undefined;
        }
        const current = slot.read(undefined);
        if (
          current === UNINITIALIZED ||
          (filterType !== undefined && current.type !== filterType)
        ) {
          slot.read(reader);
          return undefined;
        }
        return getOrCreateDerived(id, slot).read(reader);
      },
    };
  }

  /**
   * Registers a synchronous history interceptor invoked on every non-empty `put` / `remove` write
   * before transaction-level squashing.
   *
   * @internal
   */
  public _addHistoryInterceptor(fn: (entry: HistoryEntry<R>) => void): IDisposable {
    return this._historyAccumulator.addInterceptor({
      onAdd: (entry) => fn(entry),
    });
  }

  /**
   * @internal
   */
  public _commitTransactionFrame(frame: StoreTransactionFrame<R>): void {
    if (frame.settled) {
      throw new Error('StoreTransaction has already settled.');
    }
    if (this._activeTxFrame !== frame) {
      this._unwindOverlappingFrames(frame);
      throw new Error('StoreTransaction boundaries overlap.');
    }

    if (frame.parent !== null) {
      frame.settled = true;
      frame.contextTx.commit();
      for (const [id, event] of frame.afterEvents) {
        const parentExisting = frame.parent.afterEvents.get(id);
        if (parentExisting !== undefined) {
          parentExisting.after = event.after;
        } else {
          frame.parent.afterEvents.set(id, event);
        }
      }
      frame.afterEvents.clear();
      this._activeTxFrame = frame.parent;
      return;
    }

    try {
      this._flushAfterCallbacks(frame);
    } catch (error) {
      this._abortTransactionFrame(frame);
      throw error;
    }

    frame.settled = true;
    this._activeTxFrame = null;
    frame.contextTx.commit();
  }

  /**
   * @internal
   */
  public _abortTransactionFrame(frame: StoreTransactionFrame<R>): void {
    if (frame.settled) {
      throw new Error('StoreTransaction has already settled.');
    }
    if (this._activeTxFrame !== frame) {
      this._unwindOverlappingFrames(frame);
      throw new Error('StoreTransaction boundaries overlap.');
    }

    frame.settled = true;
    frame.afterEvents.clear();
    this._activeTxFrame = frame.parent;
    frame.contextTx.abort();
    this._historyAccumulator.discardFrom(this._history.read(undefined) + 1);
  }

  /**
   * @internal
   */
  public _flushHistory(): void {
    const currentVersion = this._history.read(undefined);
    const entries = this._historyAccumulator.flush(currentVersion);
    if (entries.length === 0) {
      return;
    }

    const errors: unknown[] = [];
    const previousErrors = this._flushErrors;
    const wasFlushing = this._isFlushingHistory;
    this._flushErrors = errors;
    this._isFlushingHistory = true;
    try {
      for (let i = 0; i < entries.length; i++) {
        this._changeEmitter.fire(entries[i]);
      }
    } finally {
      this._isFlushingHistory = wasFlushing;
      this._flushErrors = previousErrors;
    }

    if (errors.length > 0) {
      throw errors[0];
    }
  }

  private _unwindOverlappingFrames(target: StoreTransactionFrame<R>): void {
    let cursor = this._activeTxFrame;
    while (cursor !== null && cursor !== target) {
      cursor.settled = true;
      cursor.afterEvents.clear();
      cursor = cursor.parent;
    }
    target.settled = true;
    target.afterEvents.clear();
    this._activeTxFrame = target.parent;
    try {
      target.contextTx.abort();
    } finally {
      this._historyAccumulator.discardFrom(this._history.read(undefined) + 1);
    }
  }

  private _areBeforeHandlersEnabled(): boolean {
    return this._globalSideEffectsEnabled && !(this._activeTxFrame?.suppressSideEffects ?? false);
  }

  private _recordAfterEvent(before: R | null, after: R | null): void {
    if (before === after || (before === null && after === null)) {
      return;
    }
    const frame = this._activeTxFrame!;
    const id = (before ?? after)!.id as IdOf<R>;
    const existing = frame.afterEvents.get(id);
    if (existing !== undefined) {
      existing.after = after;
    } else {
      frame.afterEvents.set(id, { before, after });
    }
  }

  private _recordHistoryDiff(changes: RecordsDiff<R>): void {
    const nextVersion = this._history.read(undefined) + 1;
    const source: ChangeSource = this._activeTxFrame?.source ?? 'user';
    // Advance `_history` before calling `_historyAccumulator.add` so any synchronous interceptor
    // triggering a listener subscription (`_flushHistory`) sees `nextVersion` as committed (`H8`).
    this._history.set(nextVersion, changes);
    this._historyAccumulator.add(
      { changes, source },
      nextVersion,
      this._changeEmitter.hasListeners()
    );
  }

  private _flushAfterCallbacks(frame: StoreTransactionFrame<R>): void {
    if (!this._globalSideEffectsEnabled || frame.suppressSideEffects) {
      frame.afterEvents.clear();
      return;
    }

    let updateDepth = 0;
    let dispatchSource: ChangeSource = frame.source;
    // Subsequent mutations triggered inside `after*` or `operationComplete` handlers are local
    // reactions to the operation and must be attributed to `'user'` (`AO8`).
    frame.source = 'user';

    let hasPendingPass = true;
    while (hasPendingPass) {
      hasPendingPass = false;

      if (!this._globalSideEffectsEnabled) {
        frame.afterEvents.clear();
        break;
      }

      updateDepth++;
      if (updateDepth > 100) {
        throw new Error('Maximum store update depth exceeded.');
      }

      if (frame.afterEvents.size > 0) {
        const batch = Array.from(frame.afterEvents.values());
        frame.afterEvents.clear();

        for (let i = 0; i < batch.length; i++) {
          const { before, after } = batch[i];
          if (before !== null && after !== null) {
            if (!this._areRecordsEqual(before, after)) {
              this._sideEffects.handleAfterChange(before, after, dispatchSource);
            }
          } else if (before !== null && after === null) {
            this._sideEffects.handleAfterDelete(before, dispatchSource);
          } else if (before === null && after !== null) {
            this._sideEffects.handleAfterCreate(after, dispatchSource);
          }
        }
      }

      if (frame.afterEvents.size > 0) {
        hasPendingPass = true;
      } else if (this._globalSideEffectsEnabled) {
        this._sideEffects.handleOperationComplete(dispatchSource);
        if (frame.afterEvents.size > 0) {
          hasPendingPass = true;
        }
      }

      dispatchSource = 'user';
    }
  }

  /**
   * @internal
   */
  public _areRecordsEqual(a: R, b: R): boolean {
    if (a === b) {
      return true;
    }
    if (a.type !== b.type) {
      return false;
    }
    const table = this._tables.get(a.type);
    return table !== undefined ? table._areRecordsEqual(a, b) : false;
  }
}

const _assertStoreTableHost: IStoreTableHost<AnyRecord> = null as unknown as Store<AnyRecord>;
void _assertStoreTableHost;
