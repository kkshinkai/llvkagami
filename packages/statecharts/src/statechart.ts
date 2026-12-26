import { Emitter, type Event } from '@llvkagami/event';
import {
  ComputedValue,
  IncrementalContext,
  WritableValue,
  type IReader,
  type Transaction,
} from '@llvkagami/incremental-value';
import { AbstractDisposable, DisposableStore, type IDisposable } from '@llvkagami/lifecycle';
import {
  AbstractParentStateNode,
  AbstractStateNode,
  AtomicState,
  CompoundState,
  FinalState,
  HistoryState,
  ParallelState,
  type DelayedTransitionRecord,
  type TransitionRecord,
} from './state-nodes.js';
import { DefaultTimerScheduler } from './timer-scheduler.js';
import {
  StatechartValidationError,
  type IStatechartContext,
  type IStatechartOptions,
  type IStatechartStepEvent,
  type IStateContext,
  type IStateEnterContext,
  type ITimerScheduler,
  type TransitionKind,
  type TransitionTarget,
} from './types.js';

const MAX_MICROSTEPS_PER_MACROSTEP = 1000;

interface StateDescriptor {
  readonly node: AbstractStateNode;
  readonly docOrder: number;
  readonly depth: number;
  /**
   * Ordered from root `[0]` down to `node` `[depth]`.
   */
  readonly path: readonly AbstractStateNode[];
  readonly isAtomic: boolean;
  readonly activationId: WritableValue<number | null>;
  readonly active: ComputedValue<boolean>;
  activeChild?: ComputedValue<AbstractStateNode | null>;
}

type ExternalQueueItem =
  | { readonly kind: 'event'; readonly event: object }
  | {
      readonly kind: 'delayed';
      readonly state: AbstractStateNode;
      readonly activationId: number;
      readonly record: DelayedTransitionRecord;
    };

interface ExecutableTransition {
  readonly source: AbstractStateNode;
  readonly target: TransitionTarget | null;
  readonly internal: boolean;
  readonly kind: TransitionKind;
  readonly action?: TransitionRecord['action'];
  readonly createData?: TransitionRecord['createData'];
}

interface StateActivation {
  data: unknown;
  elapsed?: DelayedTransitionRecord[];
  readonly store: DisposableStore;
  readonly context: IStateContext<unknown>;
}

interface HistorySnapshot {
  readonly child: AbstractStateNode;
  readonly leaves: readonly AbstractStateNode[];
}

interface EntryPlan {
  readonly statesToEnter: AbstractStateNode[];
  readonly initialActions: Map<CompoundState<unknown>, (ctx: IStatechartContext) => void>;
  readonly defaultHistoryActions: Map<CompoundState<unknown>, (ctx: IStatechartContext) => void>;
}

/**
 * Object-oriented Harel / W3C SCXML statechart interpreter integrated with
 * `@llvkagami/lifecycle`, `@llvkagami/event`, and `@llvkagami/incremental-value`.
 *
 * Key guarantees:
 * - Synchronous run-to-completion macrosteps wrapped in {@link IncrementalContext} transactions.
 * - Hierarchical XOR ({@link CompoundState}) and orthogonal AND ({@link ParallelState}) states.
 * - Shallow and deep {@link HistoryState} restoration, {@link FinalState} completion transitions,
 *   eventless transitions, state-scoped delayed transitions, and deferred external events.
 * - Per-activation data and {@link DisposableStore} cleanup upon state exit.
 * - Internal transitions reuse their source activation for high-frequency input streams.
 *
 * The interpreter owns a stable activation-id cell per state. All configuration queries
 * derive from these cells. Pass an IReader for reactive reads or `undefined` for a one-time
 * read. A nested macrostep sees tentative changes and rolls back independently on failure.
 * An outer abort restores the old activations, registered resources, history and deferred
 * inputs. Plain object mutations and effects outside the context cannot be undone.
 *
 * Factories run before exits. Actions see source data after exit hooks, and entry hooks
 * receive the new data. State events describe committed steps, including intermediate
 * transitions invisible to a UI observing only final membership. Use `createDefaultData`
 * to rebuild data for implicit entry, including history restoration.
 *
 * Constructing the first interpreter seals a valid tree. Reuse that definition with
 * other interpreters as needed. Disposing an interpreter releases its resources
 * permanently. Use stop() when the chart may start again.
 *
 * @example
 * ```ts
 * const idle = new AtomicState('idle');
 * const editing = new AtomicState('editing');
 * const root = new CompoundState('tool').addChildren(idle, editing).setInitial(idle);
 * idle.addTransition(BeginEdit, editing);
 * editing.addTransition(FinishEdit, idle);
 * const chart = new Statechart({ root, context });
 * chart.start();
 * chart.send(new BeginEdit());
 * chart.readIsIn(editing, undefined); // true
 * chart.dispose();
 * ```
 */
export class Statechart extends AbstractDisposable {
  /**
   * Reports the initial entry and each committed targeted microstep in execution
   * order. Internal actions preserve the configuration. Stopping the interpreter
   * reports individual exits through {@link onDidExitState}.
   */
  public readonly onDidTransition: Event<IStatechartStepEvent>;
  /** Fires for each committed entry. The state may already have exited in a later microstep. */
  public readonly onDidEnterState: Event<AbstractStateNode>;
  /** Fires after a committed exit releases its registered resources. */
  public readonly onDidExitState: Event<AbstractStateNode>;
  /** Reports external events left unhandled by a committed macrostep. */
  public readonly onDidUnhandledEvent: Event<object>;

  private readonly _root: CompoundState<unknown> | ParallelState<unknown>;
  private readonly _context: IncrementalContext;
  private readonly _timerScheduler: ITimerScheduler;

  private readonly _onDidTransition: Emitter<IStatechartStepEvent>;
  private readonly _onDidEnterState: Emitter<AbstractStateNode>;
  private readonly _onDidExitState: Emitter<AbstractStateNode>;
  private readonly _onDidUnhandledEvent: Emitter<object>;

  private readonly _descriptors: Map<AbstractStateNode, StateDescriptor>;
  private readonly _allNodesByDocOrder: AbstractStateNode[];

  private readonly _configuration: ComputedValue<ReadonlySet<AbstractStateNode>>;
  private readonly _leafStates: readonly AbstractStateNode[];
  private readonly _activeLeaves: ComputedValue<readonly AbstractStateNode[]>;
  private readonly _activePaths: ComputedValue<readonly (readonly AbstractStateNode[])[]>;
  // Resources are indexed by activation identity. They may outlive a provisional exit.
  private readonly _activations: Map<number, StateActivation>;
  private readonly _dataStates: Set<AbstractStateNode>;
  private _currentEvent: object | null;
  private _nextActivationId: number;

  private readonly _history: Map<CompoundState<unknown>, WritableValue<HistorySnapshot | null>>;

  private readonly _internalQueue: object[];
  private readonly _externalQueue: ExternalQueueItem[];
  private readonly _deferredQueue: WritableValue<readonly object[]>;
  private readonly _pendingCompletions: AbstractParentStateNode[];

  private readonly _callbackContext: IStatechartContext;

  private _step: Transaction | null;
  private _pendingSteps = 0;
  private _deliveringCommit = false;
  private _stepSources: readonly AbstractStateNode[] | undefined;
  private _disposed: boolean;

  public constructor(options: IStatechartOptions) {
    super();
    this._root = options.root;
    this._context = options.context ?? new IncrementalContext();
    this._timerScheduler = options.timerScheduler ?? DefaultTimerScheduler.getInstance();

    this._onDidTransition = this._register(new Emitter<IStatechartStepEvent>());
    this._onDidEnterState = this._register(new Emitter<AbstractStateNode>());
    this._onDidExitState = this._register(new Emitter<AbstractStateNode>());
    this._onDidUnhandledEvent = this._register(new Emitter<object>());

    this.onDidTransition = this._onDidTransition.event;
    this.onDidEnterState = this._onDidEnterState.event;
    this.onDidExitState = this._onDidExitState.event;
    this.onDidUnhandledEvent = this._onDidUnhandledEvent.event;

    this._descriptors = new Map<AbstractStateNode, StateDescriptor>();
    this._allNodesByDocOrder = [];

    this._activations = new Map();
    this._dataStates = new Set();
    this._currentEvent = null;
    this._nextActivationId = 1;
    this._history = new Map();

    this._internalQueue = [];
    this._externalQueue = [];
    this._deferredQueue = new WritableValue<readonly object[]>(this._context, [], {
      name: 'Statechart.deferredEvents',
    });
    this._pendingCompletions = [];

    this._step = null;
    this._disposed = false;

    this._callbackContext = {
      getIncrementalContext: (): IncrementalContext => this._context,
      readIsIn: (state, reader) => this.readIsIn(state, reader),
      raise: (event: object): void => {
        if (!this._step?.isActive()) {
          throw new Error('IStatechartContext.raise() can only be called during an active macrostep.');
        }
        this._internalQueue.push(event);
      },
      send: (event: object): void => {
        this.send(event);
      },
    };

    this._indexAndValidateTree();
    // A failed validation must leave the builder usable for repairs.
    for (const node of this._allNodesByDocOrder) {
      node._sealDefinition();
    }
    this._configuration = new ComputedValue<ReadonlySet<AbstractStateNode>>(
      this._context,
      reader => this._collectConfiguration(reader),
      { name: 'Statechart.configuration' },
    );
    this._leafStates = this._allNodesByDocOrder.filter(state => this._descriptors.get(state)!.isAtomic);
    this._activeLeaves = new ComputedValue<readonly AbstractStateNode[]>(
      this._context,
      reader => this._collectActiveLeaves(reader),
      { name: 'Statechart.activeAtomicStates' },
    );
    // The interpreter consumes the stable leaves on every input, even without a UI.
    this._register(this._activeLeaves.keepObserved());
    this._activePaths = new ComputedValue<readonly (readonly AbstractStateNode[])[]>(
      this._context,
      reader => this._collectPaths(reader),
      { name: 'Statechart.activePaths' },
    );
  }

  /**
   * Returns the root composite or parallel state node of this statechart.
   */
  public getRoot(): CompoundState<unknown> | ParallelState<unknown> {
    return this._root;
  }

  /**
   * Returns the {@link IncrementalContext} bound to this statechart.
   */
  public getIncrementalContext(): IncrementalContext {
    return this._context;
  }

  /**
   * Reads the current activation identity, or `null` while inactive. Identities are local
   * to this interpreter. An external self-transition replaces the identity. An internal
   * transition retains it. Use {@link readIsIn} for a boolean subscription.
   */
  public readActivationId(state: AbstractStateNode, reader: IReader | undefined): number | null {
    return this._descriptor(state).activationId.read(reader);
  }

  /**
   * Reads membership in the active configuration. Pass a reader to track membership
   * without subscribing to identity changes, or `undefined` for an untracked read.
   *
   * @example
   * ```ts
   * const showHandles = new ComputedValue(context, reader =>
   *   chart.readIsIn(selecting, reader) && !chart.readIsIn(dragging, reader)
   * );
   * ```
   */
  public readIsIn(state: AbstractStateNode, reader: IReader | undefined): boolean {
    const descriptor = this._descriptor(state);
    // The interpreter sees intermediate exits. Keep them out of a UI computation's cache.
    return reader === undefined
      ? descriptor.activationId.read(undefined) !== null
      : descriptor.active.read(reader);
  }

  /**
   * Returns the active direct child of an exclusive state, or `null` if none is active.
   * Parallel regions have independent paths, available via {@link readActivePaths}.
   */
  public readActiveChild(
    state: CompoundState<unknown>,
    reader: IReader | undefined,
  ): AbstractStateNode | null {
    const descriptor = this._descriptor(state);
    if (reader === undefined) {
      return this._findActiveChild(state, undefined);
    }
    descriptor.activeChild ??= new ComputedValue<AbstractStateNode | null>(
      this._context,
      r => this._findActiveChild(state, r),
      { name: `Statechart.activeChild(${state.getId()})` },
    );
    return descriptor.activeChild.read(reader);
  }

  /**
   * Reads a runtime-immutable snapshot of active nodes including their ancestors in
   * document order. The snapshot keeps the original node references. Use {@link readIsIn}
   * to observe one node without subscribing to configuration changes elsewhere.
   */
  public readActiveConfiguration(reader: IReader | undefined): ReadonlySet<AbstractStateNode> {
    return reader === undefined && this._context.isInTransaction()
      ? this._collectConfiguration(undefined)
      : this._configuration.read(reader);
  }

  /** Reads an immutable, document-ordered list of active leaves, including final states. */
  public readActiveAtomicStates(reader: IReader | undefined): readonly AbstractStateNode[] {
    return reader === undefined && this._context.isInTransaction()
      ? this._collectActiveLeaves(undefined)
      : this._activeLeaves.read(reader);
  }

  /** Reads one root-to-leaf path per active leaf, in document order. */
  public readActivePaths(reader: IReader | undefined): readonly (readonly AbstractStateNode[])[] {
    return reader === undefined && this._context.isInTransaction()
      ? this._collectPaths(undefined)
      : this._activePaths.read(reader);
  }

  /**
   * Enters the root state and its initial configuration inside an {@link IncrementalContext}
   * transaction and stabilizes any initial completion, eventless, or raised internal transitions.
   */
  public start(): void {
    this._assertNotDisposed();
    if (this.readIsIn(this._root, undefined)) {
      return;
    }
    this._runStep(() => {
      const plan: EntryPlan = {
        statesToEnter: [],
        initialActions: new Map(),
        defaultHistoryActions: new Map(),
      };
      const planSet = new Set<AbstractStateNode>();
      this._addDescendantStatesToEnter(this._root, planSet, plan);
      const orderedEntries = this._sortByDocOrderAsc(planSet);
      const data = this._prepareEntryData(orderedEntries, [], null);
      this._enterStates(orderedEntries, plan, data);
      this._reportTransition({ event: null, exited: [], entered: orderedEntries });
      this._stabilizeAutomaticMicrosteps();
    });
    this._drainExternalQueue();
  }

  /**
   * Exits in reverse document order. An enclosing transaction may still roll back the
   * stop, restoring the previous activations, deferred inputs and resources.
   */
  public stop(): void {
    if (this._disposed || !this.readIsIn(this._root, undefined)) {
      return;
    }
    this._runStep(() => {
      const toExit = this._sortByDocOrderDesc(this.readActiveConfiguration(undefined));
      this._captureHistoryBeforeExit(toExit);
      this._exitStatesAndRunActions(toExit, [], null);
      this._deferredQueue.set([]);
      this._externalQueue.length = 0;
    });
  }

  /**
   * Dispatches an external event. Events sent during a macrostep run in FIFO order once
   * that step has stabilized. Input sent by a state event listener waits until all
   * pending steps from the commit have been reported. A throwing transition handler
   * aborts its savepoint. Input outside the running lifetime is ignored.
   */
  public send(event: object): void {
    if (this._disposed || (!this._step?.isActive() && !this.readIsIn(this._root, undefined))) {
      return;
    }
    this._externalQueue.push({ kind: 'event', event });
    this._drainExternalQueue();
  }

  /** Permanently releases even provisional resources. A later abort cannot restart this chart. */
  public override dispose(): void {
    if (this._disposed) {
      return;
    }
    this.stop();
    this._disposed = true;
    // Disposal is terminal even while an enclosing transaction is outstanding.
    for (const id of this._activations.keys()) {
      this._releaseActivation(id);
    }
    super.dispose();
  }

  private _runStep(operation: () => void): void {
    if (this._step !== null || this._deliveringCommit) {
      throw new Error('A statechart lifecycle operation cannot interrupt a macrostep.');
    }
    // Reuse the last stable projection until a transition changes membership. During a
    // savepoint, route from the tentative ids without publishing intermediate leaves.
    const nested = this._context.isInTransaction();
    if (!nested) {
      this._stepSources = this._activeLeaves.read(undefined);
    }
    const tx = this._context.beginTransaction();
    this._step = tx;
    try {
      // A root commit delivers notifications while _step is still set. Nested
      // commits report later, possibly alongside other steps on this interpreter.
      if (nested) {
        tx.onDidResolve(outcome => {
          if (outcome === 'committed') {
            this._deliveringCommit = true;
          }
        });
      }
      operation();
      if (nested) {
        this._pendingSteps++;
        tx.onDidResolve(() => {
          if (--this._pendingSteps === 0) {
            this._deliveringCommit = false;
            this._drainExternalQueue();
          }
        });
      }
      tx.commit();
    } catch (error) {
      this._externalQueue.length = 0;
      throw error;
    } finally {
      try {
        tx.dispose();
      } finally {
        this._currentEvent = null;
        this._internalQueue.length = 0;
        this._pendingCompletions.length = 0;
        this._stepSources = undefined;
        this._step = null;
      }
    }
  }

  private _drainExternalQueue(): void {
    // An earlier listener on the outer transaction can run before our first
    // notification. Inside a still-open transaction ordinary sends stay synchronous.
    if (
      this._step !== null || this._deliveringCommit ||
      (this._pendingSteps > 0 && !this._context.isInTransaction())
    ) {
      return;
    }
    while (this._externalQueue.length > 0 && !this._disposed && this.readIsIn(this._root, undefined)) {
      const item = this._externalQueue.shift()!;
      this._runStep(() => {
        if (item.kind === 'event') {
          if (this._processEvent(item.event, true)) {
            this._stabilizeAutomaticMicrosteps();
          }
        } else {
          this._processDelayedTransitionMacrostep(item.state, item.activationId, item.record);
        }
      });
    }
  }

  private _reportTransition(step: IStatechartStepEvent): void {
    this._step!.onDidResolve(outcome => {
      if (outcome === 'committed') {
        Object.freeze(step.entered);
        Object.freeze(step.exited);
        this._onDidTransition.fire(Object.freeze(step));
      }
    });
  }

  private _processEvent(event: object, external: boolean): boolean {
    let changed: boolean;
    this._currentEvent = event;
    try {
      const selected = this._selectEventTransitions(event);
      if (selected.length === 0) {
        if (external) {
          if (this._isEventDeferred(event)) {
            this._deferredQueue.update(queue => [...queue, event]);
          } else {
            this._step!.onDidResolve(outcome => {
              if (outcome === 'committed') {
                this._onDidUnhandledEvent.fire(event);
              }
            });
          }
        }
        return false;
      }
      changed = this._executeSelectedTransitions(selected, event);
    } finally {
      this._currentEvent = null;
    }
    if (changed) {
      this._requeueReleasedDeferredEvents();
    }
    return true;
  }

  private _processDelayedTransitionMacrostep(
    state: AbstractStateNode,
    activationId: number,
    record: DelayedTransitionRecord,
  ): void {
    if (this.readActivationId(state, undefined) !== activationId) {
      return;
    }
    // A timer is a one-shot input. If the enclosing transaction rolls back,
    // re-evaluate it against the restored activation on the next scheduler turn.
    // A failing handler must not create an automatic retry loop.
    const activation = this._activation(state);
    let consumed = false;
    this._step!.onDidResolve(outcome => {
      if (
        outcome === 'aborted' && consumed && !this._disposed &&
        this.readActivationId(state, undefined) === activationId
      ) {
        this._scheduleTimer(state, activationId, record, 0, activation.store);
      }
    });
    if (record.guard !== undefined && !record.guard(activation.context)) {
      consumed = true;
      return;
    }
    const executable: ExecutableTransition = {
      source: record.source,
      target: record.target,
      internal: false,
      kind: record.kind,
      action: record.action,
      createData: record.createData,
    };
    const configChanged = this._executeSelectedTransitions([executable], null);
    if (configChanged) {
      this._requeueReleasedDeferredEvents();
    }
    this._stabilizeAutomaticMicrosteps();
    consumed = true;
  }

  private _stabilizeAutomaticMicrosteps(): void {
    let steps = 0;
    while (!this._disposed && this.readIsIn(this._root, undefined)) {
      if (++steps > MAX_MICROSTEPS_PER_MACROSTEP) {
        throw new Error(
          `Statechart exceeded ${MAX_MICROSTEPS_PER_MACROSTEP} microsteps in a single macrostep (likely an unguarded eventless loop).`,
        );
      }

      if (this._pendingCompletions.length > 0) {
        const completedParent = this._pendingCompletions.shift()!;
        if (this.readIsIn(completedParent, undefined) && this._isParentCompleted(completedParent)) {
          const completionTransition = this._findEnabledTriggerTransitionOnNode(
            completedParent,
            'completion',
          );
          if (completionTransition !== null) {
            const changed = this._executeSelectedTransitions([completionTransition], null);
            if (changed) {
              this._requeueReleasedDeferredEvents();
            }
            continue;
          }
        }
        continue;
      }

      const eventlessSelected = this._selectTriggerTransitions('eventless');
      if (eventlessSelected.length > 0) {
        const changed = this._executeSelectedTransitions(eventlessSelected, null);
        if (changed) {
          this._requeueReleasedDeferredEvents();
        }
        continue;
      }

      if (this._internalQueue.length > 0) {
        this._processEvent(this._internalQueue.shift()!, false);
        continue;
      }

      break;
    }
  }

  private _selectEventTransitions(event: object): ExecutableTransition[] {
    const atomics = this._getStepSources();
    const candidates: TransitionRecord[] = [];
    const seen = new Set<TransitionRecord>();

    for (let i = 0; i < atomics.length; i++) {
      const atomic = atomics[i]!;
      const path = this._descriptors.get(atomic)!.path;
      for (let d = path.length - 1; d >= 0; d--) {
        const ancestor = path[d]!;
        const match = this._findEnabledEventTransitionOnNode(ancestor, event);
        if (match !== null) {
          if (!seen.has(match)) {
            seen.add(match);
            candidates.push(match);
          }
          break;
        }
      }
    }

    return this._removeConflictingTransitions(candidates);
  }

  private _selectTriggerTransitions(trigger: 'eventless'): ExecutableTransition[] {
    const atomics = this._getStepSources();
    const candidates: TransitionRecord[] = [];
    const seen = new Set<TransitionRecord>();

    for (let i = 0; i < atomics.length; i++) {
      const atomic = atomics[i]!;
      const path = this._descriptors.get(atomic)!.path;
      for (let d = path.length - 1; d >= 0; d--) {
        const ancestor = path[d]!;
        const match = this._findEnabledTriggerTransitionOnNode(ancestor, trigger);
        if (match !== null) {
          if (!seen.has(match)) {
            seen.add(match);
            candidates.push(match);
          }
          break;
        }
      }
    }

    return this._removeConflictingTransitions(candidates);
  }

  private _findEnabledEventTransitionOnNode(
    node: AbstractStateNode,
    event: object,
  ): TransitionRecord | null {
    const transitions = node._getTransitions();
    for (let i = 0; i < transitions.length; i++) {
      const record = transitions[i]!;
      if (record.trigger !== 'event' || record.eventType === null) {
        continue;
      }
      if (!(event instanceof record.eventType)) {
        continue;
      }
      if (record.guard !== undefined && !record.guard(this._activation(node).context, event)) {
        continue;
      }
      return record;
    }
    return null;
  }

  private _findEnabledTriggerTransitionOnNode(
    node: AbstractStateNode,
    trigger: 'eventless' | 'completion',
  ): TransitionRecord | null {
    const transitions = node._getTransitions();
    for (let i = 0; i < transitions.length; i++) {
      const record = transitions[i]!;
      if (record.trigger !== trigger) {
        continue;
      }
      if (record.guard !== undefined && !record.guard(this._activation(node).context, {})) {
        continue;
      }
      return record;
    }
    return null;
  }

  private _isEventDeferred(event: object): boolean {
    const atomics = this._getStepSources();
    for (let i = 0; i < atomics.length; i++) {
      const path = this._descriptors.get(atomics[i]!)!.path;
      for (let d = path.length - 1; d >= 0; d--) {
        const node = path[d]!;
        const rules = node._getDeferredEvents();
        for (let r = 0; r < rules.length; r++) {
          const rule = rules[r]!;
          if (event instanceof rule.eventType) {
            if (rule.guard === undefined || rule.guard(this._activation(node).context, event)) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  private _requeueReleasedDeferredEvents(): void {
    const queue = this._deferredQueue.read(undefined);
    if (queue.length === 0) {
      return;
    }
    const released: ExternalQueueItem[] = [];
    const retained: object[] = [];
    for (const deferredEvent of queue) {
      this._currentEvent = deferredEvent;
      let deferred: boolean;
      try {
        deferred = this._isEventDeferred(deferredEvent);
      } finally {
        this._currentEvent = null;
      }
      if (deferred) {
        retained.push(deferredEvent);
      } else {
        released.push({ kind: 'event', event: deferredEvent });
      }
    }
    if (released.length > 0) {
      this._deferredQueue.set(retained);
      this._externalQueue.unshift(...released);
    }
  }

  private _removeConflictingTransitions(
    candidates: readonly TransitionRecord[],
  ): ExecutableTransition[] {
    if (candidates.length <= 1) {
      return candidates.slice();
    }
    const filtered: TransitionRecord[] = [];
    const exitSets = new Map<TransitionRecord, Set<AbstractStateNode>>();
    for (let i = 0; i < candidates.length; i++) {
      const t = candidates[i]!;
      exitSets.set(t, this._computeSingleTransitionExitSet(t));
    }

    for (let i = 0; i < candidates.length; i++) {
      const t2 = candidates[i]!;
      const exit2 = exitSets.get(t2)!;
      let t2Preempted = false;
      const toRemove: TransitionRecord[] = [];

      for (let j = 0; j < filtered.length; j++) {
        const t1 = filtered[j]!;
        const exit1 = exitSets.get(t1)!;
        const conflicts =
          this._setsIntersect(exit1, exit2) || exit1.has(t2.source) || exit2.has(t1.source);
        if (conflicts) {
          if (this._isProperDescendant(t2.source, t1.source)) {
            toRemove.push(t1);
          } else {
            t2Preempted = true;
            break;
          }
        }
      }

      if (!t2Preempted) {
        if (toRemove.length > 0) {
          for (let r = 0; r < toRemove.length; r++) {
            const idx = filtered.indexOf(toRemove[r]!);
            if (idx !== -1) {
              filtered.splice(idx, 1);
            }
          }
        }
        filtered.push(t2);
      }
    }

    return filtered;
  }

  /**
   * Executes a conflict-free set of transitions in a single microstep.
   * Returns `true` if the active state configuration changed (at least one non-internal transition).
   */
  private _executeSelectedTransitions(
    transitions: readonly ExecutableTransition[],
    event: object | null,
  ): boolean {
    let allInternal = true;
    for (let i = 0; i < transitions.length; i++) {
      if (!transitions[i]!.internal) {
        allInternal = false;
        break;
      }
    }

    if (allInternal) {
      const actionArg = event ?? {};
      for (let i = 0; i < transitions.length; i++) {
        const transition = transitions[i]!;
        transition.action?.(this._activation(transition.source).context, actionArg);
      }
      return false;
    }

    const combinedExitSet = new Set<AbstractStateNode>();
    for (let i = 0; i < transitions.length; i++) {
      const t = transitions[i]!;
      if (!t.internal) {
        const singleExit = this._computeSingleTransitionExitSet(t);
        for (const s of singleExit) {
          combinedExitSet.add(s);
        }
      }
    }

    const orderedExits = this._sortByDocOrderDesc(combinedExitSet);
    this._captureHistoryBeforeExit(orderedExits);

    const entryPlan = this._computeCombinedEntryPlan(transitions, combinedExitSet);

    const data = this._prepareEntryData(entryPlan.statesToEnter, transitions, event);
    this._exitStatesAndRunActions(orderedExits, transitions, event);
    this._enterStates(entryPlan.statesToEnter, entryPlan, data);

    this._reportTransition({
      event,
      exited: orderedExits,
      entered: entryPlan.statesToEnter,
    });

    return orderedExits.length > 0 || entryPlan.statesToEnter.length > 0;
  }

  private _computeSingleTransitionExitSet(t: ExecutableTransition): Set<AbstractStateNode> {
    const result = new Set<AbstractStateNode>();
    if (t.internal || t.target === null) {
      return result;
    }

    const targetNode = this._resolveStructuralTargetNode(t.target);
    if (t.kind === 'local' && this._isProperDescendant(targetNode, t.source)) {
      this._collectActiveProperDescendants(t.source, result);
      return result;
    }

    if (t.source === targetNode) {
      this._collectActiveSubtree(t.source, result);
      return result;
    }

    if (this._isProperDescendant(targetNode, t.source)) {
      this._collectActiveSubtree(t.source, result);
      return result;
    }

    if (this._isProperDescendant(t.source, targetNode)) {
      this._collectActiveSubtree(targetNode, result);
      return result;
    }

    const lca = this._findLowestCommonAncestor(t.source, targetNode);
    const childUnderLca = this._findDirectChildToward(lca, t.source);
    this._collectActiveSubtree(childUnderLca, result);
    return result;
  }

  private _computeCombinedEntryPlan(
    transitions: readonly ExecutableTransition[],
    willExitSet: ReadonlySet<AbstractStateNode>,
  ): EntryPlan {
    const planSet = new Set<AbstractStateNode>();
    const plan: EntryPlan = {
      statesToEnter: [],
      initialActions: new Map(),
      defaultHistoryActions: new Map(),
    };

    const staysActive = (s: AbstractStateNode): boolean =>
      this.readIsIn(s, undefined) && !willExitSet.has(s);

    for (let i = 0; i < transitions.length; i++) {
      const t = transitions[i]!;
      if (t.internal || t.target === null) {
        continue;
      }

      if (t.target instanceof HistoryState) {
        const owner = t.target.getOwner()!;
        this._addAncestorsUpToActiveDomain(owner, staysActive, planSet, plan);
        this._addHistoryEntry(t.target, planSet, plan);
      } else {
        const targetNode = t.target;
        this._addDescendantStatesToEnter(targetNode, planSet, plan);
        this._addAncestorsUpToActiveDomain(targetNode, staysActive, planSet, plan);
      }
    }

    return {
      statesToEnter: this._sortByDocOrderAsc(planSet),
      initialActions: plan.initialActions,
      defaultHistoryActions: plan.defaultHistoryActions,
    };
  }

  private _addHistoryEntry(
    history: HistoryState,
    planSet: Set<AbstractStateNode>,
    plan: EntryPlan,
  ): void {
    const owner = history.getOwner()!;
    if (!this.readIsIn(owner, undefined) || !planSet.has(owner)) {
      planSet.add(owner);
    }

    if (history.getKind() === 'shallow') {
      const recordedChild = this._history.get(owner)!.read(undefined)?.child;
      if (recordedChild !== undefined) {
        this._addDescendantStatesToEnter(recordedChild, planSet, plan);
      } else {
        const defaultAction = history._getDefaultAction();
        if (defaultAction !== undefined) {
          plan.defaultHistoryActions.set(owner, defaultAction);
        }
        const defaultTarget = history.getDefaultTarget();
        this._addDescendantStatesToEnter(defaultTarget, planSet, plan);
      }
      return;
    }

    const recordedDeep = this._history.get(owner)!.read(undefined)?.leaves;
    if (recordedDeep !== undefined && recordedDeep.length > 0) {
      const ownerDepth = this._descriptors.get(owner)!.depth;
      for (const atomicLeaf of recordedDeep) {
        const path = this._descriptors.get(atomicLeaf)!.path;
        for (let d = ownerDepth + 1; d < path.length; d++) {
          planSet.add(path[d]!);
        }
      }
    } else {
      const defaultAction = history._getDefaultAction();
      if (defaultAction !== undefined) {
        plan.defaultHistoryActions.set(owner, defaultAction);
      }
      const defaultTarget = history.getDefaultTarget();
      this._addDescendantStatesToEnter(defaultTarget, planSet, plan);
      let cursor: AbstractStateNode | null = defaultTarget.getParent();
      while (cursor !== null && cursor !== owner) {
        planSet.add(cursor);
        if (cursor instanceof ParallelState) {
          const regions = cursor.getChildren();
          for (let r = 0; r < regions.length; r++) {
            const region = regions[r]!;
            if (!this._setContainsSelfOrDescendant(planSet, region)) {
              this._addDescendantStatesToEnter(region, planSet, plan);
            }
          }
        }
        cursor = cursor.getParent();
      }
    }
  }

  private _addDescendantStatesToEnter(
    state: AbstractStateNode,
    planSet: Set<AbstractStateNode>,
    plan: EntryPlan,
  ): void {
    planSet.add(state);
    if (state instanceof CompoundState) {
      const children = state.getChildren();
      let hasExplicitChild = false;
      for (let i = 0; i < children.length; i++) {
        if (planSet.has(children[i]!)) {
          hasExplicitChild = true;
          break;
        }
      }
      if (!hasExplicitChild) {
        const initialAction = state._getInitialAction();
        if (initialAction !== undefined) {
          plan.initialActions.set(state, initialAction);
        }
        this._addDescendantStatesToEnter(state.getInitialChild()!, planSet, plan);
      }
    } else if (state instanceof ParallelState) {
      const regions = state.getChildren();
      for (let i = 0; i < regions.length; i++) {
        const region = regions[i]!;
        if (!this._setContainsSelfOrDescendant(planSet, region)) {
          this._addDescendantStatesToEnter(region, planSet, plan);
        }
      }
    }
  }

  private _addAncestorsUpToActiveDomain(
    node: AbstractStateNode,
    staysActive: (s: AbstractStateNode) => boolean,
    planSet: Set<AbstractStateNode>,
    plan: EntryPlan,
  ): void {
    let cursor: AbstractParentStateNode | null = node.getParent();
    let enteredChild: AbstractStateNode = node;
    while (cursor !== null && !staysActive(cursor)) {
      planSet.add(cursor);
      if (cursor instanceof ParallelState) {
        const regions = cursor.getChildren();
        for (let i = 0; i < regions.length; i++) {
          const region = regions[i]!;
          if (region !== enteredChild && !this._setContainsSelfOrDescendant(planSet, region)) {
            this._addDescendantStatesToEnter(region, planSet, plan);
          }
        }
      }
      enteredChild = cursor;
      cursor = cursor.getParent();
    }
  }

  private _captureHistoryBeforeExit(exitingNodes: readonly AbstractStateNode[]): void {
    for (const node of exitingNodes) {
      if (!(node instanceof CompoundState)) {
        continue;
      }
      const history = this._history.get(node);
      if (history !== undefined) {
        const child = this.readActiveChild(node, undefined);
        if (child !== null) {
          const leaves = this.readActiveAtomicStates(undefined)
            .filter(leaf => this._isProperDescendant(leaf, node));
          history.set({ child, leaves });
        }
      }
    }
  }

  private _exitStatesAndRunActions(
    orderedExits: readonly AbstractStateNode[],
    transitions: readonly ExecutableTransition[],
    event: object | null,
  ): void {
    // Actions need their original sources even after the activation ids have been cleared.
    const sources = transitions.map(t => this._activation(t.source).context);
    this._stepSources = undefined;
    for (const state of orderedExits) {
      const id = this.readActivationId(state, undefined)!;
      const activation = this._activations.get(id)!;
      state._invokeExit(activation.context);
      this._descriptor(state).activationId.set(null);
      this._step!.onDidResolve(outcome => {
        if (this._disposed) {
          this._descriptor(state).activationId.set(null);
        } else if (outcome === 'committed') {
          this._releaseActivation(id);
          this._onDidExitState.fire(state);
        } else if (activation.elapsed !== undefined) {
          // Timers may expire while this exit is tentative. Replay them only if the
          // original activation survives, and never re-enter the chart during abort.
          for (const record of activation.elapsed) {
            this._scheduleTimer(state, id, record, 0, activation.store);
          }
          activation.elapsed = undefined;
        }
      });
    }
    for (let i = 0; i < transitions.length; i++) {
      transitions[i]!.action?.(sources[i]!, event ?? {});
    }
  }

  private _releaseActivation(id: number): void {
    const activation = this._activations.get(id)!;
    this._activations.delete(id);
    activation.data = undefined;
    activation.store.dispose();
  }

  private _prepareEntryData(
    entries: readonly AbstractStateNode[],
    transitions: readonly ExecutableTransition[],
    event: object | null,
  ): ReadonlyMap<AbstractStateNode, unknown> | undefined {
    if (this._dataStates.size === 0) {
      return undefined;
    }
    const data = new Map<AbstractStateNode, unknown>();
    for (const transition of transitions) {
      if (transition.createData !== undefined && transition.target instanceof AbstractStateNode) {
        const source = this._activation(transition.source);
        data.set(transition.target, transition.createData(source.context, event ?? {}));
      }
    }
    for (const state of entries) {
      if (!this._dataStates.has(state)) {
        continue;
      }
      if (!data.has(state)) {
        const factory = state._getDefaultDataFactory();
        if (factory === undefined) {
          throw new StatechartValidationError(
            `Implicit entry into '${state.getId()}' requires createDefaultData.`,
          );
        }
        data.set(state, factory(this._callbackContext));
      }
      if (data.get(state) === undefined) {
        throw new StatechartValidationError(
          `The data factory for '${state.getId()}' returned undefined.`,
        );
      }
    }
    return data;
  }

  private _enterStates(
    orderedEntries: readonly AbstractStateNode[],
    plan: EntryPlan,
    data: ReadonlyMap<AbstractStateNode, unknown> | undefined,
  ): void {
    if (orderedEntries.length === 0) {
      return;
    }
    this._stepSources = undefined;
    for (let i = 0; i < orderedEntries.length; i++) {
      const state = orderedEntries[i]!;
      const activationId = this._nextActivationId++;
      const store = new DisposableStore();
      const activation: StateActivation = {
        store,
        data: data?.get(state),
        context: {
          ...this._callbackContext,
          getData: () => {
            if (activation.data === undefined) {
              throw new StatechartValidationError(
                `No activation data for '${state.getId()}'. Check its factory and callback lifetime.`,
              );
            }
            return activation.data;
          },
          getEvent: () => this._currentEvent,
        },
      };
      this._activations.set(activationId, activation);
      this._descriptor(state).activationId.set(activationId);
      this._step!.onDidResolve(outcome => {
        if (this._disposed) {
          return;
        }
        if (outcome === 'aborted') {
          this._releaseActivation(activationId);
        } else {
          this._onDidEnterState.fire(state);
        }
      });

      const enterCtx: IStateEnterContext<unknown> = {
        ...activation.context,
        register: <T extends IDisposable>(disposable: T): T => store.add(disposable),
      };

      state._invokeEnter(enterCtx);
      this._armDelayedTransitions(state, activationId, store);

      if (state instanceof CompoundState) {
        const defaultHistoryAction = plan.defaultHistoryActions.get(state);
        if (defaultHistoryAction !== undefined) {
          defaultHistoryAction(this._callbackContext);
        } else {
          const initialAction = plan.initialActions.get(state);
          if (initialAction !== undefined) {
            initialAction(this._callbackContext);
          }
        }
      }

      if (state instanceof FinalState) {
        this._recordFinalStateEntry(state);
      }
    }
  }

  private _armDelayedTransitions(
    state: AbstractStateNode,
    activationId: number,
    store: DisposableStore,
  ): void {
    const delayedList = state._getDelayedTransitions();
    for (let i = 0; i < delayedList.length; i++) {
      const record = delayedList[i]!;
      const rawDelay = record.getDelayMs(this._activation(state).context);
      if (!Number.isFinite(rawDelay) || rawDelay < 0) {
        throw new StatechartValidationError(
          `Delayed transition on state '${state.getId()}' computed invalid delayMs: ${rawDelay}.`,
        );
      }
      this._scheduleTimer(state, activationId, record, rawDelay, store);
    }
  }

  private _scheduleTimer(
    state: AbstractStateNode,
    activationId: number,
    record: DelayedTransitionRecord,
    delayMs: number,
    store: DisposableStore,
  ): void {
    let handle: IDisposable | undefined;
    handle = this._timerScheduler.schedule(delayMs, () => {
      if (handle !== undefined) {
        store.delete(handle);
      }
      const activation = this._activations.get(activationId);
      if (this._disposed || activation === undefined) {
        return;
      }
      if (this.readActivationId(state, undefined) !== activationId) {
        (activation.elapsed ??= []).push(record);
        return;
      }
      this._externalQueue.push({ kind: 'delayed', state, activationId, record });
      this._drainExternalQueue();
    });
    store.add(handle);
  }

  private _recordFinalStateEntry(finalState: FinalState<unknown>): void {
    const parent = finalState.getParent();
    if (!(parent instanceof CompoundState)) {
      return;
    }
    this._pendingCompletions.push(parent);
    let ancestor: AbstractParentStateNode | null = parent.getParent();
    while (ancestor instanceof ParallelState) {
      if (this._isParentCompleted(ancestor)) {
        this._pendingCompletions.push(ancestor);
        ancestor = ancestor.getParent();
      } else {
        break;
      }
    }
  }

  private _isParentCompleted(parent: AbstractParentStateNode): boolean {
    if (!this.readIsIn(parent, undefined)) {
      return false;
    }
    if (parent instanceof CompoundState) {
      const children = parent.getChildren();
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (this.readIsIn(child, undefined)) {
          return child instanceof FinalState;
        }
      }
      return false;
    }
    if (parent instanceof ParallelState) {
      const regions = parent.getChildren();
      for (let i = 0; i < regions.length; i++) {
        const region = regions[i]!;
        if (!(region instanceof AbstractParentStateNode) || !this._isParentCompleted(region)) {
          return false;
        }
      }
      return regions.length > 0;
    }
    return false;
  }

  private _indexAndValidateTree(): void {
    if (this._root.getParent() !== null) {
      throw new StatechartValidationError(
        `Root state '${this._root.getId()}' must not have a parent state.`,
      );
    }

    const historyOwners = new Map<HistoryState, CompoundState<unknown>>();

    const visit = (node: AbstractStateNode, path: readonly AbstractStateNode[]): void => {
      if (this._descriptors.has(node)) {
        throw new StatechartValidationError(
          `Duplicate or cyclic state node '${node.getId()}' detected in statechart hierarchy.`,
        );
      }

      const isAtomic = node instanceof AtomicState || node instanceof FinalState;
      const docOrder = this._allNodesByDocOrder.length;
      this._allNodesByDocOrder.push(node);
      const activationId = new WritableValue<number | null>(this._context, null, {
        name: `Statechart.activationId(${node.getId()})`,
      });
      this._descriptors.set(node, {
        activationId,
        active: new ComputedValue(this._context, reader => activationId.read(reader) !== null, {
          name: `Statechart.active(${node.getId()})`,
        }),
        node,
        docOrder,
        depth: path.length - 1,
        path: Object.freeze(path),
        isAtomic,
      });

      if (node instanceof FinalState) {
        const parent = node.getParent();
        if (!(parent instanceof CompoundState)) {
          throw new StatechartValidationError(
            `FinalState '${node.getId()}' must be a direct child of a CompoundState.`,
          );
        }
      }

      if (node instanceof CompoundState) {
        const children = node.getChildren();
        if (children.length === 0) {
          throw new StatechartValidationError(
            `CompoundState '${node.getId()}' must declare at least one child state (use AtomicState for leaf states).`,
          );
        }
        const initial = node.getInitialChild();
        if (initial === null) {
          throw new StatechartValidationError(
            `CompoundState '${node.getId()}' must configure an initial child via setInitial().`,
          );
        }
        if (initial.getParent() !== node) {
          throw new StatechartValidationError(
            `Initial state '${initial.getId()}' of CompoundState '${node.getId()}' is not a direct child of '${node.getId()}'.`,
          );
        }

        const histories = node.getHistoryStates();
        if (histories.length > 0) {
          this._history.set(node, new WritableValue<HistorySnapshot | null>(this._context, null, {
            name: `Statechart.history(${node.getId()})`,
          }));
        }
        for (let h = 0; h < histories.length; h++) {
          const hist = histories[h]!;
          historyOwners.set(hist, node);
        }

        for (let i = 0; i < children.length; i++) {
          const child = children[i]!;
          visit(child, [...path, child]);
        }
      } else if (node instanceof ParallelState) {
        const regions = node.getChildren();
        if (regions.length === 0) {
          throw new StatechartValidationError(
            `ParallelState '${node.getId()}' must declare at least one orthogonal region.`,
          );
        }
        for (let i = 0; i < regions.length; i++) {
          const region = regions[i]!;
          if (!(region instanceof CompoundState || region instanceof ParallelState)) {
            throw new StatechartValidationError(
              `Direct child '${region.getId()}' of ParallelState '${node.getId()}' must be a CompoundState or ParallelState.`,
            );
          }
          visit(region, [...path, region]);
        }
      }
    };

    visit(this._root, [this._root]);

    for (const [hist, owner] of historyOwners) {
      const defaultTarget = hist.getDefaultTarget();
      if (!this._descriptors.has(defaultTarget)) {
        throw new StatechartValidationError(
          `HistoryState '${hist.getId()}' default target '${defaultTarget.getId()}' does not belong to this statechart.`,
        );
      }
      if (hist.getKind() === 'shallow') {
        if (defaultTarget.getParent() !== owner) {
          throw new StatechartValidationError(
            `Shallow HistoryState '${hist.getId()}' default target '${defaultTarget.getId()}' must be a direct child of '${owner.getId()}'.`,
          );
        }
      } else if (!this._isProperDescendant(defaultTarget, owner)) {
        throw new StatechartValidationError(
          `Deep HistoryState '${hist.getId()}' default target '${defaultTarget.getId()}' must be a descendant of '${owner.getId()}'.`,
        );
      }
    }

    for (let i = 0; i < this._allNodesByDocOrder.length; i++) {
      const node = this._allNodesByDocOrder[i]!;
      if (node._getDefaultDataFactory() !== undefined) {
        this._dataStates.add(node);
      }
      const transitions = node._getTransitions();
      for (let t = 0; t < transitions.length; t++) {
        const tr = transitions[t]!;
        if (!tr.internal && tr.target !== null) {
          this._validateTransitionTarget(node, tr.target, historyOwners);
          if (tr.createData !== undefined && tr.target instanceof AbstractStateNode) {
            this._dataStates.add(tr.target);
          }
        }
      }
      const delayed = node._getDelayedTransitions();
      for (let d = 0; d < delayed.length; d++) {
        const record = delayed[d]!;
        this._validateTransitionTarget(node, record.target, historyOwners);
        if (record.createData !== undefined && record.target instanceof AbstractStateNode) {
          this._dataStates.add(record.target);
        }
      }
    }
  }

  private _validateTransitionTarget(
    source: AbstractStateNode,
    target: TransitionTarget,
    historyOwners: ReadonlyMap<HistoryState, CompoundState<unknown>>,
  ): void {
    let targetNode: AbstractStateNode;
    if (target instanceof HistoryState) {
      const owner = historyOwners.get(target);
      if (owner === undefined) {
        throw new StatechartValidationError(
          `Transition from '${source.getId()}' targets HistoryState '${target.getId()}' which is not attached to this statechart.`,
        );
      }
      targetNode = owner;
    } else {
      if (!this._descriptors.has(target)) {
        throw new StatechartValidationError(
          `Transition from '${source.getId()}' targets state '${target.getId()}' which does not belong to this statechart.`,
        );
      }
      targetNode = target;
    }

    const lca = this._findLowestCommonAncestor(source, targetNode);
    if (lca instanceof ParallelState && source !== lca && targetNode !== lca) {
      throw new StatechartValidationError(
        `Transition from '${source.getId()}' to '${targetNode.getId()}' illegally crosses orthogonal sibling regions of ParallelState '${lca.getId()}'.`,
      );
    }
  }

  private _resolveStructuralTargetNode(target: TransitionTarget): AbstractStateNode {
    if (target instanceof HistoryState) {
      return target.getOwner()!;
    }
    return target;
  }

  private _isProperDescendant(
    candidate: AbstractStateNode,
    ancestor: AbstractStateNode,
  ): boolean {
    if (candidate === ancestor) {
      return false;
    }
    const candidatePath = this._descriptors.get(candidate)!.path;
    const ancestorDepth = this._descriptors.get(ancestor)!.depth;
    return candidatePath.length > ancestorDepth + 1 && candidatePath[ancestorDepth] === ancestor;
  }

  private _findLowestCommonAncestor(
    a: AbstractStateNode,
    b: AbstractStateNode,
  ): AbstractStateNode {
    const pathA = this._descriptors.get(a)!.path;
    const pathB = this._descriptors.get(b)!.path;
    const minLen = pathA.length < pathB.length ? pathA.length : pathB.length;
    let lca = pathA[0]!;
    for (let i = 1; i < minLen; i++) {
      if (pathA[i] === pathB[i]) {
        lca = pathA[i]!;
      } else {
        break;
      }
    }
    return lca;
  }

  private _findDirectChildToward(
    ancestor: AbstractStateNode,
    descendant: AbstractStateNode,
  ): AbstractStateNode {
    const ancestorDepth = this._descriptors.get(ancestor)!.depth;
    const descendantPath = this._descriptors.get(descendant)!.path;
    return descendantPath[ancestorDepth + 1]!;
  }

  private _collectActiveSubtree(root: AbstractStateNode, out: Set<AbstractStateNode>): void {
    if (!this.readIsIn(root, undefined)) {
      return;
    }
    out.add(root);
    if (root instanceof AbstractParentStateNode) {
      const children = root.getChildren();
      for (let i = 0; i < children.length; i++) {
        this._collectActiveSubtree(children[i]!, out);
      }
    }
  }

  private _collectActiveProperDescendants(
    root: AbstractStateNode,
    out: Set<AbstractStateNode>,
  ): void {
    if (root instanceof AbstractParentStateNode) {
      const children = root.getChildren();
      for (let i = 0; i < children.length; i++) {
        this._collectActiveSubtree(children[i]!, out);
      }
    }
  }

  private _setContainsSelfOrDescendant(
    set: ReadonlySet<AbstractStateNode>,
    ancestor: AbstractStateNode,
  ): boolean {
    if (set.has(ancestor)) {
      return true;
    }
    for (const item of set) {
      if (this._isProperDescendant(item, ancestor)) {
        return true;
      }
    }
    return false;
  }

  private _setsIntersect(
    a: ReadonlySet<AbstractStateNode>,
    b: ReadonlySet<AbstractStateNode>,
  ): boolean {
    const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
    for (const item of smaller) {
      if (larger.has(item)) {
        return true;
      }
    }
    return false;
  }

  private _sortByDocOrderAsc(states: Iterable<AbstractStateNode>): AbstractStateNode[] {
    const arr = Array.from(states);
    arr.sort(
      (a, b) => this._descriptors.get(a)!.docOrder - this._descriptors.get(b)!.docOrder,
    );
    return arr;
  }

  private _sortByDocOrderDesc(states: Iterable<AbstractStateNode>): AbstractStateNode[] {
    const arr = Array.from(states);
    arr.sort(
      (a, b) => this._descriptors.get(b)!.docOrder - this._descriptors.get(a)!.docOrder,
    );
    return arr;
  }

  private _getStepSources(): readonly AbstractStateNode[] {
    this._stepSources ??= this._collectActiveLeaves(undefined);
    return this._stepSources;
  }

  private _findActiveChild(
    state: CompoundState<unknown>,
    reader: IReader | undefined,
  ): AbstractStateNode | null {
    return state.getChildren().find(child => this.readIsIn(child, reader)) ?? null;
  }

  private _collectConfiguration(reader: IReader | undefined): ReadonlySet<AbstractStateNode> {
    // Freezing a Set still allows mutation via its native methods. Keep the backing
    // set private, including the third argument passed to forEach callbacks.
    const states = new Set(this._allNodesByDocOrder.filter(state => this.readIsIn(state, reader)));
    const snapshot: ReadonlySet<AbstractStateNode> = {
      size: states.size,
      has: state => states.has(state),
      entries: () => states.entries(),
      keys: () => states.keys(),
      values: () => states.values(),
      [Symbol.iterator]: () => states.values(),
      forEach: (callback, thisArg) => {
        for (const state of states) {
          callback.call(thisArg, state, state, snapshot);
        }
      },
    };
    return Object.freeze(snapshot);
  }

  private _collectPaths(reader: IReader | undefined): readonly (readonly AbstractStateNode[])[] {
    return Object.freeze(this.readActiveAtomicStates(reader).map(node => this._descriptor(node).path));
  }

  private _collectActiveLeaves(reader: IReader | undefined): readonly AbstractStateNode[] {
    return Object.freeze(this._leafStates.filter(state => this.readIsIn(state, reader)));
  }

  private _descriptor(state: AbstractStateNode): StateDescriptor {
    const descriptor = this._descriptors.get(state);
    if (descriptor === undefined) {
      throw new StatechartValidationError(
        `State '${state.getId()}' does not belong to this statechart.`,
      );
    }
    return descriptor;
  }

  private _activation(state: AbstractStateNode): StateActivation {
    const id = this.readActivationId(state, undefined);
    if (id === null) {
      throw new Error(`State '${state.getId()}' is inactive.`);
    }
    return this._activations.get(id)!;
  }

  private _assertNotDisposed(): void {
    if (this._disposed) {
      throw new Error('Statechart is disposed.');
    }
  }
}
