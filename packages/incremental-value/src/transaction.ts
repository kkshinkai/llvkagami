import { GLOBAL_START_EPOCH } from './constants.js';
import type {
  GraphChildNode,
  GraphEffectNode,
  GraphParentNode,
  ITransactionScope,
  RollbackTarget,
} from './types.js';

type TransactionState = 'active' | 'committed' | 'aborted';

let globalEpoch = GLOBAL_START_EPOCH + 1;
let globalIsReacting = false;
let currentTransaction: Transaction | null = null;
let cleanupReactors: Set<GraphEffectNode> | null = null;
let traverseReactors: Set<GraphEffectNode> | undefined;

function traverseChild(child: GraphChildNode): void {
  if (child._lastTraversedEpoch === globalEpoch) {
    return;
  }

  child._lastTraversedEpoch = globalEpoch;

  if (child._isEffectNode) {
    traverseReactors!.add(child as GraphEffectNode);
  } else {
    (child as unknown as GraphParentNode)._children.visit(traverseChild);
  }
}

function traverseTargetForCleanup(target: RollbackTarget): void {
  cleanupReactors ??= new Set<GraphEffectNode>();
  traverseReactors = cleanupReactors;
  target._children.visit(traverseChild);
}

function flushChanges(targets: Iterable<RollbackTarget>): void {
  if (globalIsReacting) {
    for (const target of targets) {
      traverseTargetForCleanup(target);
    }
    return;
  }

  const outerTransaction = currentTransaction;
  try {
    currentTransaction = null;
    globalIsReacting = true;

    const reactors = new Set<GraphEffectNode>();
    traverseReactors = reactors;
    for (const target of targets) {
      target._children.visit(traverseChild);
    }

    for (const reactor of reactors) {
      reactor._maybeScheduleEffect();
    }

    let updateDepth = 0;
    while (cleanupReactors?.size) {
      if (updateDepth++ > 1000) {
        throw new Error('Reaction update depth limit exceeded');
      }
      const nextBatch = cleanupReactors;
      cleanupReactors = null;
      for (const reactor of nextBatch) {
        reactor._maybeScheduleEffect();
      }
    }
  } finally {
    cleanupReactors = null;
    globalIsReacting = false;
    currentTransaction = outerTransaction;
    traverseReactors = undefined;
  }
}

/**
 * @internal
 */
export function getGlobalEpoch(): number {
  return globalEpoch;
}

/**
 * @internal
 */
export function advanceGlobalEpoch(): void {
  globalEpoch++;
}

/**
 * @internal
 */
export function getIsInTransaction(): boolean {
  return currentTransaction !== null;
}

/**
 * Records `previousValue` in the active transaction for rollback, or flushes downstream reactions
 * synchronously when outside a transaction.
 *
 * @internal
 */
export function valueDidChange(target: RollbackTarget, previousValue: unknown): void {
  if (currentTransaction !== null) {
    if (!currentTransaction._initialValues.has(target)) {
      currentTransaction._initialValues.set(target, previousValue);
    }
  } else {
    flushChanges([target]);
  }
}

class JoinedTransactionScope implements ITransactionScope {
  private _settled = false;

  public commit(): void {
    if (this._settled) {
      throw new Error('Transaction scope has already settled');
    }
    this._settled = true;
  }

  public dispose(): void {
    this._settled = true;
  }
}

/**
 * Explicit transaction scope that batches mutations, defers reaction execution until the outermost
 * transaction commits, and supports nested savepoint rollback.
 *
 * Usage pattern:
 * Always pair `new Transaction()` (or `Transaction.joinOrBegin()`) with `try { ... } finally { tx.dispose(); }`.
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
 * const tx = new Transaction();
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
   * Joins the currently active transaction if one is open; otherwise opens and returns a new root
   * `Transaction`.
   *
   * Because a joined scope shares the enclosing transaction's rollback baseline, throwing and
   * catching an exception inside the joined scope does not roll back intermediate writes on its
   * own; use `new Transaction()` whenever independent nested rollback is required.
   */
  public static joinOrBegin(): ITransactionScope {
    if (currentTransaction !== null) {
      return new JoinedTransactionScope();
    }
    return new Transaction();
  }

  /**
   * Returns `true` while a synchronous or asynchronous transaction is currently open.
   */
  public static isInTransaction(): boolean {
    return currentTransaction !== null;
  }

  /**
   * Returns the current global epoch counter shared across all incremental values.
   */
  public static getCurrentEpoch(): number {
    return globalEpoch;
  }

  /**
   * Runs `operation` inside a shared asynchronous transaction that defers reaction execution across
   * `await` points until all participating async operations settle, rolling back atomically if any
   * participant rejects.
   *
   * Throws (rejects) if called while a synchronous `Transaction` is open. If called during an
   * active reaction flush, waits via microtask until the reaction flush finishes before starting.
   */
  public static async deferAsyncEffects<T>(operation: () => Promise<T>): Promise<T> {
    if (currentTransaction?._isSync) {
      throw new Error('deferAsyncEffects cannot be called during a sync transaction');
    }

    while (globalIsReacting) {
      await new Promise<void>((resolve) => queueMicrotask(resolve));
    }

    if (currentTransaction?._isSync) {
      throw new Error('deferAsyncEffects cannot be called during a sync transaction');
    }

    const txn = currentTransaction ?? Transaction._createAsync();
    txn._asyncProcessCount++;

    let result: T | undefined;
    let caughtError: unknown = undefined;
    try {
      result = await operation();
    } catch (error) {
      // Store `null` when `undefined` itself was thrown so `caughtError !== undefined` remains true.
      caughtError = error ?? null;
    }

    if (--txn._asyncProcessCount > 0) {
      if (caughtError !== undefined) {
        throw caughtError;
      }
      return result as T;
    }

    try {
      if (caughtError !== undefined) {
        txn.abort();
        throw caughtError;
      }
      txn.commit();
      return result as T;
    } finally {
      if (currentTransaction === txn) {
        currentTransaction = null;
      }
    }
  }

  private static _createAsync(): Transaction {
    return new Transaction(false);
  }

  /** @internal */
  public readonly _parent: Transaction | null;
  /** @internal */
  public readonly _isSync: boolean;
  /** @internal */
  public _initialValues = new Map<RollbackTarget, unknown>();
  /** @internal */
  public _asyncProcessCount = 0;

  private _state: TransactionState = 'active';

  /**
   * Opens a new synchronous transaction (nested inside any active transaction on the stack).
   */
  public constructor();
  /**
   * @internal
   */
  public constructor(isSync: boolean);
  public constructor(isSync = true) {
    this._parent = currentTransaction;
    this._isSync = isSync;
    currentTransaction = this;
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
   * transaction has not been settled yet.
   */
  public commit(): void {
    if (this._state !== 'active') {
      throw new Error('Transaction has already settled');
    }
    if (currentTransaction !== this) {
      this._unwindOverlappingChildren();
      throw new Error('Transaction boundaries overlap');
    }

    this._state = 'committed';
    this._settleToParent();
  }

  /**
   * Reverts every value modified during this transaction back to the value it held when this
   * transaction began, clears the history buffers of modified values, and advances the global
   * epoch.
   */
  public abort(): void {
    if (this._state !== 'active') {
      throw new Error('Transaction has already settled');
    }
    if (currentTransaction !== this) {
      this._unwindOverlappingChildren();
      throw new Error('Transaction boundaries overlap');
    }

    this._state = 'aborted';
    globalEpoch++;

    // Keep `currentTransaction === this` while restoring values so each restoration is recorded
    // against `this` rather than triggering an isolated reaction flush mid-rollback.
    this._initialValues.forEach((initialValue, target) => {
      target._restoreValueOnAbort(initialValue);
    });

    this._settleToParent();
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

  private _settleToParent(): void {
    if (this._parent === null) {
      currentTransaction = null;
      flushChanges(this._initialValues.keys());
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
    currentTransaction = this._parent;
  }

  private _unwindOverlappingChildren(): void {
    let cursor = currentTransaction;
    while (cursor !== null && cursor !== this) {
      cursor._state = 'aborted';
      cursor = cursor._parent;
    }
    this._state = 'aborted';
    currentTransaction = this._parent;
  }
}
