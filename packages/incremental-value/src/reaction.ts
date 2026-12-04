import { Emitter, Event } from '@llvkagami/event';
import { DisposableStore, type IDisposable } from '@llvkagami/lifecycle';
import { ArraySet } from './array-set.js';
import { CaptureSession } from './capture.js';
import { GLOBAL_START_EPOCH } from './constants.js';
import { DebugNameData } from './debug-name.js';
import { attach, detach, haveParentsChanged } from './helpers.js';
import { getGlobalEpoch } from './transaction.js';
import type {
  GraphEffectNode,
  GraphParentNode,
  IIncrementalValueWithDiff,
  IReactionReader,
  IScheduler,
  ReactionOptions,
  StartReactionOptions,
} from './types.js';

/**
 * Capture session specialized for {@link Reaction} runs, providing lazy per-run
 * `DisposableStore` instances and synchronous self-disposal.
 */
class ReactionCaptureSession extends CaptureSession implements IReactionReader {
  private readonly _reaction: Reaction<any>;

  public constructor(reaction: Reaction<any>) {
    super(reaction);
    this._reaction = reaction;
  }

  public override read<T>(value: IIncrementalValueWithDiff<T, any>): T {
    this._ensureValid();
    if (this._reaction.isDisposed()) {
      return value.get();
    }
    return super.read(value);
  }

  public getStore(): DisposableStore {
    this._ensureValid();
    return this._reaction._getOrCreateStore();
  }

  public getDelayedStore(): DisposableStore {
    this._ensureValid();
    return this._reaction._getOrCreateDelayedStore();
  }

  public disposeReaction(): void {
    this._ensureValid();
    this._reaction.dispose();
  }
}

/**
 * `IScheduler` adapter that defers reaction execution until the next firing of a
 * `@llvkagami/event` `Event` via `Event.once`.
 *
 * Pair with an `Emitter<void>`, `MicrotaskEmitter<void>`, or `DebounceEmitter<void>` to batch
 * multiple upstream changes into a single frame or microtask turn without hand-rolling callback
 * queues.
 *
 * @example
 * ```ts
 * const frameEmitter = new Emitter<void>();
 * const scheduler = new EventScheduler(frameEmitter.event);
 * const reaction = Reaction.autorun((reader) => render(model.getZoom(reader)), { scheduler });
 * ```
 */
export class EventScheduler implements IScheduler, IDisposable {
  private readonly _event: Event<unknown>;
  private readonly _subscriptions = new DisposableStore();
  private readonly _pending = new WeakSet<() => void>();

  public constructor(event: Event<unknown>) {
    this._event = event;
  }

  public schedule(execute: () => void): void {
    if (this._subscriptions.isDisposed || this._pending.has(execute)) {
      return;
    }
    this._pending.add(execute);
    const sub = Event.once(this._event)(() => {
      this._pending.delete(execute);
      this._subscriptions.deleteAndLeak(sub);
      execute();
    });
    this._subscriptions.add(sub);
  }

  public dispose(): void {
    this._subscriptions.dispose();
  }
}

/**
 * Reactive side-effect observer node in the incremental dependency graph.
 *
 * Unifies three usage modes on one class:
 * 1. **Immediate disposable subscription (`Reaction.autorun`)**: attaches and schedules the first
 *    run immediately, re-running whenever any dependency read via `reader` changes, until
 *    `dispose()` is called.
 * 2. **Start/stop controller (`new Reaction` + `start()` / `stop()`)**: pauses and resumes
 *    listening repeatedly without re-running on `start()` unless a dependency actually changed
 *    while stopped (or `{ force: true }` is passed).
 * 3. **Manual execution split (`new Reaction` + `attach()` / `detach()` / `execute()`)**: separates
 *    dependency capture (`execute()`) from graph subscription (`attach()`), e.g. for external view
 *    integrations that evaluate during render and subscribe on mount.
 *
 * Reentrancy and disposal guarantees:
 * - One transaction or diamond update triggers at most one run of a `Reaction`.
 * - Writes performed inside an executing `Reaction` never re-enter `execute()` recursively; they
 *   settle sequentially after the current run finishes (throwing after 1000 non-quiescing passes).
 * - Disposing a `Reaction` permanently detaches it from all parents and disposes any items added
 *   to `reader.getStore()`, `reader.getDelayedStore()`, or `onDidSchedule`.
 *
 * @example
 * ```ts
 * const count = new WritableValue(0);
 * const sub = Reaction.autorun((reader) => {
 *   console.log('Count is now', count.read(reader));
 * });
 * count.set(1);
 * sub.dispose();
 * ```
 */
export class Reaction<TResult = void> implements IDisposable {
  /**
   * Creates, attaches, and schedules a `Reaction` immediately.
   *
   * If `options?.store` is provided, registers the returned `Reaction` into that `DisposableStore`.
   */
  public static autorun(
    effect: (reader: IReactionReader, lastReactedEpoch: number) => void,
    options?: ReactionOptions
  ): Reaction<void> {
    const reaction = new Reaction<void>(effect, options);
    reaction.attach();
    reaction._scheduleEffect();
    return reaction;
  }

  /** @internal */
  public readonly _isEffectNode = true as const;
  /** @internal */
  public _lastTraversedEpoch = GLOBAL_START_EPOCH;
  /** @internal */
  public _debugAncestorEpochs: Map<GraphParentNode, number> | null = null;
  /** @internal */
  public readonly _parentSet = new ArraySet<GraphParentNode>();
  /** @internal */
  public readonly _parentEpochs: number[] = [];
  /** @internal */
  public readonly _parents: GraphParentNode[] = [];

  private readonly _debugNameData: DebugNameData;
  private readonly _runEffect: (reader: IReactionReader, lastReactedEpoch: number) => TResult;
  private readonly _scheduler: IScheduler | undefined;
  private _isActivelyListening = false;
  private _isDisposed = false;
  private _lastReactedEpoch = GLOBAL_START_EPOCH;
  private _scheduleCount = 0;
  private _executeDepth = 0;
  private _wasScheduledWhileExecuting = false;
  private _store: DisposableStore | undefined = undefined;
  private _delayedStore: DisposableStore | undefined = undefined;
  private _onDidScheduleEmitter: Emitter<void> | undefined = undefined;
  private readonly _boundMaybeExecute: () => void;

  public constructor(
    effect: (reader: IReactionReader, lastReactedEpoch: number) => TResult,
    options?: ReactionOptions
  ) {
    this._debugNameData = new DebugNameData(options?.owner, options?.name, effect);
    this._runEffect = effect;
    this._scheduler = options?.scheduler;
    this._boundMaybeExecute = () => this._maybeExecute();
    if (options?.store) {
      options.store.add(this);
    }
  }

  /**
   * Event fired each time upstream dependency changes schedule this reaction.
   *
   * Lazily allocates its backing `Emitter<void>` on first access and disposes it when this
   * `Reaction` is disposed.
   */
  public get onDidSchedule(): Event<void> {
    if (this._isDisposed) {
      return Event.None;
    }
    this._onDidScheduleEmitter ??= new Emitter<void>();
    return this._onDidScheduleEmitter.event;
  }

  /**
   * Diagnostic name of this reaction.
   */
  public getName(): string {
    return this._debugNameData.getName(this, 'Reaction');
  }

  /**
   * Returns `true` when this reaction is attached and actively listening to its captured parents.
   */
  public isActivelyListening(): boolean {
    return this._isActivelyListening;
  }

  /**
   * Returns the total number of times this reaction has been scheduled.
   */
  public getScheduleCount(): number {
    return this._scheduleCount;
  }

  /**
   * Returns `true` if {@link dispose} has been called.
   */
  public isDisposed(): boolean {
    return this._isDisposed;
  }

  /**
   * Attaches this reaction to its parents and schedules execution if it has never run, if any
   * captured parent changed while stopped, or if `options?.force` is `true`.
   */
  public start(options?: StartReactionOptions): void {
    if (this._isDisposed) {
      return;
    }
    const force = options?.force ?? false;
    this.attach();
    if (force) {
      this._scheduleEffect();
    } else {
      this._maybeScheduleEffect();
    }
  }

  /**
   * Detaches this reaction from its parents without disposing per-run stores, allowing a later
   * {@link start} call to resume without redundant re-execution when nothing changed.
   */
  public stop(): void {
    this.detach();
  }

  /**
   * Marks this reaction as actively listening and refreshes + attaches all previously captured
   * parents without immediately executing the reaction body.
   */
  public attach(): void {
    if (this._isDisposed) {
      return;
    }
    this._isActivelyListening = true;
    for (let i = 0, n = this._parents.length; i < n; i++) {
      const parent = this._parents[i];
      parent._evaluateWithoutCapture(true);
      attach(parent, this);
    }
  }

  /**
   * Stops actively listening and detaches from all currently captured parents.
   */
  public detach(): void {
    this._isActivelyListening = false;
    for (let i = 0, n = this._parents.length; i < n; i++) {
      detach(this._parents[i], this);
    }
  }

  /**
   * Immediately executes the reaction body once (capturing fresh dependencies) and settles any
   * synchronous self-invalidating writes sequentially afterwards.
   */
  public execute(): TResult {
    if (this._executeDepth > 0) {
      return this._executeOnce();
    }

    this._wasScheduledWhileExecuting = false;
    let result = this._executeOnce();

    for (let depth = 0; this._wasScheduledWhileExecuting; depth++) {
      this._wasScheduledWhileExecuting = false;
      if (depth >= 1000) {
        throw new Error('Reaction update depth limit exceeded');
      }
      if (!this._isActivelyListening) {
        break;
      }
      if (!haveParentsChanged(this)) {
        this._lastReactedEpoch = getGlobalEpoch();
        break;
      }
      result = this._executeOnce();
    }

    return result;
  }

  /**
   * Permanently detaches this reaction, disposes any active per-run `DisposableStore`s and
   * `onDidSchedule` listeners, and makes subsequent `start` / `attach` calls no-ops.
   */
  public dispose(): void {
    if (this._isDisposed) {
      return;
    }
    this._isDisposed = true;
    this.detach();

    if (this._executeDepth === 0) {
      this._clearParentsAndStores();
    }

    if (this._onDidScheduleEmitter !== undefined) {
      this._onDidScheduleEmitter.dispose();
      this._onDidScheduleEmitter = undefined;
    }
  }

  /** @internal */
  public _maybeScheduleEffect(): void {
    if (!this._isActivelyListening) {
      return;
    }
    const globalEpoch = getGlobalEpoch();
    if (this._lastReactedEpoch === globalEpoch) {
      return;
    }

    if (
      (this._lastReactedEpoch !== GLOBAL_START_EPOCH || this._parents.length > 0) &&
      !haveParentsChanged(this)
    ) {
      this._lastReactedEpoch = globalEpoch;
      return;
    }

    this._scheduleEffect();
  }

  /** @internal */
  public _scheduleEffect(): void {
    if (this._isDisposed) {
      return;
    }
    this._scheduleCount++;
    this._onDidScheduleEmitter?.fire();
    if (this._scheduler !== undefined) {
      this._scheduler.schedule(this._boundMaybeExecute);
    } else {
      this._maybeExecute();
    }
  }

  /** @internal */
  public _getOrCreateStore(): DisposableStore {
    if (this._isDisposed) {
      throw new Error('Cannot access reaction store after reaction is disposed');
    }
    this._store ??= new DisposableStore();
    return this._store;
  }

  /** @internal */
  public _getOrCreateDelayedStore(): DisposableStore {
    if (this._isDisposed) {
      throw new Error('Cannot access delayed reaction store after reaction is disposed');
    }
    this._delayedStore ??= new DisposableStore();
    return this._delayedStore;
  }

  private _maybeExecute(): void {
    if (!this._isActivelyListening) {
      return;
    }
    if (this._executeDepth > 0) {
      this._wasScheduledWhileExecuting = true;
      return;
    }
    this.execute();
  }

  private _executeOnce(): TResult {
    this._executeDepth++;
    const delayedStore = this._delayedStore;
    if (delayedStore !== undefined) {
      this._delayedStore = undefined;
    }
    if (this._store !== undefined) {
      this._store.dispose();
      this._store = undefined;
    }

    const session = new ReactionCaptureSession(this);
    try {
      const currentEpoch = getGlobalEpoch();
      const result = this._runEffect(session, this._lastReactedEpoch);
      this._lastReactedEpoch = currentEpoch;
      return result;
    } finally {
      session.finish();
      if (delayedStore !== undefined) {
        delayedStore.dispose();
      }
      this._executeDepth--;
      if (this._isDisposed && this._executeDepth === 0) {
        this.detach();
        this._clearParentsAndStores();
      }
    }
  }

  private _clearParentsAndStores(): void {
    this._parents.length = 0;
    this._parentEpochs.length = 0;
    this._parentSet.clear();
    if (this._store !== undefined) {
      this._store.dispose();
      this._store = undefined;
    }
    if (this._delayedStore !== undefined) {
      this._delayedStore.dispose();
      this._delayedStore = undefined;
    }
  }
}

const _assertReactionEffect: GraphEffectNode = null as unknown as Reaction<unknown>;
void _assertReactionEffect;
