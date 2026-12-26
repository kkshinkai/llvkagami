import { Emitter, type Event } from '@llvkagami/event';
import { GLOBAL_START_EPOCH } from './constants.js';
import type {
  GraphChildNode,
  GraphEffectNode,
  GraphParentNode,
  IEquatable,
  ITransactionScope,
  RollbackTarget,
} from './types.js';

/** Final result reported by {@link Transaction.onDidResolve}, including any enclosing rollback. */
export type TransactionOutcome = 'committed' | 'aborted';
type TransactionState = 'active' | TransactionOutcome;

const JOINED_TRANSACTION_SCOPE: ITransactionScope = Object.freeze({
  commit(): void {},
  dispose(): void {},
});

/**
 * Opaque point-in-time marker issued by an {@link IncrementalContext} for external imperative
 * `value.getDiffSince(revision)` queries and ordering comparisons.
 *
 * Carries a reference to its originating `IncrementalContext` so passing a `Revision` from one
 * context into a value or `Revision` from another context fails immediately rather than comparing
 * unrelated internal counters.
 */
export class Revision implements IEquatable<Revision> {
  /**
   * @internal
   */
  public static _create(context: IncrementalContext, epoch: number): Revision {
    return new Revision(context, epoch);
  }

  /** @internal */
  public readonly _context: IncrementalContext;
  /** @internal */
  public readonly _epoch: number;

  private constructor(context: IncrementalContext, epoch: number) {
    this._context = context;
    this._epoch = epoch;
  }

  /**
   * Returns the {@link IncrementalContext} that issued this revision.
   */
  public getContext(): IncrementalContext {
    return this._context;
  }

  /**
   * Returns `true` if `other` was issued by the same {@link IncrementalContext} at the exact same
   * logical point in time.
   */
  public equals(other: Revision): boolean {
    return this._context === other._context && this._epoch === other._epoch;
  }

  /**
   * Compares this revision chronologically with `other` from the same {@link IncrementalContext},
   * returning `-1` if earlier, `0` if equal, or `1` if later.
   *
   * Throws if `other` belongs to a different `IncrementalContext`.
   */
  public compareTo(other: Revision): number {
    if (this._context !== other._context) {
      throw new Error('Cannot compare revisions from different IncrementalContext instances');
    }
    if (this._epoch < other._epoch) {
      return -1;
    }
    if (this._epoch > other._epoch) {
      return 1;
    }
    return 0;
  }
}

/**
 * Explicit transaction savepoint opened via {@link IncrementalContext.beginTransaction} that
 * batches mutations, defers reaction execution until the outermost transaction on that context
 * commits, and supports nested savepoint rollback.
 *
 * Usage pattern:
 * Always pair `context.beginTransaction()` (or `context.joinOrBeginTransaction()`) with
 * `try { ... } finally { tx.dispose(); }`.
 * - Calling {@link commit} commits all changes (flushing reactions when outermost, or folding
 *   rollback baselines into the parent transaction when nested).
 * - Calling {@link abort} reverts every value modified inside this transaction to the value it held
 *   when this transaction started and clears its diff history buffer.
 * - Calling {@link dispose} in `finally` is a no-op if {@link commit} or {@link abort} already ran,
 *   and automatically calls {@link abort} if neither ran (such as when an exception is thrown or
 *   the caller returns early before `commit()`).
 *
 * @example
 * ```ts
 * const tx = context.beginTransaction();
 * try {
 *   x.set(10);
 *   y.set(20);
 *   tx.commit();
 * } finally {
 *   tx.dispose();
 * }
 * ```
 */
export class Transaction implements ITransactionScope {
  /**
   * @internal
   */
  public static _begin(context: IncrementalContext): Transaction {
    return new Transaction(context);
  }

  /** @internal */
  public readonly _parent: Transaction | null;
  /** @internal */
  public _initialValues = new Map<RollbackTarget, unknown>();

  private readonly _context: IncrementalContext;
  private _state: TransactionState = 'active';
  private _resolution: Emitter<TransactionOutcome> | undefined;

  /**
   * Fires once when this savepoint's final outcome is known. An abort resolves the
   * savepoint immediately. A nested commit inherits the parent's eventual outcome.
   * Listeners run once values have settled, before queued reactions execute, and
   * are then released automatically. This lets owners retire subscriptions first.
   * Subscribe while the transaction is active.
   *
   * @example
   * ```ts
   * const tx = context.beginTransaction();
   * try {
   *   tx.onDidResolve(outcome => {
   *     if (outcome === 'aborted') temporaryResources.dispose();
   *   });
   *   selectedId.set(nextId);
   *   tx.commit();
   * } finally {
   *   tx.dispose();
   * }
   * ```
   */
  public readonly onDidResolve: Event<TransactionOutcome> = (listener, thisArgs, disposables) => {
    if (!this.isActive()) {
      throw new Error('Transaction has already settled');
    }
    this._resolution ??= new Emitter<TransactionOutcome>();
    return this._resolution.event(listener, thisArgs, disposables);
  };

  private constructor(context: IncrementalContext) {
    this._context = context;
    this._parent = context._currentTransaction;
    context._currentTransaction = this;
  }

  /**
   * Returns the {@link IncrementalContext} on which this transaction was opened.
   */
  public getContext(): IncrementalContext {
    return this._context;
  }

  /**
   * Returns `true` if neither {@link commit} nor {@link abort} has been called yet.
   */
  public isActive(): boolean {
    return this._state === 'active';
  }

  /**
   * Commits all changes recorded in this transaction.
   *
   * Throws `'Transaction boundaries overlap'` if a nested child `Transaction` opened inside this
   * transaction on the same `IncrementalContext` has not been settled yet.
   */
  public commit(): void {
    if (this._state !== 'active') {
      throw new Error('Transaction has already settled');
    }
    if (this._context._currentTransaction !== this) {
      this._unwindOverlappingChildren();
      throw new Error('Transaction boundaries overlap');
    }

    this._state = 'committed';
    this._settleToParent('committed');
  }

  /**
   * Reverts every value modified during this transaction back to the value it held when this
   * transaction began, clears the history buffers of modified values, and advances the owning
   * context's revision clock.
   */
  public abort(): void {
    if (this._state !== 'active') {
      throw new Error('Transaction has already settled');
    }
    if (this._context._currentTransaction !== this) {
      this._unwindOverlappingChildren();
      throw new Error('Transaction boundaries overlap');
    }

    this._state = 'aborted';
    this._context._advanceEpoch();

    // Keep `_currentTransaction === this` while restoring values so each restoration is recorded
    // against `this` rather than triggering an isolated reaction flush mid-rollback.
    this._initialValues.forEach((initialValue, target) => {
      target._restoreValueOnAbort(initialValue);
    });

    this._settleToParent('aborted');
  }

  private _resolve(outcome: TransactionOutcome): void {
    const emitter = this._resolution;
    if (emitter !== undefined) {
      this._resolution = undefined;
      try {
        emitter.fire(outcome);
      } finally {
        emitter.dispose();
      }
    }
  }

  /**
   * Settles this transaction scope if still active by calling {@link abort}; otherwise does
   * nothing.
   */
  public dispose(): void {
    if (this._state === 'active') {
      this.abort();
    }
  }

  private _settleToParent(outcome: TransactionOutcome): void {
    if (this._parent === null) {
      this._context._currentTransaction = null;
      this._context._flushChanges(
        this._initialValues.keys(),
        this._resolution === undefined ? undefined : () => this._resolve(outcome)
      );
      return;
    }

    const parentValues = this._parent._initialValues;
    if (parentValues.size === 0) {
      this._parent._initialValues = this._initialValues;
    } else {
      this._initialValues.forEach((value, target) => {
        if (!parentValues.has(target)) {
          parentValues.set(target, value);
        }
      });
    }
    this._context._currentTransaction = this._parent;
    if (this._resolution !== undefined) {
      if (outcome === 'committed') {
        this._parent.onDidResolve(result => this._resolve(result));
      } else {
        this._resolve('aborted');
      }
    }
  }

  private _unwindOverlappingChildren(): void {
    while (this._context._currentTransaction !== this) {
      this._context._currentTransaction!.abort();
    }
    this.abort();
  }
}

/**
 * Isolated coordination context owning an independent revision clock, active transaction stack,
 * and pending reaction flush queues.
 *
 * Each application or document instance (such as an editor or store) should construct its own
 * `IncrementalContext` and pass it to the stateful incremental values and reactions belonging to
 * that graph. Multiple `IncrementalContext` instances coexist in the same process with zero shared
 * mutable global state.
 *
 * @example
 * ```ts
 * const context = new IncrementalContext();
 * const x = new WritableValue(context, 0);
 * const y = new WritableValue(context, 0);
 *
 * const tx = context.beginTransaction();
 * try {
 *   x.set(10);
 *   y.set(20);
 *   tx.commit();
 * } finally {
 *   tx.dispose();
 * }
 * ```
 */
export class IncrementalContext {
  /** @internal */
  public _epoch = GLOBAL_START_EPOCH + 1;
  /** @internal */
  public _currentTransaction: Transaction | null = null;

  private _isReacting = false;
  private _initialReactors: GraphEffectNode[] | null = null;
  private _cleanupReactors: Set<GraphEffectNode> | null = null;
  private readonly _visitChild: (child: GraphChildNode) => void;

  public constructor() {
    this._visitChild = (child) => this._traverseChild(child);
  }

  /**
   * Opens and pushes a new independent {@link Transaction} savepoint onto this context.
   */
  public beginTransaction(): Transaction {
    return Transaction._begin(this);
  }

  /**
   * Joins the currently active transaction on this context with zero allocation if one is already
   * open; otherwise opens and returns a new root {@link Transaction}.
   *
   * Because a joined scope shares the enclosing transaction's rollback baseline, throwing and
   * catching an exception inside the joined scope does not roll back intermediate writes on its
   * own; use {@link beginTransaction} whenever independent nested savepoint rollback is required.
   */
  public joinOrBeginTransaction(): ITransactionScope {
    if (this._currentTransaction !== null) {
      return JOINED_TRANSACTION_SCOPE;
    }
    return Transaction._begin(this);
  }

  /**
   * Returns `true` while a transaction is currently open on this context.
   */
  public isInTransaction(): boolean {
    return this._currentTransaction !== null;
  }

  /**
   * Captures an opaque {@link Revision} representing this context's current point in time for
   * subsequent `value.getDiffSince(revision)` queries.
   */
  public getRevision(): Revision {
    return Revision._create(this, this._epoch);
  }

  /**
   * @internal
   */
  public _advanceEpoch(): number {
    this._epoch++;
    return this._epoch;
  }

  /**
   * Records `previousValue` in the active transaction for rollback, or flushes downstream reactions
   * synchronously when outside a transaction and `target` has active listeners.
   *
   * @internal
   */
  public _valueDidChange(target: RollbackTarget, previousValue: unknown): void {
    if (this._currentTransaction !== null) {
      if (!this._currentTransaction._initialValues.has(target)) {
        this._currentTransaction._initialValues.set(target, previousValue);
      }
    } else if (!target._children.isEmpty()) {
      this._flushChanges([target]);
    }
  }

  /**
   * @internal
   */
  public _flushChanges(
    targets: Iterable<RollbackTarget>,
    resolve?: () => void
  ): void {
    if (this._isReacting) {
      for (const target of targets) {
        target._children.visit(this._visitChild);
      }
      resolve?.();
      return;
    }

    const outerTransaction = this._currentTransaction;
    try {
      this._currentTransaction = null;
      this._isReacting = true;

      const reactors: GraphEffectNode[] = [];
      this._initialReactors = reactors;
      for (const target of targets) {
        target._children.visit(this._visitChild);
      }
      this._initialReactors = null;
      // Invalidate computed caches before observers inspect committed values. Old
      // subscriptions can now detach before any of the queued effects execute.
      resolve?.();

      for (let i = 0, n = reactors.length; i < n; i++) {
        reactors[i]._maybeScheduleEffect();
      }

      let updateDepth = 0;
      while (this._cleanupReactors !== null && this._cleanupReactors.size > 0) {
        if (updateDepth++ > 1000) {
          throw new Error('Reaction update depth limit exceeded');
        }
        const nextBatch = this._cleanupReactors;
        this._cleanupReactors = null;
        for (const reactor of nextBatch) {
          reactor._maybeScheduleEffect();
        }
      }
    } finally {
      this._cleanupReactors = null;
      this._isReacting = false;
      this._currentTransaction = outerTransaction;
      this._initialReactors = null;
    }
  }

  private _traverseChild(child: GraphChildNode): void {
    if (child._lastTraversedEpoch === this._epoch) {
      return;
    }

    child._lastTraversedEpoch = this._epoch;

    if (child._isEffectNode) {
      const reactor = child as GraphEffectNode;
      if (this._initialReactors !== null) {
        this._initialReactors.push(reactor);
      } else {
        this._cleanupReactors ??= new Set<GraphEffectNode>();
        this._cleanupReactors.add(reactor);
      }
    } else {
      (child as unknown as GraphParentNode)._children.visit(this._visitChild);
    }
  }
}
