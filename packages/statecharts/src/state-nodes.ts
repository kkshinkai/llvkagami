import {
  StatechartValidationError,
  type EventConstructor,
  type HistoryKind,
  type IEventlessTransitionOptions,
  type IInternalTransitionOptions,
  type IStatechartContext,
  type IStateContext,
  type IStateEnterContext,
  type IStateNodeOptions,
  type ITransitionOptions,
  type TransitionKind,
  type TransitionTarget,
} from './types.js';

interface IStateHooks<TData> {
  onEnter?(ctx: IStateEnterContext<TData>): void;
  onExit?(ctx: IStateContext<TData>): void;
}

type TransitionArguments<TTarget, TOptions> = [TTarget] extends [void]
  ? [options?: TOptions]
  : [options: TOptions];

/** @internal */
export type InternalTransitionTrigger = 'event' | 'eventless' | 'completion';

/**
 * The interpreter stores heterogeneous definitions. Each record is dispatched only with
 * its source activation and, for event transitions, an instance of its event class.
 * @internal
 */
export interface TransitionRecord {
  readonly trigger: InternalTransitionTrigger;
  readonly source: AbstractStateNode;
  readonly eventType: EventConstructor<object> | null;
  readonly target: TransitionTarget | null;
  readonly internal: boolean;
  readonly kind: TransitionKind;
  guard?(ctx: IStateContext<unknown>, event: object): boolean;
  action?(ctx: IStateContext<unknown>, event: object): void;
  createData?(ctx: IStateContext<unknown>, event: object): unknown;
}

/** @internal */
export interface DelayedTransitionRecord {
  readonly source: AbstractStateNode;
  getDelayMs(ctx: IStateContext<unknown>): number;
  readonly target: TransitionTarget;
  readonly kind: TransitionKind;
  guard?(ctx: IStateContext<unknown>): boolean;
  action?(ctx: IStateContext<unknown>): void;
  createData?(ctx: IStateContext<unknown>): unknown;
}

/** @internal */
export interface DeferredEventRecord {
  readonly eventType: EventConstructor<object>;
  guard?(ctx: IStateContext<unknown>, event: object): boolean;
}

/**
 * Pseudo-state belonging to a {@link CompoundState} that remembers either its last active direct
 * child (`'shallow'`) or its complete active atomic descendant configuration (`'deep'`) upon exit.
 * History never retains activation objects or resources. Each restored data state needs
 * its own `createDefaultData` factory. Use shallow history on a tool container to return
 * to the tool's initial child when an interrupted gesture should stay cancelled.
 */
export class HistoryState {
  private readonly _id: string;
  private readonly _kind: HistoryKind;
  private readonly _defaultTarget: AbstractStateNode;
  private readonly _defaultAction: ((ctx: IStatechartContext) => void) | undefined;
  private _owner: CompoundState<unknown> | null;

  public constructor(
    id: string,
    kind: HistoryKind,
    defaultTarget: AbstractStateNode,
    defaultAction?: (ctx: IStatechartContext) => void,
  ) {
    if (id.length === 0) {
      throw new StatechartValidationError('HistoryState id must be non-empty.');
    }
    this._id = id;
    this._kind = kind;
    this._defaultTarget = defaultTarget;
    this._defaultAction = defaultAction;
    this._owner = null;
  }

  public getId(): string {
    return this._id;
  }

  public getKind(): HistoryKind {
    return this._kind;
  }

  public getDefaultTarget(): AbstractStateNode {
    return this._defaultTarget;
  }

  public getOwner(): CompoundState<unknown> | null {
    return this._owner;
  }

  /** @internal */
  public _getDefaultAction(): ((ctx: IStatechartContext) => void) | undefined {
    return this._defaultAction;
  }

  /** @internal */
  public _attachOwner(owner: CompoundState<unknown>): void {
    if (this._owner !== null) {
      throw new StatechartValidationError(
        `HistoryState '${this._id}' is already attached to CompoundState '${this._owner.getId()}'.`,
      );
    }
    this._owner = owner;
  }
}

/**
 * Base class for all structural nodes in an object-oriented Harel / SCXML statechart hierarchy.
 *
 * Finish wiring the tree before constructing its first Statechart. Successful validation
 * seals the structure and transitions for all interpreters, including after disposal.
 * Subclasses can keep shared services and override {@link _onEnter} / {@link _onExit}.
 * Keep per-interpreter data in the activation. Simple states can instantiate
 * {@link AtomicState}, {@link CompoundState}, or {@link ParallelState} directly with
 * {@link IStateNodeOptions}.
 */
export abstract class AbstractStateNode<TData = unknown> {
  private readonly _id: string;
  private _parent: AbstractParentStateNode | null;
  private readonly _createDefaultData: IStateNodeOptions<TData>['createDefaultData'];
  private readonly _hooks: IStateHooks<TData>;
  private readonly _transitions: TransitionRecord[];
  private readonly _delayedTransitions: DelayedTransitionRecord[];
  private readonly _deferredEvents: DeferredEventRecord[];

  public constructor(id: string, options?: IStateNodeOptions<TData>) {
    if (id.length === 0) {
      throw new StatechartValidationError('State id must be non-empty.');
    }
    this._id = id;
    this._parent = null;
    this._createDefaultData = options?.createDefaultData;
    this._hooks = { onEnter: options?.onEnter, onExit: options?.onExit };
    this._transitions = [];
    this._delayedTransitions = [];
    this._deferredEvents = [];
  }

  /**
   * Returns the local identifier of this state node.
   */
  public getId(): string {
    return this._id;
  }

  /**
   * Returns the parent composite or parallel state node, or `null` if this node is a root.
   */
  public getParent(): AbstractParentStateNode | null {
    return this._parent;
  }

  /**
   * Registers a typed event-driven transition from this state to `target`.
   *
   * Transitions declared on the same state for matching event classes are evaluated in declaration
   * order. Active descendant states take precedence over ancestor states.
   * A typed target requires a factory. The source remains active during the factory call.
   * Exit hooks run before the action and target entry. Registered resources are released
   * once the exit commits. Use the exit hook for changes that must precede the action.
   *
   * @example
   * ```ts
   * const pressed = new AtomicState<PressInfo>('pressed');
   * const dragging = new AtomicState<DragSession>('dragging');
   * pressed.addTransition(PointerMoveEvent, dragging, {
   *   guard: (ctx, move) => ctx.getData().canStartDrag(move),
   *   createData: (ctx, move) => new DragSession(ctx.getData(), move),
   * });
   * ```
   */
  public addTransition<E extends object, TTarget = void>(
    eventType: EventConstructor<E>,
    target: TransitionTarget<TTarget>,
    ...[options]: TransitionArguments<
      TTarget,
      ITransitionOptions<NoInfer<E>, TData, NoInfer<TTarget>>
    >
  ): this {
    this._pushTransition({
      trigger: 'event',
      source: this,
      eventType,
      target,
      internal: false,
      kind: options?.kind ?? 'external',
      guard: options?.guard,
      action: options?.action,
      createData: options?.createData,
    });
    return this;
  }

  /**
   * Registers an in-place internal transition for `eventType` that neither exits nor re-enters
   * any state and does not dispose or re-allocate per-activation disposables.
   *
   * Ideal for high-frequency events such as `PointerMove` or `Wheel` updates.
   */
  public addInternalTransition<E extends object>(
    eventType: EventConstructor<E>,
    options: IInternalTransitionOptions<NoInfer<E>, TData>,
  ): this {
    this._pushTransition({
      trigger: 'event',
      source: this,
      eventType,
      target: null,
      internal: true,
      kind: 'local',
      guard: options.guard,
      action: options.action,
    });
    return this;
  }

  /**
   * Registers an automatic (`NULL` / eventless) transition evaluated during microstep stabilization
   * whenever this state is active.
   */
  public addEventlessTransition<TTarget = void>(
    target: TransitionTarget<TTarget>,
    ...[options]: TransitionArguments<
      TTarget,
      IEventlessTransitionOptions<TData, NoInfer<TTarget>>
    >
  ): this {
    this._pushTransition({
      trigger: 'eventless',
      source: this,
      eventType: null,
      target,
      internal: false,
      kind: options?.kind ?? 'external',
      guard: options?.guard,
      action: options?.action,
      createData: options?.createData,
    });
    return this;
  }

  /**
   * Registers a state-scoped delayed (`after`) transition armed automatically upon entering this
   * state. Each activation owns its timers. A committed exit cancels them.
   * If an enclosing transaction rolls back after the deadline, an expired timer on
   * the restored activation is scheduled with zero delay. Its guard runs again on
   * the next scheduler turn. A throwing handler is never retried automatically.
   */
  public addDelayedTransition<TTarget = void>(
    delayMs: number | ((ctx: IStateContext<TData>) => number),
    target: TransitionTarget<TTarget>,
    ...[options]: TransitionArguments<
      TTarget,
      IEventlessTransitionOptions<TData, NoInfer<TTarget>>
    >
  ): this {
    if (typeof delayMs === 'number' && (!Number.isFinite(delayMs) || delayMs < 0)) {
      throw new StatechartValidationError(
        `Delayed transition on state '${this._id}' must have a non-negative finite delayMs, got ${delayMs}.`,
      );
    }
    this._assertDefinitionMutable();
    this._assertAllowsOutgoingTransitions();
    this._delayedTransitions.push({
      source: this,
      getDelayMs: typeof delayMs === 'number' ? () => delayMs : delayMs,
      target,
      kind: options?.kind ?? 'external',
      guard: options?.guard,
      action: options?.action,
      createData: options?.createData,
    });
    return this;
  }

  /**
   * Marks matching external events as deferred while this state is active and no deeper active
   * descendant handles them. Deferred events are preserved in FIFO order and automatically
   * re-dispatched as soon as a configuration change leaves the deferring state(s).
   */
  public deferEvent<E extends object>(
    eventType: EventConstructor<E>,
    guard?: (ctx: IStateContext<TData>, event: NoInfer<E>) => boolean,
  ): this {
    this._assertDefinitionMutable();
    this._assertAllowsOutgoingTransitions();
    this._deferredEvents.push({ eventType, guard });
    return this;
  }

  /** @internal */
  public _getDefaultDataFactory(): IStateNodeOptions<TData>['createDefaultData'] {
    return this._createDefaultData;
  }

  /**
   * Subclass hook invoked each time this state enters the active configuration.
   */
  protected _onEnter(ctx: IStateEnterContext<TData>): void {
    this._hooks.onEnter?.(ctx);
  }

  /**
   * Subclass hook invoked each time this state exits the active configuration, prior to disposing
   * resources registered on the activation's {@link IStateEnterContext}.
   */
  protected _onExit(ctx: IStateContext<TData>): void {
    this._hooks.onExit?.(ctx);
  }

  /**
   * Internal guard overridden by {@link FinalState} to forbid outgoing transitions.
   * @internal
   */
  protected _assertAllowsOutgoingTransitions(): void {}

  /** @internal */
  protected _pushTransition(record: TransitionRecord): void {
    this._assertDefinitionMutable();
    this._assertAllowsOutgoingTransitions();
    this._transitions.push(record);
  }

  /** @internal */
  public _sealDefinition(): void {
    Object.freeze(this._transitions);
    Object.freeze(this._delayedTransitions);
    Object.freeze(this._deferredEvents);
  }

  /** @internal */
  protected _assertDefinitionMutable(): void {
    if (Object.isFrozen(this._transitions)) {
      throw new StatechartValidationError(
        `State '${this._id}' is sealed. Finish configuring the tree before constructing a Statechart.`,
      );
    }
  }

  /** @internal */
  public _attachParent(parent: AbstractParentStateNode): void {
    this._assertDefinitionMutable();
    if (this._parent !== null) {
      throw new StatechartValidationError(
        `State '${this._id}' is already attached to parent '${this._parent.getId()}'.`,
      );
    }
    this._parent = parent;
  }

  /** @internal */
  public _invokeEnter(ctx: IStateEnterContext<TData>): void {
    this._onEnter(ctx);
  }

  /** @internal */
  public _invokeExit(ctx: IStateContext<TData>): void {
    this._onExit(ctx);
  }

  /** @internal */
  public _getTransitions(): readonly TransitionRecord[] {
    return this._transitions;
  }

  /** @internal */
  public _getDelayedTransitions(): readonly DelayedTransitionRecord[] {
    return this._delayedTransitions;
  }

  /** @internal */
  public _getDeferredEvents(): readonly DeferredEventRecord[] {
    return this._deferredEvents;
  }
}

/**
 * Leaf state node with no child substates. Supply a data type to require a factory
 * on every incoming transition. Use the default `void` for states without data.
 * The interpreter owns the activation. Store long-lived services on the node itself.
 */
export class AtomicState<TData = void> extends AbstractStateNode<TData> {
  public constructor(id: string, options?: IStateNodeOptions<TData>) {
    super(id, options);
  }
}

/**
 * Leaf final state node within a {@link CompoundState}. Entering a {@link FinalState} marks its
 * parent {@link CompoundState} as completed and enables completion transitions on that parent (and
 * on any enclosing {@link ParallelState} once all sibling regions are completed).
 */
export class FinalState<TData = void> extends AbstractStateNode<TData> {
  public constructor(id: string, options?: IStateNodeOptions<TData>) {
    super(id, options);
  }

  /** @internal */
  protected override _assertAllowsOutgoingTransitions(): void {
    throw new StatechartValidationError(
      `FinalState '${this.getId()}' cannot declare outgoing transitions or deferred events.`,
    );
  }
}

/**
 * Base class for structural container state nodes ({@link CompoundState} and
 * {@link ParallelState}).
 */
export abstract class AbstractParentStateNode<TData = unknown> extends AbstractStateNode<TData> {
  private readonly _children: AbstractStateNode[];

  public constructor(id: string, options?: IStateNodeOptions<TData>) {
    super(id, options);
    this._children = [];
  }

  /**
   * Returns the direct child state nodes in document (registration) order.
   */
  public getChildren(): readonly AbstractStateNode[] {
    return this._children;
  }

  /**
   * Registers a completion (`done.state`) transition fired automatically when this composite state
   * reaches completion (entering a direct {@link FinalState} child of a {@link CompoundState}, or
   * completing every child region of a {@link ParallelState}).
   */
  public addCompletionTransition<TTarget = void>(
    target: TransitionTarget<TTarget>,
    ...[options]: TransitionArguments<
      TTarget,
      IEventlessTransitionOptions<TData, NoInfer<TTarget>>
    >
  ): this {
    this._pushTransition({
      trigger: 'completion',
      source: this,
      eventType: null,
      target,
      internal: false,
      kind: options?.kind ?? 'external',
      guard: options?.guard,
      action: options?.action,
      createData: options?.createData,
    });
    return this;
  }

  /** @internal */
  public override _sealDefinition(): void {
    super._sealDefinition();
    Object.freeze(this._children);
  }

  protected _appendChild(child: AbstractStateNode): void {
    this._assertDefinitionMutable();
    if (child === (this as AbstractStateNode)) {
      throw new StatechartValidationError(`State '${this.getId()}' cannot be added as its own child.`);
    }
    child._attachParent(this);
    this._children.push(child);
  }
}

/**
 * Exclusive-OR (XOR) composite state node: whenever a {@link CompoundState} is active, exactly one
 * of its direct child states is active.
 */
export class CompoundState<TData = void> extends AbstractParentStateNode<TData> {
  private _initialChild: AbstractStateNode | null;
  private _initialAction: ((ctx: IStatechartContext) => void) | undefined;
  private readonly _historyStates: HistoryState[];

  public constructor(id: string, options?: IStateNodeOptions<TData>) {
    super(id, options);
    this._initialChild = null;
    this._initialAction = undefined;
    this._historyStates = [];
  }

  /**
   * Attaches `child` as a direct substate of this compound state.
   */
  public addChild(child: AbstractStateNode): this {
    this._appendChild(child);
    return this;
  }

  /**
   * Attaches multiple direct substates in document order.
   */
  public addChildren(...children: AbstractStateNode[]): this {
    for (let i = 0; i < children.length; i++) {
      this._appendChild(children[i]!);
    }
    return this;
  }

  /**
   * Designates `child` (which must already be or subsequently be added as a direct child of this
   * compound state) as the default initial substate entered whenever this compound state is
   * entered without a more specific descendant target.
   */
  public setInitial(
    child: AbstractStateNode,
    initialAction?: (ctx: IStatechartContext) => void,
  ): this {
    this._assertDefinitionMutable();
    this._initialChild = child;
    this._initialAction = initialAction;
    return this;
  }

  /**
   * Returns the configured initial direct child state, or `null` if none has been configured yet.
   */
  public getInitialChild(): AbstractStateNode | null {
    return this._initialChild;
  }

  /**
   * Attaches a {@link HistoryState} pseudo-state to this compound state and returns it.
   */
  public addHistoryState(history: HistoryState): HistoryState {
    this._assertDefinitionMutable();
    history._attachOwner(this);
    this._historyStates.push(history);
    return history;
  }

  /**
   * Convenience factory that creates, attaches, and returns a {@link HistoryState} owned by this
   * compound state.
   */
  public createHistoryState(
    id: string,
    kind: HistoryKind,
    defaultTarget: AbstractStateNode,
    defaultAction?: (ctx: IStatechartContext) => void,
  ): HistoryState {
    const history = new HistoryState(id, kind, defaultTarget, defaultAction);
    return this.addHistoryState(history);
  }

  /**
   * Returns all {@link HistoryState} pseudo-states owned by this compound state.
   */
  public getHistoryStates(): readonly HistoryState[] {
    return this._historyStates;
  }

  /** @internal */
  public override _sealDefinition(): void {
    super._sealDefinition();
    Object.freeze(this._historyStates);
  }

  /** @internal */
  public _getInitialAction(): ((ctx: IStatechartContext) => void) | undefined {
    return this._initialAction;
  }
}

/**
 * Orthogonal-AND composite state node: whenever a {@link ParallelState} is active, every one of
 * its child regions ({@link CompoundState} or nested {@link ParallelState}) is active
 * simultaneously.
 */
export class ParallelState<TData = void> extends AbstractParentStateNode<TData> {
  public constructor(id: string, options?: IStateNodeOptions<TData>) {
    super(id, options);
  }

  /**
   * Attaches an orthogonal region to this parallel state.
   */
  public addRegion(region: CompoundState<unknown> | ParallelState<unknown>): this {
    this._appendChild(region);
    return this;
  }

  /**
   * Attaches multiple orthogonal regions in document order.
   */
  public addRegions(...regions: Array<CompoundState<unknown> | ParallelState<unknown>>): this {
    for (let i = 0; i < regions.length; i++) {
      this._appendChild(regions[i]!);
    }
    return this;
  }
}
