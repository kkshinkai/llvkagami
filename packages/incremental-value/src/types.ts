import type { Event } from '@llvkagami/event';
import type { DisposableStore, IDisposable } from '@llvkagami/lifecycle';
import type { ArraySet } from './array-set.js';
import type { RESET_VALUE } from './constants.js';
import type { IncrementalContext, Revision } from './incremental-context.js';

/**
 * Value-object contract for explicit structural or value equality via
 * {@link EqualityComparer.forEquatable}.
 */
export interface IEquatable<T> {
  equals(other: T): boolean;
}

/**
 * Comparator deciding whether `a` (the previous value) and `b` (the candidate new value)
 * represent the same logical value.
 */
export type EqualityComparer<T> = (a: T, b: T) => boolean;

/**
 * Standard shallow {@link EqualityComparer} building blocks modeled after VS Code's
 * `observableInternal` / `equals` design (intentionally omitting implicit `.equals()` probing and
 * recursive deep structural comparison).
 */
export namespace EqualityComparer {
  /**
   * Default shallow comparator using strict `===` identity with `NaN` self-equality
   * (`SameValueZero`). Never invokes `.equals()` implicitly.
   */
  export function strict<T>(a: T, b: T): boolean {
    return a === b || (a !== a && b !== b);
  }

  /**
   * Returns a comparator that short-circuits on `===` and delegates to `a.equals(b)` for types
   * statically implementing {@link IEquatable}.
   */
  export function forEquatable<T extends IEquatable<T>>(): EqualityComparer<T> {
    return (a, b) => a === b || a.equals(b);
  }

  /**
   * Lifts `comparer` over `null` and `undefined`, checking nullish identity first before
   * delegating non-nullish pairs to `comparer`.
   */
  export function forNullable<T>(
    comparer: EqualityComparer<T>
  ): EqualityComparer<T | null | undefined> {
    return (a, b) => {
      if (a === null || a === undefined || b === null || b === undefined) {
        return a === b;
      }
      return comparer(a, b);
    };
  }

  /**
   * Returns a shallow, ordered element-by-element array comparator using `itemComparer`
   * (defaulting to {@link EqualityComparer.strict}).
   */
  export function forArray<T>(
    itemComparer: EqualityComparer<T> = strict
  ): EqualityComparer<readonly T[]> {
    return (a, b) => {
      if (a === b) {
        return true;
      }
      if (a.length !== b.length) {
        return false;
      }
      for (let i = 0; i < a.length; i++) {
        if (!itemComparer(a[i], b[i])) {
          return false;
        }
      }
      return true;
    };
  }
}

/**
 * Computes a sequential diff entry describing the transition from `previousValue` to `nextValue`.
 *
 * Return {@link RESET_VALUE} when no compact diff can represent the transition; doing so clears the
 * value's history buffer so downstream incremental consumers rebuild cleanly from scratch.
 */
export type ComputeDiff<T, TDiff> = (previousValue: T, nextValue: T) => TDiff | RESET_VALUE;

/**
 * Pairs a newly computed value with an incremental diff produced alongside it inside a
 * `ComputedValue` callback.
 *
 * When a `ComputedValue` has `historyLength` configured, returning `WithDiff.of(nextValue, diff)`
 * records `diff` directly in the history buffer without invoking `ValueOptions.computeDiff`.
 * Calling `read(reader)` or `read(undefined)` on the `ComputedValue` always unwraps and returns
 * `value`.
 *
 * @example
 * ```ts
 * const doubled = new ComputedValue<number, number>(
 *   context,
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
 * Scoped dependency tracker passed into `ComputedValue`, `Autorun`, and `Reaction` callbacks.
 *
 * Ownership and lifetime contract:
 * - A reader is valid **only** for the synchronous duration of the callback invocation that
 *   received it. Calling any method on an expired reader throws an `Error`.
 * - A reader is bound to the {@link IncrementalContext} of its owning computation or reaction.
 *   Reading a stateful value belonging to a different `IncrementalContext` throws immediately
 *   before evaluating or attaching edges. Context-free {@link ConstantValue} instances may be read
 *   from any reader.
 * - Pass `reader` down helper or model query methods (`model.readZoom(reader)`) to subscribe the
 *   enclosing computation or reaction to every value read along that call path.
 * - Pass `undefined` (`value.read(undefined)`) when reading a value intentionally without
 *   recording a dependency.
 */
export interface IReader {
  /**
   * Evaluates `value`, registers it as a dependency of the active computation or reaction, and
   * returns its current value.
   */
  read<T>(value: IIncrementalValueWithDiff<T, any>): T;

  /**
   * Brings `value` up to date, registers it as a dependency of the active computation or reaction,
   * and returns all diffs recorded since the enclosing computation or reaction last evaluated (or
   * {@link RESET_VALUE} on initial execution or when contiguous history is unavailable).
   */
  readDiff<T, TDiff>(value: IIncrementalValueWithDiff<T, TDiff>): RESET_VALUE | TDiff[];

  /**
   * Brings `value` up to date, registers it as a dependency of the active computation or reaction,
   * and returns `true` if `value` changed since the enclosing computation or reaction last
   * evaluated (including on initial execution).
   */
  hasChanged(value: IIncrementalValueWithDiff<any, any>): boolean;

  /**
   * Arms one-shot diagnostic logging for the **next** execution of the current `ComputedValue`,
   * `Autorun`, or `Reaction`. On that next run, logs the tree of ancestor values that changed.
   */
  traceChanges(): void;
}

/**
 * Extended reader passed into `Autorun` and `Reaction` callbacks with per-run `DisposableStore`
 * management and synchronous self-disposal support (modeled after VS Code `IReaderWithStore` and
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
   * Permanently disposes the enclosing `Autorun` or `Reaction`. Safe to call synchronously during
   * the initial execution of `new Autorun(...)`.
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
   * Returns the owning {@link IncrementalContext} for stateful values, or `undefined` for
   * context-free {@link ConstantValue} instances.
   */
  getContext(): IncrementalContext | undefined;

  /**
   * Diagnostic name of this value for debugging and change-trace logs.
   */
  getName(): string;

  /**
   * Evaluates and returns the current value, registering `this` on `reader` when `reader` is
   * defined, or performing an explicit untracked read when `reader` is `undefined`.
   */
  // NOTE(2026-12-16): `read(reader: IReader | undefined)` intentionally replaces a zero-argument
  // `get()` method. Keeping `reader` as a required positional parameter forces untracked callers to
  // write `read(undefined)` explicitly—declaring at the call site that dependency capture is
  // intentionally skipped—while letting upstream and downstream APIs forward `reader` uniformly
  // without duplicating tracked and untracked method pairs.
  read(reader: IReader | undefined): T;

  /**
   * Brings `this` up to date, registers `this` on `reader`, and returns the ordered diffs recorded
   * since `reader`'s enclosing computation or reaction last evaluated (or {@link RESET_VALUE} if
   * contiguous history is unavailable).
   */
  readDiff(reader: IReader): RESET_VALUE | TDiff[];

  /**
   * Returns the ordered diffs recorded between `revision` and the current state **without**
   * capturing a dependency, or {@link RESET_VALUE} if contiguous history since `revision` is
   * unavailable.
   *
   * Throws if `this` belongs to a different {@link IncrementalContext} than `revision`.
   */
  getDiffSince(revision: Revision): RESET_VALUE | TDiff[];

  /**
   * Creates an `Event<T>` sharing a single `Emitter<T>` across subscribers and optionally registers
   * that `Emitter` and its backing subscription into `store` (equivalent to VS Code
   * `Event.fromObservable`).
   *
   * Aborted transactions that restore the value back to its pre-transaction state do not emit a
   * spurious event.
   */
  toEvent(store?: DisposableStore): Event<T>;

  /**
   * Creates a lightweight `Event<void>` that attaches an independent subscription per listener
   * without allocating a shared `Emitter` (equivalent to VS Code `Event.fromObservableLight`).
   */
  toEventLight(): Event<void>;

  /**
   * Keeps this value actively observed in the dependency graph until the returned `IDisposable` is
   * disposed (registering it into `store` when provided).
   *
   * Keeping a `ComputedValue` or `FromEventValue` observed enables O(1) traversal cache checks and
   * keeps upstream `Event` subscriptions connected across reads without forcing eager recomputation
   * on every write.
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
   * Derives a new single-source `IIncrementalValue` by applying `project` whenever this value
   * changes, inheriting this value's {@link IncrementalContext} (or returning a new
   * `ConstantValue` when called on a `ConstantValue`).
   */
  map<TOut>(project: (value: T) => TOut, options?: ValueOptions<TOut>): IIncrementalValue<TOut>;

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
   * Owning {@link IncrementalContext} of this writable value.
   */
  getContext(): IncrementalContext;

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
   * Optional diagnostic name used in debugging and `reader.traceChanges()` output.
   */
  readonly name?: string;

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
   * Custom equality comparator overriding default {@link EqualityComparer.strict} comparison.
   * Use {@link EqualityComparer.forEquatable}, {@link EqualityComparer.forNullable}, or
   * {@link EqualityComparer.forArray} for explicit value or shallow array deduplication.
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
 * Strategy object controlling when a scheduled {@link Autorun} or {@link Reaction} executes.
 *
 * When omitted, scheduled effects run synchronously during flush. Supplying a custom `IScheduler`
 * (such as {@link EventScheduler}) decouples scheduling from execution, e.g. to coalesce work into
 * `requestAnimationFrame` or a microtask.
 */
export interface IScheduler {
  schedule(execute: () => void): void;
}

/**
 * Configuration options for {@link Autorun} and {@link Reaction}.
 */
export interface ReactionOptions {
  /**
   * Optional diagnostic name used in debugging and `reader.traceChanges()` output.
   */
  readonly name?: string;

  /**
   * Optional custom scheduler overriding synchronous flush execution.
   */
  readonly scheduler?: IScheduler;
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
 * Scope handle returned by {@link IncrementalContext.joinOrBeginTransaction}.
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
  readonly _context: IncrementalContext;
  readonly _children: ArraySet<GraphChildNode>;
  readonly _isComputedNode: boolean;
  getName(): string;
  _getLastChangedEpoch(): number;
  _evaluateWithoutCapture(ignoreErrors?: boolean): T;
  _getDiffSinceWithoutCapture(epoch: number): RESET_VALUE | TDiff[];
  _notifyFirstChildAdded(): void;
  _notifyLastChildRemoved(): void;
}

/**
 * @internal
 */
export interface GraphChildNode {
  readonly _context: IncrementalContext;
  _lastTraversedEpoch: number;
  readonly _isAttaching?: boolean;
  readonly _parents: GraphParentNode[];
  _parentEpochs: number | number[];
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
