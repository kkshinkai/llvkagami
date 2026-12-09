import {
  AbstractIncrementalValue,
  registerComputedFactory,
} from './abstract-incremental-value.js';
import { CaptureSession } from './capture.js';
import { EMPTY_ARRAY, GLOBAL_START_EPOCH, RESET_VALUE, UNINITIALIZED } from './constants.js';
import { equals, haveParentsChanged } from './helpers.js';
import { HistoryBuffer } from './history-buffer.js';
import type { IncrementalContext, Revision } from './incremental-context.js';
import {
  WithDiff,
  type ComputeDiff,
  type EqualityComparer,
  type GraphChildNode,
  type GraphParentNode,
  type IReader,
  type ValueOptions,
} from './types.js';

/**
 * Lazily evaluated, revision-cached derived incremental value bound to an
 * {@link IncrementalContext}.
 *
 * Caching and invalidation guarantees:
 * - **Lazy**: `compute` never runs at construction; it first runs on the first `get()`,
 *   `read(reader)`, `readDiff(reader)`, or `getDiffSince(revision)`.
 * - **Cached**: Even without active downstream subscribers, repeated reads reuse the cached value
 *   without re-running `compute` unless a captured parent changed. When actively observed outside a
 *   transaction, unchanged subtrees short-circuit in O(1) via traversal epochs without scanning
 *   parents.
 * - **Value deduplication**: When recomputation yields an equal value (`options?.isEqual`, else
 *   `===`, `Object.is`, or `previous.equals(next)`), the previous object reference and change
 *   revision are retained so downstream computations do not recompute.
 * - **Error caching**: Thrown errors are cached and rethrown until a parent changes; entering the
 *   error state clears the history buffer and resets `previousValue` to {@link UNINITIALIZED} upon
 *   recovery.
 *
 * @example
 * ```ts
 * const context = new IncrementalContext();
 * const width = new WritableValue(context, 100);
 * const height = new WritableValue(context, 50);
 * const area = new ComputedValue(
 *   context,
 *   (reader) => width.read(reader) * height.read(reader)
 * );
 * ```
 */
export class ComputedValue<T, TDiff = unknown> extends AbstractIncrementalValue<T, TDiff> {
  /**
   * Returns `true` if `value` is the {@link UNINITIALIZED} sentinel passed on initial evaluation
   * or post-error recovery.
   */
  public static isUninitialized(value: unknown): value is UNINITIALIZED {
    return value === UNINITIALIZED;
  }

  /**
   * Returns `true` if `value` is a `ComputedValue` instance.
   */
  public static override is(value: unknown): value is ComputedValue<unknown, unknown> {
    return value instanceof ComputedValue;
  }

  /** @internal */
  public readonly _isComputedNode = true as const;
  /** @internal */
  public readonly _isEffectNode = false as const;
  /** @internal */
  public _lastTraversedEpoch = GLOBAL_START_EPOCH;
  /** @internal */
  public _debugAncestorEpochs: Map<GraphParentNode, number> | null = null;
  /** @internal */
  public readonly _parents: GraphParentNode[] = [];
  /** @internal */
  public _parentEpochs: number | number[] = GLOBAL_START_EPOCH;

  private readonly _name: string;
  private readonly _compute: (
    reader: IReader,
    previousValue: T | UNINITIALIZED
  ) => T | WithDiff<T, TDiff>;
  private readonly _isEqual: EqualityComparer<T>;
  private readonly _computeDiff: ComputeDiff<T, TDiff> | undefined;
  private readonly _historyBuffer: HistoryBuffer<TDiff> | undefined;

  private _lastChangedEpoch = GLOBAL_START_EPOCH;
  private _lastCheckedEpoch = GLOBAL_START_EPOCH;
  private _state: T | UNINITIALIZED = UNINITIALIZED;
  private _error: { readonly thrownValue: unknown } | null = null;

  public constructor(
    context: IncrementalContext,
    compute: (reader: IReader, previousValue: T | UNINITIALIZED) => T | WithDiff<T, TDiff>,
    options?: ValueOptions<T, TDiff>
  ) {
    super(context);
    this._name = options?.name || compute.name || 'ComputedValue';
    this._compute = compute;
    this._isEqual = options?.isEqual ?? equals;
    if (options?.historyLength) {
      this._historyBuffer = new HistoryBuffer<TDiff>(options.historyLength);
    }
    this._computeDiff = options?.computeDiff;
  }

  public getName(): string {
    return this._name;
  }

  /**
   * Returns `true` when at least one active effect or observer is listening to this
   * `ComputedValue` directly or transitively.
   */
  public isActivelyListening(): boolean {
    return !this._children.isEmpty();
  }

  public get(): T {
    return this._evaluateWithoutCapture(false);
  }

  public override getDiffSince(revision: Revision): RESET_VALUE | TDiff[] {
    this._ensureSameRevisionContext(revision);
    this._evaluateWithoutCapture(true);
    return this._getDiffSinceWithoutCapture(revision._epoch);
  }

  /** @internal */
  public _getLastChangedEpoch(): number {
    return this._lastChangedEpoch;
  }

  /** @internal */
  public _evaluateWithoutCapture(ignoreErrors?: boolean): T {
    const isNew = this._lastChangedEpoch === GLOBAL_START_EPOCH;
    const currentEpoch = this._context._epoch;

    if (
      !isNew &&
      (this._lastCheckedEpoch === currentEpoch ||
        (this.isActivelyListening() &&
          !this._context.isInTransaction() &&
          this._lastTraversedEpoch <= this._lastCheckedEpoch) ||
        !haveParentsChanged(this))
    ) {
      this._lastCheckedEpoch = currentEpoch;
      if (this._error !== null) {
        if (!ignoreErrors) {
          throw this._error.thrownValue;
        }
        return this._state as T;
      }
      return this._state as T;
    }

    const baselineEpoch =
      this._state === UNINITIALIZED ? GLOBAL_START_EPOCH : this._lastCheckedEpoch;
    const session = new CaptureSession(this, baselineEpoch);
    try {
      const result = this._compute(session, this._state);
      const nextValue = result instanceof WithDiff ? result.value : result;
      const wasUninitialized = this._state === UNINITIALIZED;
      const epoch = this._context._epoch;

      if (wasUninitialized || !this._isEqual(this._state as T, nextValue)) {
        if (this._historyBuffer !== undefined && !wasUninitialized) {
          const explicitDiff = result instanceof WithDiff ? result.diff : undefined;
          this._historyBuffer.pushEntry(
            this._lastChangedEpoch,
            epoch,
            explicitDiff !== undefined
              ? explicitDiff
              : this._computeDiff !== undefined
                ? this._computeDiff(this._state as T, nextValue)
                : RESET_VALUE
          );
        }
        this._lastChangedEpoch = epoch;
        this._state = nextValue;
      }

      this._error = null;
      this._lastCheckedEpoch = epoch;
      return this._state as T;
    } catch (thrownValue) {
      const epoch = this._context._epoch;
      if (this._error === null) {
        this._state = UNINITIALIZED;
        this._lastChangedEpoch = epoch;
      }
      this._lastCheckedEpoch = epoch;
      if (this._historyBuffer !== undefined) {
        this._historyBuffer.clear();
      }
      this._error = { thrownValue };
      if (!ignoreErrors) {
        throw thrownValue;
      }
      return this._state as T;
    } finally {
      session.finish();
    }
  }

  /** @internal */
  public _getDiffSinceWithoutCapture(epoch: number): RESET_VALUE | TDiff[] {
    if (epoch >= this._lastChangedEpoch) {
      return EMPTY_ARRAY as unknown as TDiff[];
    }
    return this._historyBuffer?.getChangesSince(epoch) ?? RESET_VALUE;
  }

  protected override _onFirstChildAdded(): void {
    // If this computed was previously evaluated at an older epoch while unobserved, mark its
    // traversal epoch dirty so a passive `keepObserved` attachment forces a parent check on the
    // next `get()` before trusting the O(1) traversal-epoch fast path.
    if (this._lastCheckedEpoch < this._context._epoch) {
      this._lastTraversedEpoch = this._context._epoch;
    }
  }

  protected override _isEqualForEvent(a: T, b: T): boolean {
    return this._isEqual(a, b);
  }
}

registerComputedFactory(
  (context, compute, options) => new ComputedValue(context, compute, options)
);

const _assertComputedChild: GraphChildNode = null as unknown as ComputedValue<unknown, unknown>;
void _assertComputedChild;
