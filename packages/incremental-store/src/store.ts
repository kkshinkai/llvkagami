import { Emitter, type Event } from '@llvkagami/event';
import {
  ComputedValue,
  EMPTY_ARRAY,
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
  isRecordsDiffEmpty,
  squashRecordDiffs,
  squashRecordDiffsMutable,
  type RecordsDiff,
} from './records-diff.js';
import {
  StoreSideEffectsRegistry,
  type ChangeSource,
  type StoreWillCommitHandler,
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
   * Controls whether table hooks and {@link Store.onWillCommit} run. Defaults to `true`.
   * Committed changes still reach {@link Store.onDidCommit} and {@link Store.onDidChange}.
   *
   * - Top-level `runSideEffects: false` bypasses all hooks inside the transaction.
   * - A nested `runSideEffects: false` skips table `onWill*` interceptors in that scope.
   *   Its committed changes still participate in the outer table `onDid*` and commit hooks.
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

interface PendingRecordChange<R extends AnyRecord> {
  readonly before: R | null;
  readonly after: R | null;
}

interface StoreTransactionFrame<R extends AnyRecord> {
  readonly parent: StoreTransactionFrame<R> | null;
  readonly contextTx: Transaction;
  readonly originalRecords: Map<IdOf<R>, R | null>;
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
 *   store.put([bookmark, breakpoint]);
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
   * Flushes cascading table `onDid*` and `onWillCommit` side effects (when outermost) and commits
   * all changes in this transaction scope.
   */
  public commit(): void {
    this._store._commitTransactionFrame(this._frame);
  }

  /**
   * Rolls back all record mutations, history counter increments, pending `onDid*` callbacks, and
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

interface HistoryBatch<R extends AnyRecord> {
  readonly lastListenerId: number;
  readonly entry: HistoryEntry<R>;
}

interface BufferedHistoryEntry<R extends AnyRecord> extends HistoryBatch<R> {
  readonly version: number;
}

class HistoryAccumulator<R extends AnyRecord> {
  private readonly _isEqual: EqualityComparer<R>;
  private readonly _entries: BufferedHistoryEntry<R>[] = [];
  private _committedCount = 0;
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

  public add(entry: HistoryEntry<R>, version: number, lastListenerId: number | undefined): void {
    this.discardFrom(version);
    if (lastListenerId !== undefined) {
      this._entries.push({ entry, version, lastListenerId });
    }
    for (const interceptor of this._interceptors) {
      interceptor.onAdd(entry, version);
    }
  }

  // Only the synchronous reaction to a settled context can advance this boundary. A listener
  // change or a scheduled flush can consume the committed prefix while a new transaction is open.
  public markCommitted(currentVersion: number): void {
    this.discardFrom(currentVersion + 1);
    this._committedCount = this._entries.length;
  }

  public hasCommittedEntries(): boolean {
    return this._committedCount > 0;
  }

  public flush(): readonly HistoryBatch<R>[] {
    if (this._committedCount === 0) {
      return EMPTY_ARRAY;
    }
    const committed = this._entries.splice(0, this._committedCount);
    this._committedCount = 0;
    if (committed.length === 1) {
      return committed;
    }

    const batches: HistoryBatch<R>[] = [];
    let start = 0;
    while (start < committed.length) {
      const { entry, lastListenerId } = committed[start];
      // Preserve both the mutation source and the set of eligible subscribers when squashing.
      let end = start + 1;
      while (
        end < committed.length &&
        committed[end].entry.source === entry.source &&
        committed[end].lastListenerId === lastListenerId
      ) {
        end++;
      }
      if (end === start + 1) {
        batches.push(committed[start]);
      } else {
        const diffs = committed.slice(start, end).map((item) => item.entry.changes);
        const changes = squashRecordDiffs(diffs, { isEqual: this._isEqual });
        batches.push({ lastListenerId, entry: { source: entry.source, changes } });
      }
      start = end;
    }
    return batches;
  }

  public clearEntriesOnly(): void {
    this._entries.length = 0;
    this._committedCount = 0;
  }

  public discardFrom(version: number): void {
    while (
      this._entries.length > this._committedCount &&
      this._entries.at(-1)!.version >= version
    ) {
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
 *   store.put([comment]);
 *   store.update(comment.id, (current) => current.withText('Updated'));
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
   * Fires synchronously once for each outermost store transaction with a non-empty net change,
   * after its enclosing context commits. The diff includes all table and {@link onWillCommit}
   * writes. The source is the origin of the transaction, even when local hooks handle remote
   * records. A write from this event starts a new transaction.
   *
   * Independent of {@link StoreOptions.historyScheduler} and `runSideEffects`. Dispose the
   * subscription to stop listening. For history grouped by mutation source, use {@link onDidChange}.
   *
   * @example
   * ```ts
   * const subscription = store.onDidCommit(({ changes, source }) => {
   *   console.log(source, Object.keys(changes.removed));
   * });
   * ```
   */
  public readonly onDidCommit: Event<HistoryEntry<R>>;

  /**
   * Delivers committed {@link HistoryEntry} batches, coalescing adjacent writes by source
   * and subscription boundary. A listener receives only writes made after it subscribed.
   *
   * Fires synchronously when the outermost context transaction commits by default, or according
   * to {@link StoreOptions.historyScheduler}. Subscribing or disposing a listener flushes any
   * previously committed history to existing listeners. Writes still inside a transaction wait
   * for commit and are discarded on rollback. Disposing a listener ends its subscription
   * immediately, including for writes that have yet to commit.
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
  private readonly _commitEmitter: Emitter<HistoryEntry<R>>;
  private readonly _commitReaction: Reaction<void>;
  private _pendingCommits: { version: number; entry: HistoryEntry<R> }[] = [];
  private readonly _changeEmitter: Emitter<HistoryBatch<R>>;
  private _lastChangeListenerId = 0;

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

    // Observe settlement synchronously even with a history scheduler. Only the delivery of
    // committed entries may be delayed. The stable callback lets schedulers coalesce writes.
    const historyScheduler = options?.historyScheduler;
    const flushHistory = () => this._flushHistory();
    this._commitReaction = this._register(
      new Reaction(
        context,
        (reader) => {
          const version = this._history.read(reader);
          this._historyAccumulator.markCommitted(version);
          if (historyScheduler) {
            this._flushCommits(version);
            if (this._historyAccumulator.hasCommittedEntries()) {
              historyScheduler.schedule(flushHistory);
            }
          } else {
            // Snapshot history before onDidCommit listeners can start another transaction.
            const batches = this._historyAccumulator.flush();
            this._flushCommits(version);
            this._deliverHistory(batches);
          }
        },
        { name: `${this._name}:commitReaction` }
      )
    );
    // Capture the baseline before a table hook can attach the first listener mid-transaction.
    this._commitReaction.execute();
    const observeCommits = () => {
      if (!this._commitReaction.isActivelyListening()) {
        this._commitReaction.attach();
      }
    };
    this._commitEmitter = this._register(
      new Emitter<HistoryEntry<R>>({
        onWillAddFirstListener: observeCommits,
        onDidRemoveLastListener: () => {
          this._pendingCommits = [];
          if (!this._changeEmitter.hasListeners()) {
            this._commitReaction.detach();
          }
        },
      })
    );
    this.onDidCommit = this._commitEmitter.event;

    this._changeEmitter = this._register(
      new Emitter<HistoryBatch<R>>({
        onWillAddFirstListener: observeCommits,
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
          this._historyAccumulator.clearEntriesOnly();
          if (!this._commitEmitter.hasListeners()) {
            this._commitReaction.detach();
          }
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
      // A write can still roll back, so subscribing cannot force it out to existing listeners.
      // Keep registration order independent of history versions, which rollbacks can reuse.
      const listenerId = ++this._lastChangeListenerId;
      return this._changeEmitter.event(
        ({ entry, lastListenerId }) => {
          if (listenerId <= lastListenerId) {
            listener.call(thisArgs, entry);
          }
        },
        undefined,
        disposables
      );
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
   * - Runs `onWillCreate` / `onWillUpdate` interceptors when side effects are active.
   * - Skips records equal to the stored value under the table's comparer (strict reference
   *   identity by default) without advancing history or firing `onDidUpdate`.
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
      const runInterceptors = this.areSideEffectsEnabled();

      for (let i = 0; i < records.length; i++) {
        let candidate = records[i];
        const id = candidate.id as IdOf<R>;
        const currentStored = this._records.read(id, undefined);

        if (currentStored !== undefined) {
          if (runInterceptors) {
            candidate = this._sideEffects.handleWillUpdate(currentStored, candidate, source);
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
              this._rememberOriginal(id, currentStored);
              continue;
            }
            this._records.set(id, candidate);
            updates[id] = [initialFrom, candidate];
          }

          this._rememberOriginal(id, currentStored);
        } else {
          if (runInterceptors) {
            candidate = this._sideEffects.handleWillCreate(candidate, source);
          }
          const createdId = candidate.id as IdOf<R>;
          additions[createdId] = candidate;
          this._rememberOriginal(createdId, null);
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
   * Missing IDs and records whose `onWillDelete` interceptor returns `false` are skipped. Produces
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

      if (this.areSideEffectsEnabled()) {
        for (const id of toDelete) {
          const existing = this._records.read(id, undefined);
          if (existing === undefined) {
            continue;
          }
          if (!this._sideEffects.handleWillDelete(existing, source)) {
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
            this._rememberOriginal(deletedId, deletedRecord);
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
   * folds the nested transaction's changes and `onDid*` events into the parent transaction, whereas
   * calling `abort()` (or leaving `commit()` uncalled in `finally { tx.dispose(); }`) reverts only
   * the nested transaction's mutations and pending `onDid*` events. If a nested
   * {@link IncrementalContext.beginTransaction} scope rolls back, table hooks and commit
   * diffs also exclude those writes.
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
      originalRecords: new Map<IdOf<R>, R | null>(),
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
   * Runs inside the outermost transaction after all table `onDid*` hooks have settled.
   * The first pass includes all pending changes, including table hook writes. Further writes
   * trigger another round of table hooks, then another pass with only the new changes.
   * Each pass shares one snapshot across handlers. Changes that cancel out or roll back are
   * absent. A pass can receive an empty diff, including when the transaction did no work.
   *
   * The source is that of the last table pass. Writes from table `onDid*` or `onWillCommit`
   * hooks start a local (`'user'`) pass, even in a remote transaction. Throwing aborts the
   * entire store transaction. Dispose the subscription to remove the handler.
   *
   * @example
   * ```ts
   * const subscription = store.onWillCommit((changes, source) => {
   *   if (source === 'user' && changes.removed[file.id]) {
   *     store.remove([breakpoint.id]);
   *   }
   * });
   * ```
   */
  public onWillCommit(handler: StoreWillCommitHandler<R>): IDisposable {
    return this._sideEffects.registerWillCommit(handler);
  }

  /**
   * Returns `true` when side-effect handlers are currently enabled on this store.
   */
  public areSideEffectsEnabled(): boolean {
    return this._globalSideEffectsEnabled && !(this._activeTxFrame?.suppressSideEffects ?? false);
  }

  /**
   * Enables or disables table hooks and {@link onWillCommit} across subsequent operations.
   * {@link onDidCommit} and {@link onDidChange} remain active.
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
      for (const [id, before] of frame.originalRecords) {
        if (!frame.parent.originalRecords.has(id)) {
          frame.parent.originalRecords.set(id, before);
        }
      }
      frame.originalRecords.clear();
      this._activeTxFrame = frame.parent;
      return;
    }

    try {
      const source = frame.source;
      const changes = this._flushSideEffects(frame);
      if (changes && !isRecordsDiffEmpty(changes)) {
        this._pendingCommits.push({
          version: this._history.read(undefined),
          entry: { changes, source },
        });
      }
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
    frame.originalRecords.clear();
    this._activeTxFrame = frame.parent;
    frame.contextTx.abort();
    this._historyAccumulator.discardFrom(this._history.read(undefined) + 1);
  }

  /**
   * @internal
   */
  public _flushHistory(): void {
    this._deliverHistory(this._historyAccumulator.flush());
  }

  private _deliverHistory(entries: readonly HistoryBatch<R>[]): void {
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

  private _flushCommits(version: number): void {
    if (this._pendingCommits.length === 0) {
      return;
    }
    const commits = this._pendingCommits;
    this._pendingCommits = [];
    for (const commit of commits) {
      if (commit.version <= version) {
        this._commitEmitter.fire(commit.entry);
      }
    }
  }

  private _unwindOverlappingFrames(target: StoreTransactionFrame<R>): void {
    let cursor = this._activeTxFrame;
    while (cursor !== null && cursor !== target) {
      cursor.settled = true;
      cursor.originalRecords.clear();
      cursor = cursor.parent;
    }
    target.settled = true;
    target.originalRecords.clear();
    this._activeTxFrame = target.parent;
    try {
      target.contextTx.abort();
    } finally {
      this._historyAccumulator.discardFrom(this._history.read(undefined) + 1);
    }
  }

  private _rememberOriginal(id: IdOf<R>, before: R | null): void {
    const originals = this._activeTxFrame!.originalRecords;
    if (!originals.has(id)) {
      originals.set(id, before);
    }
  }

  private _recordHistoryDiff(changes: RecordsDiff<R>): void {
    const nextVersion = this._history.read(undefined) + 1;
    const source: ChangeSource = this._activeTxFrame?.source ?? 'user';
    // A context savepoint may have rolled back and reused a pending commit's version.
    while (this._pendingCommits.length > 0 && this._pendingCommits.at(-1)!.version >= nextVersion) {
      this._pendingCommits.pop();
    }
    // Synchronous recorders see the pending version immediately. History listeners wait for
    // the outermost incremental transaction to settle.
    this._history.set(nextVersion, changes);
    this._historyAccumulator.add(
      { changes, source },
      nextVersion,
      this._changeEmitter.hasListeners() ? this._lastChangeListenerId : undefined
    );
  }

  private _flushSideEffects(frame: StoreTransactionFrame<R>): RecordsDiff<R> | undefined {
    // Keep the batches separate so each onWillCommit pass sees only its own changes while
    // onDidCommit can include all passes. Neither depends on a history subscription.
    const batches: RecordsDiff<R>[] = [];
    let firstUnreported = 0;
    let updateDepth = 0;
    let dispatchSource = frame.source;
    // Writes from table onDid* or onWillCommit hooks are local, even for remote input (AO8).
    frame.source = 'user';

    let batch = this._takePendingChanges(frame);
    do {
      const runHooks = this.areSideEffectsEnabled();
      if (++updateDepth > 100) {
        throw new Error('Maximum store update depth exceeded.');
      }

      if (batch.length > 0) {
        if (runHooks) {
          this._dispatchTableHooks(batch, dispatchSource);
        }

        // A table hook can subscribe to commit events. Keep earlier batches while cascading
        // so a listener registered in a later table pass still receives the full diff.
        if (
          frame.originalRecords.size > 0 ||
          this._sideEffects.hasWillCommitHandlers() ||
          this._commitEmitter.hasListeners()
        ) {
          batches.push(this._getBatchChanges(batch));
        }
      }

      batch = this._takePendingChanges(frame);
      if (
        batch.length === 0 &&
        this.areSideEffectsEnabled() &&
        this._sideEffects.hasWillCommitHandlers()
      ) {
        const changes = createEmptyRecordsDiff<R>();
        squashRecordDiffsMutable(changes, batches, firstUnreported, this._recordEquals);
        firstUnreported = batches.length;
        this._sideEffects.handleWillCommit(changes, dispatchSource);
        batch = this._takePendingChanges(frame);
      }
      dispatchSource = 'user';
    } while (batch.length > 0);

    if (!this._commitEmitter.hasListeners()) {
      return undefined;
    }
    return batches.length === 1
      ? batches[0]
      : squashRecordDiffs(batches, { isEqual: this._recordEquals });
  }

  private _takePendingChanges(frame: StoreTransactionFrame<R>): readonly PendingRecordChange<R>[] {
    if (frame.originalRecords.size === 0) {
      return EMPTY_ARRAY;
    }
    if (!this.areSideEffectsEnabled() && !this._commitEmitter.hasListeners()) {
      frame.originalRecords.clear();
      return EMPTY_ARRAY;
    }

    // A nested IncrementalContext savepoint can restore records without touching the store
    // frame. Snapshot the surviving values before any table hook can start the next pass.
    const batch: PendingRecordChange<R>[] = [];
    for (const [id, before] of frame.originalRecords) {
      const after = this._records.read(id, undefined) ?? null;
      if (before === after || (before && after && this._areRecordsEqual(before, after))) {
        continue;
      }
      batch.push({ before, after });
    }
    frame.originalRecords.clear();
    return batch;
  }

  private _dispatchTableHooks(batch: readonly PendingRecordChange<R>[], source: ChangeSource): void {
    for (const { before, after } of batch) {
      if (before !== null && after !== null) {
        this._sideEffects.handleDidUpdate(before, after, source);
      } else if (before !== null) {
        this._sideEffects.handleDidDelete(before, source);
      } else if (after !== null) {
        this._sideEffects.handleDidCreate(after, source);
      }
    }
  }

  private _getBatchChanges(batch: readonly PendingRecordChange<R>[]): RecordsDiff<R> {
    const changes = createEmptyRecordsDiff<R>();
    for (const { before, after } of batch) {
      if (before !== null && after !== null) {
        changes.updated[after.id as IdOf<R>] = [before, after];
      } else if (before !== null) {
        changes.removed[before.id as IdOf<R>] = before;
      } else if (after !== null) {
        changes.added[after.id as IdOf<R>] = after;
      }
    }
    return changes;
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
