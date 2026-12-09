import type { Event } from '@llvkagami/event';
import type { IDisposable } from '@llvkagami/lifecycle';
import { AbstractIncrementalValue } from './abstract-incremental-value.js';
import { EMPTY_ARRAY, RESET_VALUE } from './constants.js';
import { equals } from './helpers.js';
import { HistoryBuffer } from './history-buffer.js';
import type { IncrementalContext, Revision } from './incremental-context.js';
import type {
  ComputeDiff,
  EqualityComparer,
  FromEventValueOptions,
  RollbackTarget,
} from './types.js';

/**
 * Bridges an imperative `@llvkagami/event` `Event<TEvent>` into a lazy `IIncrementalValue<T>`
 * bound to an {@link IncrementalContext} (combining VS Code `FromEventObservable` lazy subscription
 * semantics with revision and `HistoryBuffer` tracking).
 *
 * Subscription lifecycle:
 * - **Unobserved**: Holds no listener on `event`. Calling `get()` or `read(undefined)` invokes
 *   `compute(undefined)` on demand and advances the context revision if the value changed.
 * - **Observed (`0 -> 1` active listeners)**: Polls `compute(undefined)` to synchronize any change
 *   that occurred while unobserved, then subscribes to `event`; each firing invokes
 *   `compute(eventPayload)` and updates the stored value, history buffer, and downstream
 *   reactions.
 * - **Unobserved again (`1 -> 0` active listeners) or `dispose()`**: Disposes the `Event`
 *   subscription immediately so no listener leaks on the source emitter.
 *
 * @example
 * ```ts
 * const online = new FromEventValue(
 *   context,
 *   connection.onDidChangeStatus,
 *   () => connection.isOnline(),
 *   { name: 'isOnline' }
 * );
 * ```
 */
export class FromEventValue<T, TEvent = unknown, TDiff = unknown>
  extends AbstractIncrementalValue<T, TDiff>
  implements IDisposable
{
  /** @internal */
  public readonly _isComputedNode = false as const;

  private readonly _name: string;
  private readonly _event: Event<TEvent>;
  private readonly _computeValue: (event: TEvent | undefined) => T;
  private readonly _isEqual: EqualityComparer<T>;
  private readonly _computeDiff: ComputeDiff<T, TDiff> | undefined;
  private readonly _getDiff:
    | ((event: TEvent, previousValue: T, nextValue: T) => TDiff | RESET_VALUE)
    | undefined;
  private readonly _historyBuffer: HistoryBuffer<TDiff> | undefined;

  private _current: T;
  private _lastChangedEpoch: number;
  private _subscription: IDisposable | undefined = undefined;
  private _isDisposed = false;

  public constructor(
    context: IncrementalContext,
    event: Event<TEvent>,
    compute: (event: TEvent | undefined) => T,
    options?: FromEventValueOptions<T, TEvent, TDiff>
  ) {
    super(context);
    this._name = options?.name || compute.name || 'FromEventValue';
    this._event = event;
    this._computeValue = compute;
    this._isEqual = options?.isEqual ?? equals;
    this._computeDiff = options?.computeDiff;
    this._getDiff = options?.getDiff;
    if (options?.historyLength) {
      this._historyBuffer = new HistoryBuffer<TDiff>(options.historyLength);
    }
    this._current = compute(undefined);
    this._lastChangedEpoch = context._epoch;
  }

  public getName(): string {
    return this._name;
  }

  public get(): T {
    return this._evaluateWithoutCapture(false);
  }

  public override getDiffSince(revision: Revision): RESET_VALUE | TDiff[] {
    this._ensureSameRevisionContext(revision);
    this._evaluateWithoutCapture(true);
    return this._getDiffSinceWithoutCapture(revision._epoch);
  }

  public isDisposed(): boolean {
    return this._isDisposed;
  }

  public dispose(): void {
    if (this._isDisposed) {
      return;
    }
    this._isDisposed = true;
    this._subscription?.dispose();
    this._subscription = undefined;
  }

  /** @internal */
  public _getLastChangedEpoch(): number {
    return this._lastChangedEpoch;
  }

  /** @internal */
  public _evaluateWithoutCapture(_ignoreErrors?: boolean): T {
    if (this._subscription === undefined && !this._isDisposed) {
      this._applyNextValue(this._computeValue(undefined), undefined);
    }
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
    this._applyNextValue(initialValue, undefined);
    this._historyBuffer?.clear();
  }

  protected override _onFirstChildAdded(): void {
    if (this._isDisposed) {
      return;
    }
    if (this._subscription === undefined) {
      this._applyNextValue(this._computeValue(undefined), undefined);
      this._subscription = this._event((payload) => {
        const nextValue = this._computeValue(payload);
        const explicitDiff =
          this._getDiff !== undefined
            ? this._getDiff(payload, this._current, nextValue)
            : undefined;
        this._applyNextValue(nextValue, explicitDiff);
      });
    }
  }

  protected override _onLastChildRemoved(): void {
    this._subscription?.dispose();
    this._subscription = undefined;
  }

  protected override _isEqualForEvent(a: T, b: T): boolean {
    return this._isEqual(a, b);
  }

  private _applyNextValue(nextValue: T, explicitDiff: TDiff | RESET_VALUE | undefined): void {
    if (this._isEqual(this._current, nextValue)) {
      return;
    }

    let historyDiff: TDiff | RESET_VALUE | undefined;
    if (this._historyBuffer !== undefined) {
      historyDiff =
        explicitDiff !== undefined
          ? explicitDiff
          : this._computeDiff !== undefined
            ? this._computeDiff(this._current, nextValue)
            : RESET_VALUE;
    }

    const epoch = this._context._advanceEpoch();

    if (this._historyBuffer !== undefined) {
      this._historyBuffer.pushEntry(this._lastChangedEpoch, epoch, historyDiff);
    }

    const previousValue = this._current;
    this._current = nextValue;
    this._lastChangedEpoch = epoch;

    this._context._valueDidChange(this, previousValue);
  }
}

const _assertFromEventRollback: RollbackTarget =
  null as unknown as FromEventValue<unknown, unknown, unknown>;
void _assertFromEventRollback;
