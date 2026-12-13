import { Emitter, type Event } from '@llvkagami/event';
import {
  IncrementalContext,
  WritableValue,
  type IReader,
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
  readonly action: ((ctx: IStatechartContext, event: object) => void) | undefined;
}

interface EntryPlan {
  readonly statesToEnter: AbstractStateNode[];
  readonly initialActions: Map<CompoundState, (ctx: IStatechartContext) => void>;
  readonly defaultHistoryActions: Map<CompoundState, (ctx: IStatechartContext) => void>;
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
 * - Automatic per-activation {@link DisposableStore} cleanup upon state exit.
 * - Zero-allocation internal transition fast path for high-frequency input streams.
 */
export class Statechart extends AbstractDisposable {
  public readonly onDidTransition: Event<IStatechartStepEvent>;
  public readonly onDidEnterState: Event<AbstractStateNode>;
  public readonly onDidExitState: Event<AbstractStateNode>;
  public readonly onDidUnhandledEvent: Event<object>;

  private readonly _root: CompoundState | ParallelState;
  private readonly _context: IncrementalContext;
  private readonly _timerScheduler: ITimerScheduler;

  private readonly _onDidTransition: Emitter<IStatechartStepEvent>;
  private readonly _onDidEnterState: Emitter<AbstractStateNode>;
  private readonly _onDidExitState: Emitter<AbstractStateNode>;
  private readonly _onDidUnhandledEvent: Emitter<object>;

  private readonly _descriptors: Map<AbstractStateNode, StateDescriptor>;
  private readonly _allNodesByDocOrder: AbstractStateNode[];

  private readonly _activeStates: Set<AbstractStateNode>;
  private _activeAtomicCache: AbstractStateNode[] | null;
  private readonly _activationStores: Map<AbstractStateNode, DisposableStore>;
  private readonly _activeActivationIds: Map<AbstractStateNode, number>;
  private _nextActivationId: number;

  private readonly _shallowHistory: Map<CompoundState, AbstractStateNode>;
  private readonly _deepHistory: Map<CompoundState, ReadonlySet<AbstractStateNode>>;

  private readonly _reactiveActiveFlags: Map<AbstractStateNode, WritableValue<boolean>>;

  private readonly _internalQueue: object[];
  private readonly _externalQueue: ExternalQueueItem[];
  private readonly _deferredQueue: object[];
  private readonly _pendingCompletions: AbstractParentStateNode[];

  private readonly _callbackContext: IStatechartContext;

  private _started: boolean;
  private _inMacrostep: boolean;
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

    this._activeStates = new Set<AbstractStateNode>();
    this._activeAtomicCache = null;
    this._activationStores = new Map<AbstractStateNode, DisposableStore>();
    this._activeActivationIds = new Map<AbstractStateNode, number>();
    this._nextActivationId = 1;

    this._shallowHistory = new Map<CompoundState, AbstractStateNode>();
    this._deepHistory = new Map<CompoundState, ReadonlySet<AbstractStateNode>>();
    this._reactiveActiveFlags = new Map<AbstractStateNode, WritableValue<boolean>>();

    this._internalQueue = [];
    this._externalQueue = [];
    this._deferredQueue = [];
    this._pendingCompletions = [];

    this._started = false;
    this._inMacrostep = false;
    this._disposed = false;

    this._callbackContext = {
      getIncrementalContext: (): IncrementalContext => this._context,
      isIn: (state: AbstractStateNode): boolean => this._activeStates.has(state),
      raise: (event: object): void => {
        if (!this._inMacrostep) {
          throw new Error('IStatechartContext.raise() can only be called during an active macrostep.');
        }
        this._internalQueue.push(event);
      },
      send: (event: object): void => {
        this.send(event);
      },
    };

    this._indexAndValidateTree();
  }

  /**
   * Returns the root composite or parallel state node of this statechart.
   */
  public getRoot(): CompoundState | ParallelState {
    return this._root;
  }

  /**
   * Returns the {@link IncrementalContext} bound to this statechart.
   */
  public getIncrementalContext(): IncrementalContext {
    return this._context;
  }

  /**
   * Returns `true` if {@link start} has been called and the statechart has not been stopped or
   * disposed.
   */
  public isStarted(): boolean {
    return this._started && !this._disposed;
  }

  /**
   * Returns `true` if `state` is currently active (non-reactive).
   */
  public isIn(state: AbstractStateNode): boolean {
    return this._activeStates.has(state);
  }

  /**
   * Reads whether `state` is currently active, recording a reactive dependency on `reader` when
   * supplied.
   *
   * Backed by a lazily allocated per-state {@link WritableValue} so observers only
   * recompute when `state` itself enters or exits, unaffected by unrelated transitions or
   * internal transitions.
   */
  public readIsIn(state: AbstractStateNode, reader?: IReader): boolean {
    this._assertKnownState(state);
    let signal = this._reactiveActiveFlags.get(state);
    if (signal === undefined) {
      signal = new WritableValue<boolean>(this._context, this._activeStates.has(state), {
        name: `Statechart.isIn(${state.getId()})`,
      });
      this._reactiveActiveFlags.set(state, signal);
    }
    return signal.read(reader);
  }

  /**
   * Returns a read-only view of all currently active state nodes (including active ancestor
   * compound and parallel states).
   */
  public getActiveConfiguration(): ReadonlySet<AbstractStateNode> {
    return this._activeStates;
  }

  /**
   * Returns all currently active atomic (leaf) state nodes ordered by document order.
   */
  public getActiveAtomicStates(): readonly AbstractStateNode[] {
    if (this._activeAtomicCache === null) {
      const atomics: AbstractStateNode[] = [];
      for (let i = 0; i < this._allNodesByDocOrder.length; i++) {
        const node = this._allNodesByDocOrder[i]!;
        if (this._activeStates.has(node)) {
          const desc = this._descriptors.get(node)!;
          if (desc.isAtomic) {
            atomics.push(node);
          }
        }
      }
      this._activeAtomicCache = atomics;
    }
    return this._activeAtomicCache;
  }

  /**
   * Enters the root state and its initial configuration inside an {@link IncrementalContext}
   * transaction and stabilizes any initial completion, eventless, or raised internal transitions.
   */
  public start(): void {
    this._assertNotDisposed();
    if (this._started) {
      return;
    }
    this._started = true;
    this._inMacrostep = true;
    const tx = this._context.joinOrBeginTransaction();
    try {
      const plan: EntryPlan = {
        statesToEnter: [],
        initialActions: new Map(),
        defaultHistoryActions: new Map(),
      };
      const planSet = new Set<AbstractStateNode>();
      this._addDescendantStatesToEnter(this._root, planSet, plan);
      const orderedEntries = this._sortByDocOrderAsc(planSet);
      this._enterStates(orderedEntries, plan);
      this._onDidTransition.fire({
        event: null,
        exited: [],
        entered: orderedEntries,
      });
      this._stabilizeAutomaticMicrosteps();
      tx.commit();
    } finally {
      tx.dispose();
      this._inMacrostep = false;
    }
    this._drainExternalQueue();
  }

  /**
   * Exits all currently active states in bottom-up reverse document order, disposing all active
   * state disposables and clearing pending event queues.
   */
  public stop(): void {
    if (!this._started || this._disposed) {
      return;
    }
    this._internalQueue.length = 0;
    this._externalQueue.length = 0;
    this._deferredQueue.length = 0;
    this._pendingCompletions.length = 0;

    this._inMacrostep = true;
    const tx = this._context.joinOrBeginTransaction();
    try {
      const toExit = this._sortByDocOrderDesc(this._activeStates);
      this._captureHistoryBeforeExit(toExit);
      this._exitStates(toExit);
      this._started = false;
      tx.commit();
    } finally {
      tx.dispose();
      this._inMacrostep = false;
    }
  }

  /**
   * Dispatches an external `event` to the statechart.
   *
   * If a macrostep is already executing, `event` is appended to the FIFO external queue and
   * processed in its own macrostep once the current macrostep reaches run-to-completion.
   */
  public send(event: object): void {
    if (this._disposed || !this._started) {
      return;
    }
    this._externalQueue.push({ kind: 'event', event });
    if (!this._inMacrostep) {
      this._drainExternalQueue();
    }
  }

  public override dispose(): void {
    if (this._disposed) {
      return;
    }
    if (this._started) {
      this.stop();
    }
    this._disposed = true;
    this._reactiveActiveFlags.clear();
    super.dispose();
  }

  private _drainExternalQueue(): void {
    while (this._started && !this._disposed && this._externalQueue.length > 0) {
      const item = this._externalQueue.shift()!;
      this._inMacrostep = true;
      const tx = this._context.joinOrBeginTransaction();
      try {
        if (item.kind === 'event') {
          this._processExternalEventMacrostep(item.event);
        } else {
          this._processDelayedTransitionMacrostep(item.state, item.activationId, item.record);
        }
        tx.commit();
      } finally {
        tx.dispose();
        this._inMacrostep = false;
      }
    }
  }

  private _processExternalEventMacrostep(event: object): void {
    const selected = this._selectEventTransitions(event);
    if (selected.length > 0) {
      const configChanged = this._executeSelectedTransitions(selected, event);
      if (configChanged) {
        this._requeueReleasedDeferredEvents();
      }
      this._stabilizeAutomaticMicrosteps();
    } else if (this._isEventDeferred(event)) {
      this._deferredQueue.push(event);
    } else {
      this._onDidUnhandledEvent.fire(event);
    }
  }

  private _processDelayedTransitionMacrostep(
    state: AbstractStateNode,
    activationId: number,
    record: DelayedTransitionRecord,
  ): void {
    if (!this._activeStates.has(state) || this._activeActivationIds.get(state) !== activationId) {
      return;
    }
    if (record.guard !== undefined && !record.guard(this._callbackContext)) {
      return;
    }
    const executable: ExecutableTransition = {
      source: record.source,
      target: record.target,
      internal: false,
      kind: record.kind,
      action:
        record.action === undefined
          ? undefined
          : (ctx: IStatechartContext): void => record.action!(ctx),
    };
    const configChanged = this._executeSelectedTransitions([executable], null);
    if (configChanged) {
      this._requeueReleasedDeferredEvents();
    }
    this._stabilizeAutomaticMicrosteps();
  }

  private _stabilizeAutomaticMicrosteps(): void {
    let steps = 0;
    while (this._started && !this._disposed) {
      if (++steps > MAX_MICROSTEPS_PER_MACROSTEP) {
        throw new Error(
          `Statechart exceeded ${MAX_MICROSTEPS_PER_MACROSTEP} microsteps in a single macrostep (likely an unguarded eventless loop).`,
        );
      }

      if (this._pendingCompletions.length > 0) {
        const completedParent = this._pendingCompletions.shift()!;
        if (this._activeStates.has(completedParent) && this._isParentCompleted(completedParent)) {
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
        const internalEvent = this._internalQueue.shift()!;
        const internalSelected = this._selectEventTransitions(internalEvent);
        if (internalSelected.length > 0) {
          const changed = this._executeSelectedTransitions(internalSelected, internalEvent);
          if (changed) {
            this._requeueReleasedDeferredEvents();
          }
        }
        continue;
      }

      break;
    }
  }

  private _selectEventTransitions(event: object): ExecutableTransition[] {
    const atomics = this.getActiveAtomicStates();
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
    const atomics = this.getActiveAtomicStates();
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
      if (record.guard !== undefined && !record.guard(this._callbackContext, event)) {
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
      if (record.guard !== undefined && !record.guard(this._callbackContext, {})) {
        continue;
      }
      return record;
    }
    return null;
  }

  private _isEventDeferred(event: object): boolean {
    const atomics = this.getActiveAtomicStates();
    for (let i = 0; i < atomics.length; i++) {
      const path = this._descriptors.get(atomics[i]!)!.path;
      for (let d = path.length - 1; d >= 0; d--) {
        const rules = path[d]!._getDeferredEvents();
        for (let r = 0; r < rules.length; r++) {
          const rule = rules[r]!;
          if (event instanceof rule.eventType) {
            if (rule.guard === undefined || rule.guard(this._callbackContext, event)) {
              return true;
            }
          }
        }
      }
    }
    return false;
  }

  private _requeueReleasedDeferredEvents(): void {
    if (this._deferredQueue.length === 0) {
      return;
    }
    const released: ExternalQueueItem[] = [];
    let writeIdx = 0;
    for (let i = 0; i < this._deferredQueue.length; i++) {
      const deferredEvent = this._deferredQueue[i]!;
      if (this._isEventDeferred(deferredEvent)) {
        this._deferredQueue[writeIdx++] = deferredEvent;
      } else {
        released.push({ kind: 'event', event: deferredEvent });
      }
    }
    this._deferredQueue.length = writeIdx;
    if (released.length > 0) {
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
        transitions[i]!.action?.(this._callbackContext, actionArg);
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

    this._exitStates(orderedExits);

    const actionArg = event ?? {};
    for (let i = 0; i < transitions.length; i++) {
      transitions[i]!.action?.(this._callbackContext, actionArg);
    }

    this._enterStates(entryPlan.statesToEnter, entryPlan);

    this._onDidTransition.fire({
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
      this._activeStates.has(s) && !willExitSet.has(s);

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
    if (!this._activeStates.has(owner) || !planSet.has(owner)) {
      planSet.add(owner);
    }

    if (history.getKind() === 'shallow') {
      const recordedChild = this._shallowHistory.get(owner);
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

    const recordedDeep = this._deepHistory.get(owner);
    if (recordedDeep !== undefined && recordedDeep.size > 0) {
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
    for (let i = 0; i < exitingNodes.length; i++) {
      const node = exitingNodes[i]!;
      if (node instanceof CompoundState && node.getHistoryStates().length > 0) {
        const children = node.getChildren();
        for (let c = 0; c < children.length; c++) {
          const child = children[c]!;
          if (this._activeStates.has(child)) {
            this._shallowHistory.set(node, child);
            break;
          }
        }

        const deepAtomics = new Set<AbstractStateNode>();
        const atomics = this.getActiveAtomicStates();
        for (let a = 0; a < atomics.length; a++) {
          const atomic = atomics[a]!;
          if (this._isProperDescendant(atomic, node)) {
            deepAtomics.add(atomic);
          }
        }
        if (deepAtomics.size > 0) {
          this._deepHistory.set(node, deepAtomics);
        }
      }
    }
  }

  private _exitStates(orderedExits: readonly AbstractStateNode[]): void {
    if (orderedExits.length === 0) {
      return;
    }
    this._activeAtomicCache = null;
    for (let i = 0; i < orderedExits.length; i++) {
      const state = orderedExits[i]!;
      if (!this._activeStates.has(state)) {
        continue;
      }
      state._invokeExit(this._callbackContext);

      const store = this._activationStores.get(state);
      if (store !== undefined) {
        this._activationStores.delete(state);
        store.dispose();
      }
      this._activeActivationIds.delete(state);
      this._activeStates.delete(state);

      const signal = this._reactiveActiveFlags.get(state);
      if (signal !== undefined) {
        signal.set(false);
      }

      this._onDidExitState.fire(state);
    }
  }

  private _enterStates(orderedEntries: readonly AbstractStateNode[], plan: EntryPlan): void {
    if (orderedEntries.length === 0) {
      return;
    }
    this._activeAtomicCache = null;
    for (let i = 0; i < orderedEntries.length; i++) {
      const state = orderedEntries[i]!;
      this._activeStates.add(state);
      const activationId = this._nextActivationId++;
      this._activeActivationIds.set(state, activationId);

      const store = new DisposableStore();
      this._activationStores.set(state, store);

      const signal = this._reactiveActiveFlags.get(state);
      if (signal !== undefined) {
        signal.set(true);
      }

      const enterCtx: IStateEnterContext = {
        getIncrementalContext: this._callbackContext.getIncrementalContext,
        isIn: this._callbackContext.isIn,
        raise: this._callbackContext.raise,
        send: this._callbackContext.send,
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

      this._onDidEnterState.fire(state);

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
      const rawDelay =
        typeof record.delayMs === 'function'
          ? record.delayMs(this._callbackContext)
          : record.delayMs;
      if (!Number.isFinite(rawDelay) || rawDelay < 0) {
        throw new StatechartValidationError(
          `Delayed transition on state '${state.getId()}' computed invalid delayMs: ${rawDelay}.`,
        );
      }
      const timerDisposable = this._timerScheduler.schedule(rawDelay, () => {
        if (this._disposed || !this._started) {
          return;
        }
        if (this._activeActivationIds.get(state) !== activationId) {
          return;
        }
        this._externalQueue.push({
          kind: 'delayed',
          state,
          activationId,
          record,
        });
        if (!this._inMacrostep) {
          this._drainExternalQueue();
        }
      });
      store.add(timerDisposable);
    }
  }

  private _recordFinalStateEntry(finalState: FinalState): void {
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
    if (!this._activeStates.has(parent)) {
      return false;
    }
    if (parent instanceof CompoundState) {
      const children = parent.getChildren();
      for (let i = 0; i < children.length; i++) {
        const child = children[i]!;
        if (this._activeStates.has(child)) {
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

    const historyOwners = new Map<HistoryState, CompoundState>();

    const visit = (node: AbstractStateNode, path: readonly AbstractStateNode[]): void => {
      if (this._descriptors.has(node)) {
        throw new StatechartValidationError(
          `Duplicate or cyclic state node '${node.getId()}' detected in statechart hierarchy.`,
        );
      }

      const isAtomic = node instanceof AtomicState || node instanceof FinalState;
      const docOrder = this._allNodesByDocOrder.length;
      this._allNodesByDocOrder.push(node);
      this._descriptors.set(node, {
        node,
        docOrder,
        depth: path.length - 1,
        path,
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
      const transitions = node._getTransitions();
      for (let t = 0; t < transitions.length; t++) {
        const tr = transitions[t]!;
        if (!tr.internal && tr.target !== null) {
          this._validateTransitionTarget(node, tr.target, historyOwners);
        }
      }
      const delayed = node._getDelayedTransitions();
      for (let d = 0; d < delayed.length; d++) {
        this._validateTransitionTarget(node, delayed[d]!.target, historyOwners);
      }
    }
  }

  private _validateTransitionTarget(
    source: AbstractStateNode,
    target: TransitionTarget,
    historyOwners: ReadonlyMap<HistoryState, CompoundState>,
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
    if (!this._activeStates.has(root)) {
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

  private _assertKnownState(state: AbstractStateNode): void {
    if (!this._descriptors.has(state)) {
      throw new StatechartValidationError(
        `State '${state.getId()}' does not belong to this statechart.`,
      );
    }
  }

  private _assertNotDisposed(): void {
    if (this._disposed) {
      throw new Error('Statechart is disposed.');
    }
  }
}
