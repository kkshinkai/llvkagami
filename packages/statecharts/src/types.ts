import type { IncrementalContext } from '@llvkagami/incremental-value';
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
export type TransitionTarget = AbstractStateNode | HistoryState;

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
   * Returns `true` if `state` is currently active in the statechart configuration.
   */
  isIn(state: AbstractStateNode): boolean;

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
 * Extended execution context passed to state entry hooks, providing automatic per-activation
 * {@link IDisposable} registration tied to the state's active lifetime.
 */
export interface IStateEnterContext extends IStatechartContext {
  /**
   * Registers `disposable` with the current state activation. It will be disposed automatically
   * immediately after the state's exit hook runs when the state exits (or when the statechart is
   * stopped or disposed).
   */
  register<T extends IDisposable>(disposable: T): T;
}

/**
 * Optional lifecycle callbacks for state nodes that do not require a dedicated subclass.
 */
export interface StateNodeOptions {
  /**
   * Invoked each time the state is entered. Disposables registered on `ctx` are automatically
   * cleaned up when this activation exits.
   */
  readonly onEnter?: (ctx: IStateEnterContext) => void;

  /**
   * Invoked each time the state is exited, immediately before its activation disposables are
   * disposed.
   */
  readonly onExit?: (ctx: IStatechartContext) => void;
}

/**
 * Options for event-triggered transitions registered via {@link AbstractStateNode.addTransition}.
 */
export interface ITransitionOptions<E extends object> {
  /**
   * Predicate evaluated before selecting the transition. When it returns `false`, selection
   * continues to subsequent transitions on the same state and then bubbles to ancestor states.
   */
  readonly guard?: (ctx: IStatechartContext, event: E) => boolean;

  /**
   * Effect executed after all exited states have run their exit hooks and before any entered
   * states run their entry hooks.
   */
  readonly action?: (ctx: IStatechartContext, event: E) => void;

  /**
   * Defaults to `'external'`.
   */
  readonly kind?: TransitionKind;
}

/**
 * Options for zero-exit/zero-entry internal transitions registered via
 * {@link AbstractStateNode.addInternalTransition}.
 */
export interface IInternalTransitionOptions<E extends object> {
  /**
   * Optional predicate evaluated before selecting the internal transition.
   */
  readonly guard?: (ctx: IStatechartContext, event: E) => boolean;

  /**
   * Effect executed in place without exiting or re-entering any state or churning per-state
   * disposables.
   */
  readonly action?: (ctx: IStatechartContext, event: E) => void;
}

/**
 * Options for eventless, completion, and delayed transitions.
 */
export interface IEventlessTransitionOptions {
  /**
   * Optional predicate evaluated when checking whether this transition is enabled.
   */
  readonly guard?: (ctx: IStatechartContext) => boolean;

  /**
   * Optional effect executed during the transition between exits and entries.
   */
  readonly action?: (ctx: IStatechartContext) => void;

  /**
   * Defaults to `'external'`.
   */
  readonly kind?: TransitionKind;
}

/**
 * Options for constructing a {@link Statechart} interpreter.
 */
export interface IStatechartOptions {
  /**
   * Root composite or orthogonal state node of the hierarchy.
   */
  readonly root: CompoundState | ParallelState;

  /**
   * Optional {@link IncrementalContext} used to wrap every macrostep in a transaction and host
   * reactive {@link Statechart.readIsIn} signals. When omitted, a dedicated context is created.
   */
  readonly context?: IncrementalContext;

  /**
   * Optional timer scheduler for delayed transitions. Defaults to {@link DefaultTimerScheduler}.
   */
  readonly timerScheduler?: ITimerScheduler;
}

/**
 * Diagnostic payload emitted after a microstep executes one or more transitions.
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
