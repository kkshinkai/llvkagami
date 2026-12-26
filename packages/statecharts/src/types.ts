import type { IncrementalContext, IReader } from '@llvkagami/incremental-value';
import type { IDisposable } from '@llvkagami/lifecycle';
import type { AbstractStateNode, CompoundState, HistoryState, ParallelState } from './state-nodes.js';

/**
 * Constructor signature matching concrete or abstract event classes via `instanceof`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EventConstructor<E extends object = object> = abstract new (...args: any[]) => E;

/**
 * Structural target of a state transition: either a concrete state node or a {@link HistoryState}
 * pseudo-state belonging to a {@link CompoundState}.
 */
export type TransitionTarget<TData = unknown> = AbstractStateNode<TData> | HistoryState;

/**
 * UML / SCXML transition semantics when transitioning between ancestor and descendant states.
 *
 * - `'external'`: exits the source state (or least common compound ancestor child) and re-enters
 *   along the path to the target.
 * - `'local'`: when the effective target is a strict descendant of the source state, keeps the
 *   source state active without exiting or re-entering it, exiting only active proper descendants.
 */
export type TransitionKind = 'external' | 'local';

/**
 * History restoration depth for a {@link HistoryState}.
 *
 * - `'shallow'`: restores only the most recently active direct child of the owning
 *   {@link CompoundState}, entering that child's default initial substates.
 * - `'deep'`: restores the complete active atomic descendant configuration within the owning
 *   {@link CompoundState}, including across nested {@link ParallelState} regions.
 */
export type HistoryKind = 'shallow' | 'deep';

/**
 * Timer scheduling abstraction used by delayed (`after`) transitions so runtime statecharts use
 * platform timers while tests can advance virtual time deterministically.
 */
export interface ITimerScheduler {
  /**
   * Schedules `callback` to execute after `delayMs` milliseconds and returns an {@link IDisposable}
   * that cancels the pending timer if disposed before firing.
   */
  schedule(delayMs: number, callback: () => void): IDisposable;
}

/**
 * Execution context passed to guards, transition actions, and state exit hooks during a
 * run-to-completion macrostep.
 */
export interface IStatechartContext {
  /**
   * Returns the {@link IncrementalContext} bound to this statechart. Every macrostep executes
   * inside a transaction on this context.
   */
  getIncrementalContext(): IncrementalContext;

  /**
   * Reads whether `state` is active. Pass `undefined` for an untracked guard or action.
   */
  readIsIn(state: AbstractStateNode, reader: IReader | undefined): boolean;

  /**
   * Enqueues an internal event to be broadcast across all active orthogonal regions in the next
   * microstep of the current synchronous run-to-completion macrostep.
   */
  raise(event: object): void;

  /**
   * Enqueues an external event onto the statechart's FIFO external queue to be processed in a
   * subsequent macrostep after the current macrostep completes.
   */
  send(event: object): void;
}

/**
 * Context for a single activation of a state. Use it synchronously in the callback receiving
 * it. A state node can belong to several interpreters and can be entered many times.
 *
 * @example
 * ```ts
 * dragging.addInternalTransition(PointerMoveEvent, {
 *   action: (ctx, move) => ctx.getData().move(move),
 * });
 * ```
 */
export interface IStateContext<TData = void> extends IStatechartContext {
  /**
   * Returns this activation's data. Guards, factories and actions see the source data.
   * Entry and exit hooks see their own state's data. Use this only on a state with a
   * data factory and only during the callback. The interpreter never clones the result.
   * Store values that need transactional rollback in WritableValue cells belonging to
   * this chart's IncrementalContext. Ordinary object mutations remain application-owned.
   * A plain state (the default `void`) has no callable `getData`. For typed states the
   * factory may return `null` if declared, but `undefined` is reserved for missing data.
   */
  readonly getData: [TData] extends [void] ? never : () => TData;

  /**
   * Returns the event being handled, including a raised or replayed event. Returns `null`
   * for start, stop, delayed, completion and eventless steps. A later step never inherits
   * the event that originally entered the state.
   */
  getEvent(): object | null;
}

/**
 * Entry context with resource ownership scoped to the current activation.
 */
export interface IStateEnterContext<TData = void> extends IStateContext<TData> {
  /**
   * Registers a resource for this activation. An aborted entry releases it. A provisional
   * exit retains it until commit so rollback can restore the same session. Successful
   * cleanup runs before queued reactions. Stop follows the same rules. Disposing the
   * chart permanently releases all of its resources. A subscription can still receive
   * synchronous events during a tentative exit. Commit-time cleanup precedes reactive
   * history notifications, so group document writes in an explicit store transaction.
   *
   * @example
   * ```ts
   * const editing = new AtomicState('editing', {
   *   onEnter: ctx => ctx.register(editor.onDidSave(() => chart.send(new Saved()))),
   * });
   * ```
   *
   * Register a disposable data object only if this activation owns it. Never register
   * a shared editor model or a resource borrowed from another activation.
   */
  register<T extends IDisposable>(disposable: T): T;
}

// Undefined marks an activation with no data. Null is an explicit value.
type ActivationData<T> = T & ({} | null);

/**
 * Optional state hooks. A node is a reusable definition. Keep gesture-specific data in
 * {@link IStateContext.getData} and long-lived dependencies on the node.
 */
export interface IStateNodeOptions<TData = void> {
  /**
   * Rebuilds data for implicit entry, such as an initial child, a parallel region, an
   * ancestor of a target, or a state restored from history. History records the active
   * configuration only. Provide this factory when those paths can reach a data state.
   * Direct transitions use their own `createData`. The factory runs before exits
   * and actions. Acquire resources in the entry hook.
   *
   * Generic type parameters are erased at runtime. If every entry is implicit and
   * there is no factory, the interpreter detects missing data on the first getData()
   * call. If another entry declares a factory, validation happens before entry.
   *
   * @example
   * ```ts
   * const editing = new AtomicState<EditSession>('editing', {
   *   createDefaultData: () => new EditSession(document),
   * });
   * ```
   */
  readonly createDefaultData?: (ctx: IStatechartContext) => ActivationData<TData>;
  /** Invoked once per activation, after the transition action. */
  readonly onEnter?: (ctx: IStateEnterContext<TData>) => void;
  /** Invoked before this activation's registered resources are disposed. */
  readonly onExit?: (ctx: IStateContext<TData>) => void;
}

/**
 * A transition into a data state must supply its data. A transition into a plain state
 * or history pseudo-state cannot supply data.
 */
type DataFactory<TTarget, TArgs extends unknown[]> = [TTarget] extends [void]
  ? { readonly createData?: never }
  : {
      /**
       * Return the target data, reusing references when appropriate. Runs once after
       * conflict resolution and before any exit hooks. Keep this side-effect free and
       * acquire resources in `onEnter`. A preempted transition never calls its factory.
       */
      readonly createData: (...args: TArgs) => ActivationData<TTarget>;
    };

/**
 * Options for event-triggered transitions registered via {@link AbstractStateNode.addTransition}.
 * The event and both data types are inferred from the event class and the two state nodes.
 */
export type ITransitionOptions<E extends object, TData = void, TTarget = void> = {
  /** A false guard allows later transitions and ancestor states to handle this event. */
  readonly guard?: (ctx: IStateContext<TData>, event: E) => boolean;
  /** Runs after exits and before entries, with the source activation's data. */
  readonly action?: (ctx: IStateContext<TData>, event: E) => void;
  /** Defaults to `'external'`. */
  readonly kind?: TransitionKind;
} & DataFactory<TTarget, [ctx: IStateContext<TData>, event: E]>;

/**
 * Internal transitions keep the same activation, data and registered resources.
 */
export interface IInternalTransitionOptions<E extends object, TData = void> {
  readonly guard?: (ctx: IStateContext<TData>, event: E) => boolean;
  readonly action?: (ctx: IStateContext<TData>, event: E) => void;
}

/**
 * Options for eventless, completion, and delayed transitions. Factories run only when
 * the transition is selected, including for a timer that actually fires.
 */
export type IEventlessTransitionOptions<TData = void, TTarget = void> = {
  readonly guard?: (ctx: IStateContext<TData>) => boolean;
  readonly action?: (ctx: IStateContext<TData>) => void;
  readonly kind?: TransitionKind;
} & DataFactory<TTarget, [ctx: IStateContext<TData>]>;

/**
 * Options for constructing a {@link Statechart} interpreter.
 */
export interface IStatechartOptions {
  /**
   * Root composite or orthogonal state node of the hierarchy. Finish registering
   * children, transitions and history before constructing the first interpreter.
   * Each interpreter has independent activations, timers and subscriptions.
   */
  readonly root: CompoundState<unknown> | ParallelState<unknown>;

  /**
   * Use the model's {@link IncrementalContext} to observe model and chart changes in the
   * same computation and roll them back together. If omitted, the chart creates a context
   * accessible through {@link Statechart.getIncrementalContext}.
   */
  readonly context?: IncrementalContext;

  /**
   * Optional timer scheduler for delayed transitions. Defaults to {@link DefaultTimerScheduler}.
   */
  readonly timerScheduler?: ITimerScheduler;
}

/**
 * Committed initial entry or targeted transition. The payload and state lists are
 * frozen snapshots. The original event and node identities are preserved.
 */
export interface IStatechartStepEvent {
  /**
   * Triggering event object, or `null` for automatic, initial, completion, or delayed steps.
   */
  readonly event: object | null;

  /**
   * States exited during this microstep, in actual bottom-up exit execution order.
   */
  readonly exited: readonly AbstractStateNode[];

  /**
   * States entered during this microstep, in actual top-down entry execution order.
   */
  readonly entered: readonly AbstractStateNode[];
}

/**
 * Error thrown when a statechart definition violates structural Harel / SCXML invariants.
 */
export class StatechartValidationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'StatechartValidationError';
  }
}
