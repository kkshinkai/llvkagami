import type { IDisposable } from '@llvkagami/lifecycle';
import { AbstractIncrementalValue } from './abstract-incremental-value.js';
import { EMPTY_ARRAY, RESET_VALUE } from './constants.js';
import { DebugNameData } from './debug-name.js';
import { equals } from './helpers.js';
import { HistoryBuffer } from './history-buffer.js';
import { advanceGlobalEpoch, getGlobalEpoch, valueDidChange } from './transaction.js';
import type {
  ComputeDiff,
  EqualityComparer,
  IWritableIncrementalValue,
  RollbackTarget,
  ValueOptions,
} from './types.js';

/**
 * Mutable incremental value cell whose writes advance the global epoch, optionally record sequential
 * diffs in a bounded history buffer, participate in `Transaction` rollback, and notify downstream
 * reactions.
 *
 * Equality and no-op semantics:
 * - Setting a value equal to the current value (via `options?.isEqual`, else `===`, `Object.is`, or
 *   `current.equals(next)`) is a complete no-op: the existing object reference is kept, the global
 *   epoch does not advance, no history entry is recorded, and no downstream reaction is scheduled.
 *
 * @example
 * ```ts
 * const count = new WritableValue(0, {
 *   name: 'count',
 *   historyLength: 16,
 *   computeDiff: (prev, next) => next - prev,
 * });
 *
 * count.set(5);
 * count.update((n) => n + 1);
 * ```
 */
export class WritableValue<T, TDiff = unknown>
  extends AbstractIncrementalValue<T, TDiff>
  implements IWritableIncrementalValue<T, TDiff>
{
  /**
   * Returns `true` if `value` is a `WritableValue` instance.
   */
  public static override is(value: unknown): value is WritableValue<unknown, unknown> {
    return value instanceof WritableValue;
  }

  /** @internal */
  public readonly _isComputedNode = false as const;

  private readonly _debugNameData: DebugNameData;
  private readonly _isEqual: EqualityComparer<T>;
  private readonly _computeDiff: ComputeDiff<T, TDiff> | undefined;
  private readonly _historyBuffer: HistoryBuffer<TDiff> | undefined;
  protected _current: T;
  private _lastChangedEpoch: number;

  public constructor(initialValue: T, options?: ValueOptions<T, TDiff>) {
    super();
    this._debugNameData = new DebugNameData(options?.owner, options?.name, undefined);
    this._current = initialValue;
    this._lastChangedEpoch = getGlobalEpoch();
    this._isEqual = options?.isEqual ?? equals;
    if (options?.historyLength) {
      this._historyBuffer = new HistoryBuffer<TDiff>(options.historyLength);
    }
    this._computeDiff = options?.computeDiff;
  }

  public getName(): string {
    return this._debugNameData.getName(this, 'WritableValue');
  }

  public get(): T {
    return this._current;
  }

  public getLastChangedEpoch(): number {
    return this._lastChangedEpoch;
  }

  public getDiffSince(epoch: number): RESET_VALUE | TDiff[] {
    return this._getDiffSinceWithoutCapture(epoch);
  }

  public set(value: T, diff?: TDiff): T {
    if (this._isEqual(this._current, value)) {
      return this._current;
    }

    // Run user `computeDiff` before advancing the global epoch so any dependent `ComputedValue` it
    // reads is checked at the pre-write epoch rather than prematurely stamped at the new epoch.
    let historyDiff: TDiff | RESET_VALUE | undefined;
    if (this._historyBuffer !== undefined) {
      historyDiff =
        diff !== undefined
          ? diff
          : this._computeDiff !== undefined
            ? this._computeDiff(
                this._current,
                value,
                this._lastChangedEpoch,
                getGlobalEpoch() + 1
              )
            : RESET_VALUE;
    }

    advanceGlobalEpoch();
    const epoch = getGlobalEpoch();

    if (this._historyBuffer !== undefined) {
      this._historyBuffer.pushEntry(this._lastChangedEpoch, epoch, historyDiff);
    }

    this._lastChangedEpoch = epoch;
    const oldValue = this._current;
    this._setValue(value);

    valueDidChange(this, oldValue);

    return value;
  }

  public update(updater: (current: T) => T): T {
    return this.set(updater(this._current));
  }

  /** @internal */
  public _evaluateWithoutCapture(_ignoreErrors?: boolean): T {
    return this._current;
  }

  /** @internal */
  public _getDiffSinceWithoutCapture(epoch: number): RESET_VALUE | TDiff[] {
    if (epoch >= this._lastChangedEpoch) {
      return EMPTY_ARRAY as unknown as TDiff[];
    }
    return this._historyBuffer?.getChangesSince(epoch) ?? RESET_VALUE;
  }

  /** @internal */
  public _restoreValueOnAbort(initialValue: T): void {
    this.set(initialValue);
    this._historyBuffer?.clear();
  }

  protected _setValue(nextValue: T): void {
    this._current = nextValue;
  }

  protected override _isEqualForEvent(a: T, b: T): boolean {
    return this._isEqual(a, b);
  }
}

/**
 * `WritableValue` subclass that owns the lifetime of its `IDisposable` value (modeled after VS Code
 * `DisposableObservableValue`).
 *
 * Ownership contract:
 * - Assigning a new distinct value immediately disposes the outgoing value.
 * - Calling {@link dispose} disposes the currently held value (subsequent `dispose()` calls are
 *   no-ops).
 * - Caveat: Because outgoing values are disposed immediately upon replacement, do not mutate a
 *   `DisposableWritableValue` inside a transaction that may later abort and restore the disposed
 *   instance.
 */
export class DisposableWritableValue<T extends IDisposable | undefined, TDiff = unknown>
  extends WritableValue<T, TDiff>
  implements IDisposable
{
  private _isDisposed = false;

  public dispose(): void {
    if (this._isDisposed) {
      return;
    }
    this._isDisposed = true;
    const current = this._current;
    this._current = undefined as T;
    current?.dispose();
  }

  public isDisposed(): boolean {
    return this._isDisposed;
  }

  protected override _setValue(nextValue: T): void {
    if (this._current === nextValue) {
      return;
    }
    const previous = this._current;
    this._current = nextValue;
    previous?.dispose();
  }
}

const _assertWritableRollback: RollbackTarget = null as unknown as WritableValue<unknown, unknown>;
void _assertWritableRollback;
