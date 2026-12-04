import type { Event } from '@llvkagami/event';
import type { DisposableStore, IDisposable } from '@llvkagami/lifecycle';
import type { ArraySet } from './array-set.js';
import type { RESET_VALUE } from './constants.js';
import type { DebugNameSource, DebugOwner } from './debug-name.js';

/**
 * Value-object contract consulted by default change detection when strict (`===`) and `Object.is`
 * comparisons report inequality.
 *
 * Only the **previous** value's `equals` method is called (`previous.equals(next)`).
 */
export interface IEquatable<T> {
  equals(other: T): boolean;
}

/**
 * Custom comparator deciding whether `a` (the previous value) and `b` (the candidate new value)
 * represent the same logical value.
 */
export type EqualityComparer<T> = (a: T, b: T) => boolean;

/**
 * Computes a sequential diff entry describing the transition from `previousValue` to `nextValue`.
 *
 * Return {@link RESET_VALUE} when no compact diff can represent the transition; doing so clears the
 * value's history buffer so downstream incremental consumers rebuild cleanly from scratch.
 *
 * For a `WritableValue`, `lastComputedEpoch` is the epoch when `previousValue` was set. For a
 * `ComputedValue`, `lastComputedEpoch` is the epoch at which `previousValue` was last verified.
 */
export type ComputeDiff<T, TDiff> = (
  previousValue: T,
  nextValue: T,
  lastComputedEpoch: number,
  currentEpoch: number
) => TDiff | RESET_VALUE;

/**
 * Pairs a newly computed value with an incremental diff produced alongside it inside a
 * `ComputedValue` callback.
 *
 * When a `ComputedValue` has `historyLength` configured, returning `WithDiff.of(nextValue, diff)`
 * records `diff` directly in the history buffer without invoking `ValueOptions.computeDiff`.
 * Calling `get()` or `read(reader)` on the `ComputedValue` always unwraps and returns `value`.
 *
 * @example
 * ```ts
 * const doubled = new ComputedValue<number, number>(
 *   (reader, previous) => {
 *     const next = count.read(reader) * 2;
 *     if (ComputedValue.isUninitialized(previous)) {
 *       return next;
 *     }
 *     return WithDiff.of(next, next - previous);
 *   },
 *   { historyLength: 16 }
 * );
 * ```
 */
export class WithDiff<T, TDiff> {
  /**
   * Wraps `value` together with `diff` for return from a `ComputedValue` computation.
   */
  public static of<T, TDiff>(value: T, diff: TDiff): WithDiff<T, TDiff> {
    return new WithDiff(value, diff);
  }

  public readonly value: T;
  public readonly diff: TDiff;

  public constructor(value: T, diff: TDiff) {
    this.value = value;
    this.diff = diff;
  }
}

/**
 * Scoped dependency tracker passed into `ComputedValue` and `Reaction` callbacks.
 *
 * Ownership and lifetime contract:
 * - A reader is valid **only** for the synchronous duration of the callback invocation that
 *   received it. Calling any method on an expired reader throws an `Error`.
 * - Pass `reader` down helper or model query methods (`model.getZoom(reader)`) to subscribe the
 *   enclosing computation or reaction to every value read along that call path.
 * - Pass `undefined` (or call `value.get()`) when reading a value intentionally without recording
 *   a dependency.
 */
export interface IReader {
  /**
   * Evaluates `value`, registers it as a dependency of the active computation or reaction, and
   * returns its current value.
   */
  read<T>(value: IIncrementalValueWithDiff<T, any>): T;

  /**
   * Brings `value` up to date, registers it as a dependency of the active computation or reaction,
   * and returns all diffs recorded since `epoch` (or {@link RESET_VALUE} if history is unavailable).
   */
  readDiffSince<T, TDiff>(
    value: IIncrementalValueWithDiff<T, TDiff>,
    epoch: number
  ): RESET_VALUE | TDiff[];

  /**
   * Arms one-shot diagnostic logging for the **next** execution of the current `ComputedValue` or
   * `Reaction`. On that next run, logs the tree of ancestor values whose epochs advanced.
   */
  traceChanges(): void;
}

/**
 * Extended reader passed into `Reaction` callbacks with per-run `DisposableStore` management and
 * synchronous self-disposal support (modeled after VS Code `IReaderWithStore` and
 * `IReaderWithDispose`).
 */
export interface IReactionReader extends IReader {
  /**
   * Lazily allocates a `DisposableStore` whose registered items are disposed immediately **before**
   * the reaction re-executes and when the reaction itself is disposed.
   */
  getStore(): DisposableStore;

  /**
   * Lazily allocates a `DisposableStore` whose registered items are disposed immediately **after**
   * the next execution finishes (allowing the next run to inspect resources from the previous run
   * before they are torn down) and when the reaction itself is disposed.
   */
  getDelayedStore(): DisposableStore;

  /**
   * Permanently disposes the enclosing `Reaction`. Safe to call synchronously during the very
   * first execution of `Reaction.autorun`.
   */
  disposeReaction(): void;
}

/**
 * Read-only incremental value container with optional sequential diff history of type `TDiff`.
 *
 * Prefer {@link IIncrementalValue} in signatures that do not inspect diffs so TypeScript displays
 * single-parameter `IIncrementalValue<T>` in IDE hovers.
 */
export interface IIncrementalValueWithDiff<T, TDiff = unknown> {
  /**
   * Event fired after this value transitions to a new distinct value.
   *
   * Backed lazily by an `@llvkagami/event` `Emitter<T>` that attaches an internal reaction only
   * while at least one listener is subscribed, allocating nothing when unused. Aborted transactions
   * that restore the value back to its pre-transaction state do not emit a spurious event.
   */
  readonly onDidChange: Event<T>;

  /**
   * Creates an `Event<T>` sharing a single `Emitter<T>` across subscribers and optionally registers
   * that `Emitter` into `store` (equivalent to VS Code `Event.fromObservable`).
   */
  toEvent(store?: DisposableStore): Event<T>;

  /**
   * Creates a lightweight `Event<void>` that attaches an independent reaction per listener without
   * allocating a shared `Emitter` (equivalent to VS Code `Event.fromObservableLight`).
   */
  toEventLight(): Event<void>;

  /**
   * Diagnostic name of this value for debugging and change-trace logs.
   */
  getName(): string;

  /**
   * Evaluates and returns the current value **without** capturing a dependency.
   */
  get(): T;

  /**
   * Evaluates and returns the current value, registering `this` on `reader` when `reader` is
   * defined, or delegating to {@link get} when `reader` is `undefined`.
   */
  read(reader: IReader | undefined): T;

  /**
   * Global epoch at which this value last changed to a non-equal value.
   */
  getLastChangedEpoch(): number;

  /**
   * Returns the ordered diffs recorded between `epoch` and the current state **without** capturing
   * a dependency, or {@link RESET_VALUE} if contiguous history since `epoch` is unavailable.
   */
  getDiffSince(epoch: number): RESET_VALUE | TDiff[];

  /**
   * Returns the ordered diffs recorded between `epoch` and the current state, registering `this`
   * on `reader` when `reader` is defined.
   */
  readDiffSince(reader: IReader | undefined, epoch: number): RESET_VALUE | TDiff[];

  /**
   * Keeps this value actively subscribed in the dependency graph until the returned `IDisposable`
   * is disposed (registering it into `store` when provided).
   *
   * Keeping a `ComputedValue` or `FromEventValue` observed enables O(1) traversal-epoch cache
   * checks and keeps upstream `Event` subscriptions connected across reads.
   */
  keepObserved(store?: DisposableStore): IDisposable;

  /**
   * Eagerly evaluates this value immediately and on every subsequent change, forwarding each value
   * to `handleValue` when provided, and registers the subscription in `store`.
   */
  recomputeInitiallyAndOnChange(
    store: DisposableStore,
    handleValue?: (value: T) => void
  ): IDisposable;

  /**
   * Derives a new `IIncrementalValue` by applying `project` whenever this value (or any additional
   * value read through `reader`) changes.
   */
  map<TOut>(
    project: (value: T, reader: IReader) => TOut,
    options?: ValueOptions<TOut>
  ): IIncrementalValue<TOut>;

  /**
   * Unwraps a nested `IIncrementalValue<IIncrementalValue<TInner>>` into a flat
   * `IIncrementalValue<TInner>` that tracks both the outer container and the currently active inner
   * value.
   */
  flatten<TInner>(
    this: IIncrementalValueWithDiff<IIncrementalValueWithDiff<TInner, any>, any>
  ): IIncrementalValue<TInner>;
}

/**
 * Read-only incremental value container (single-type-parameter alias of
 * {@link IIncrementalValueWithDiff} so hovers render `IIncrementalValue<T>` cleanly).
 */
export interface IIncrementalValue<T> extends IIncrementalValueWithDiff<T, unknown> {}

/**
 * Mutable incremental value container supporting direct writes and functional updates.
 */
export interface IWritableIncrementalValue<T, TDiff = unknown>
  extends IIncrementalValueWithDiff<T, TDiff>
{
  /**
   * Updates the stored value if `value` is not equal to the current value; returns the resulting
   * stored value (retaining the existing reference when equal).
   */
  set(value: T, diff?: TDiff): T;

  /**
   * Computes the next value from the current value and writes it via {@link set}.
   */
  update(updater: (current: T) => T): T;
}

/**
 * Configuration options shared by incremental value constructors.
 */
export interface ValueOptions<T, TDiff = unknown> {
  /**
   * Owning object instance used to derive `OwnerClass.fieldName` debug names lazily.
   */
  readonly owner?: DebugOwner;

  /**
   * Explicit diagnostic name or lazy name callback.
   */
  readonly name?: DebugNameSource;

  /**
   * Maximum number of sequential diffs retained in the circular history buffer.
   * Leave `undefined` (or `0`) when incremental diff queries are not needed; `computeDiff` and
   * `WithDiff` diffs are only recorded when `historyLength` is positive.
   */
  readonly historyLength?: number;

  /**
   * Computes a diff whenever the value changes without an explicit diff. Ignored unless
   * {@link historyLength} is also positive.
   */
  readonly computeDiff?: ComputeDiff<T, TDiff>;

  /**
   * Custom equality comparator overriding default equality (`===`, `Object.is`, and
   * `previous.equals(next)`).
   */
  readonly isEqual?: EqualityComparer<T>;
}

/**
 * Configuration options for {@link FromEventValue}.
 */
export interface FromEventValueOptions<T, TEvent, TDiff = unknown> extends ValueOptions<T, TDiff> {
  /**
   * Extracts a sequential diff directly from the event payload and old/new values when the
   * subscribed event fires while observed. Ignored unless {@link ValueOptions.historyLength} is
   * positive.
   */
  readonly getDiff?: (
    event: TEvent,
    previousValue: T,
    nextValue: T
  ) => TDiff | RESET_VALUE;
}

/**
 * Strategy object controlling when a scheduled {@link Reaction} executes.
 *
 * When omitted on a `Reaction`, scheduled reactions run synchronously during flush. Supplying a
 * custom `IScheduler` (such as {@link EventScheduler}) decouples scheduling from execution, e.g. to
 * coalesce work into `requestAnimationFrame` or a microtask.
 */
export interface IScheduler {
  schedule(execute: () => void): void;
}

/**
 * Configuration options for {@link Reaction} and {@link Reaction.autorun}.
 */
export interface ReactionOptions {
  readonly owner?: DebugOwner;
  readonly name?: DebugNameSource;
  readonly scheduler?: IScheduler;

  /**
   * Optional `DisposableStore` to register the created `Reaction` into immediately.
   */
  readonly store?: DisposableStore;
}

/**
 * Options for {@link Reaction.start}.
 */
export interface StartReactionOptions {
  /**
   * When `true`, schedules the reaction unconditionally even if no captured parent has changed
   * since the reaction was last stopped.
   */
  readonly force?: boolean;
}

/**
 * Scope handle returned by {@link Transaction.joinOrBegin}.
 *
 * Exposes `commit()` and `dispose()` without independent `abort()`, because a joined scope shares
 * its enclosing transaction's rollback baseline.
 */
export interface ITransactionScope extends IDisposable {
  commit(): void;
  dispose(): void;
}

/**
 * @internal
 */
export interface GraphParentNode<T = any, TDiff = any> {
  readonly _children: ArraySet<GraphChildNode>;
  readonly _isComputedNode: boolean;
  getName(): string;
  getLastChangedEpoch(): number;
  _evaluateWithoutCapture(ignoreErrors?: boolean): T;
  _getDiffSinceWithoutCapture(epoch: number): RESET_VALUE | TDiff[];
  _notifyFirstChildAdded(): void;
  _notifyLastChildRemoved(): void;
}

/**
 * @internal
 */
export interface GraphChildNode {
  _lastTraversedEpoch: number;
  readonly _parentSet: ArraySet<GraphParentNode>;
  readonly _parents: GraphParentNode[];
  readonly _parentEpochs: number[];
  readonly _isEffectNode: boolean;
  _debugAncestorEpochs: Map<GraphParentNode, number> | null;
  getName(): string;
  isActivelyListening(): boolean;
}

/**
 * @internal
 */
export interface GraphEffectNode extends GraphChildNode {
  readonly _isEffectNode: true;
  _maybeScheduleEffect(): void;
}

/**
 * @internal
 */
export interface RollbackTarget {
  readonly _children: ArraySet<GraphChildNode>;
  _restoreValueOnAbort(initialValue: any): void;
}
