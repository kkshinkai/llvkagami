import { Event } from '@llvkagami/event';
import { DisposableStore, type IDisposable } from '@llvkagami/lifecycle';
import { CaptureSession } from './capture.js';
import { EMPTY_ARRAY, GLOBAL_START_EPOCH, RESET_VALUE } from './constants.js';
import { attach, detach, haveParentsChanged, isGraphParentNode } from './helpers.js';
import type { IncrementalContext } from './incremental-context.js';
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
 * Capture tracker specialized for {@link Autorun} and {@link Reaction} runs, providing lazy
 * per-run `DisposableStore` instances and synchronous self-disposal.
 */
class ReactionCaptureSession extends CaptureSession implements IReactionReader {
  private readonly _reaction: AbstractReaction<any>;
  private readonly _reactionBaselineEpoch: number;

  public constructor(reaction: AbstractReaction<any>, baselineEpoch: number) {
    super(reaction, baselineEpoch);
    this._reaction = reaction;
    this._reactionBaselineEpoch = baselineEpoch;
  }

  public override read<T>(value: IIncrementalValueWithDiff<T, any>): T {
    this._ensureValid();
    if (this._reaction.isDisposed()) {
      if (isGraphParentNode<T, any>(value)) {
        this._ensureSameContext(value);
      }
      return value.read(undefined);
    }
    return super.read(value);
  }

  public override readDiff<T, TDiff>(
    value: IIncrementalValueWithDiff<T, TDiff>
  ): RESET_VALUE | TDiff[] {
    this._ensureValid();
    if (this._reaction.isDisposed()) {
      if (!isGraphParentNode<T, TDiff>(value)) {
        return this._reactionBaselineEpoch === GLOBAL_START_EPOCH
          ? RESET_VALUE
          : (EMPTY_ARRAY as unknown as TDiff[]);
      }
      this._ensureSameContext(value);
      value._evaluateWithoutCapture(true);
      return value._getDiffSinceWithoutCapture(this._reactionBaselineEpoch);
    }
    return super.readDiff(value);
  }

  public override hasChanged(value: IIncrementalValueWithDiff<any, any>): boolean {
    this._ensureValid();
    if (this._reaction.isDisposed()) {
      if (!isGraphParentNode(value)) {
        return this._reactionBaselineEpoch === GLOBAL_START_EPOCH;
      }
      this._ensureSameContext(value);
      value._evaluateWithoutCapture(true);
      return this._reactionBaselineEpoch < value._getLastChangedEpoch();
    }
    return super.hasChanged(value);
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
 * `IScheduler` adapter that defers reaction execution until the next firing of an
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
 * const sub = new Autorun(context, (reader) => render(model.readZoom(reader)), { scheduler });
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
 * Shared monomorphic base class for reactive side-effect nodes ({@link Autorun} and
 * {@link Reaction}).
 */
export abstract class AbstractReaction<TResult = void> implements IDisposable {
  /** @internal */
  public readonly _context: IncrementalContext;
  /** @internal */
  public readonly _isEffectNode = true as const;
  /** @internal */
  public _lastTraversedEpoch = GLOBAL_START_EPOCH;
  /** @internal */
  public _isAttaching = false;
  /** @internal */
  public _debugAncestorEpochs: Map<GraphParentNode, number> | null = null;
  /** @internal */
  public _parentEpochs: number | number[] = GLOBAL_START_EPOCH;
  /** @internal */
  public readonly _parents: GraphParentNode[] = [];

  private readonly _name: string;
  private readonly _runEffect: (reader: IReactionReader) => TResult;
  private readonly _scheduler: IScheduler | undefined;
  private readonly _boundMaybeExecute: () => void;

  private _isActivelyListening = false;
  private _isDisposed = false;
  private _lastReactedEpoch = GLOBAL_START_EPOCH;
  private _scheduleCount = 0;
  private _executeDepth = 0;
  private _wasScheduledWhileExecuting = false;
  private _store: DisposableStore | undefined = undefined;
  private _delayedStore: DisposableStore | undefined = undefined;

  protected constructor(
    context: IncrementalContext,
    effect: (reader: IReactionReader) => TResult,
    defaultName: string,
    options?: ReactionOptions
  ) {
    this._context = context;
    this._name = options?.name || effect.name || defaultName;
    this._runEffect = effect;
    this._scheduler = options?.scheduler;
    this._boundMaybeExecute = () => this._maybeExecute();
  }

  /**
   * Returns the {@link IncrementalContext} to which this effect belongs.
   */
  public getContext(): IncrementalContext {
    return this._context;
  }

  /**
   * Diagnostic name of this effect.
   */
  public getName(): string {
    return this._name;
  }

  /**
   * Returns `true` if {@link dispose} has been called.
   */
  public isDisposed(): boolean {
    return this._isDisposed;
  }

  /**
   * Permanently detaches this effect from all captured parents and disposes any active per-run
   * `DisposableStore` instances.
   */
  public dispose(): void {
    if (this._isDisposed) {
      return;
    }
    this._isDisposed = true;
    this._detach();

    if (this._executeDepth === 0) {
      this._clearParentsAndStores();
    }
  }

  /** @internal */
  public isActivelyListening(): boolean {
    return this._isActivelyListening;
  }

  /** @internal */
  public _maybeScheduleEffect(): void {
    if (!this._isActivelyListening) {
      return;
    }
    const currentEpoch = this._context._epoch;
    if (this._lastReactedEpoch === currentEpoch) {
      return;
    }

    if (
      (this._lastReactedEpoch !== GLOBAL_START_EPOCH || this._parents.length > 0) &&
      !haveParentsChanged(this)
    ) {
      this._lastReactedEpoch = currentEpoch;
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

  protected _getScheduleCount(): number {
    return this._scheduleCount;
  }

  protected _start(options?: StartReactionOptions): void {
    if (this._isDisposed) {
      return;
    }
    const force = options?.force ?? false;
    this._attach();
    if (force) {
      this._scheduleEffect();
    } else {
      this._maybeScheduleEffect();
    }
  }

  protected _attach(): void {
    if (this._isDisposed) {
      return;
    }
    this._isActivelyListening = true;
    const n = this._parents.length;
    if (n === 0) {
      return;
    }
    const wasAttaching = this._isAttaching;
    this._isAttaching = true;
    try {
      for (let i = 0; i < n && i < this._parents.length && this._isActivelyListening; i++) {
        const parent = this._parents[i];
        // Refreshing a stale computed parent can trigger a nested run of this effect; `_isAttaching`
        // forces nested captures to attach even matching prefix slots during this loop.
        parent._evaluateWithoutCapture(true);
        if (this._isActivelyListening && this._parents[i] === parent) {
          attach(parent, this);
        }
      }
    } finally {
      this._isAttaching = wasAttaching;
    }
  }

  protected _detach(): void {
    this._isActivelyListening = false;
    for (let i = 0, n = this._parents.length; i < n; i++) {
      detach(this._parents[i], this);
    }
  }

  protected _execute(): TResult {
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
        this._lastReactedEpoch = this._context._epoch;
        break;
      }
      result = this._executeOnce();
    }

    return result;
  }

  private _maybeExecute(): void {
    if (!this._isActivelyListening) {
      return;
    }
    if (this._executeDepth > 0) {
      this._wasScheduledWhileExecuting = true;
      return;
    }
    this._execute();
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

    const session = new ReactionCaptureSession(this, this._lastReactedEpoch);
    try {
      const currentEpoch = this._context._epoch;
      const result = this._runEffect(session);
      this._lastReactedEpoch = currentEpoch;
      return result;
    } finally {
      session.finish();
      if (delayedStore !== undefined) {
        delayedStore.dispose();
      }
      this._executeDepth--;
      if (this._isDisposed && this._executeDepth === 0) {
        this._detach();
        this._clearParentsAndStores();
      }
    }
  }

  private _clearParentsAndStores(): void {
    this._parents.length = 0;
    if (typeof this._parentEpochs === 'number') {
      this._parentEpochs = GLOBAL_START_EPOCH;
    } else {
      this._parentEpochs.length = 0;
    }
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

/**
 * Disposable reactive side-effect subscription that attaches and schedules its initial run
 * immediately upon construction, re-running whenever any value read via `reader` changes until
 * {@link dispose} is called.
 *
 * Exposes only `IDisposable` lifecycle management (`dispose()`, `isDisposed()`, `getName()`,
 * `getContext()`). Use {@link Reaction} when explicit `start()` / `stop()` pause-and-resume control
 * is needed.
 *
 * @example
 * ```ts
 * const context = new IncrementalContext();
 * const count = new WritableValue(context, 0);
 * const sub = new Autorun(context, (reader) => {
 *   console.log('Count is now', count.read(reader));
 * });
 * count.set(1);
 * sub.dispose();
 * ```
 */
export class Autorun extends AbstractReaction<void> {
  public constructor(
    context: IncrementalContext,
    effect: (reader: IReactionReader) => void,
    options?: ReactionOptions
  ) {
    super(context, effect, 'Autorun', options);
    this._attach();
    this._scheduleEffect();
  }
}

/**
 * Controllable reactive side-effect node that starts dormant and can be started, paused, and
 * resumed repeatedly via {@link start} and {@link stop} until permanently disposed via
 * {@link dispose}.
 *
 * Calling {@link start} after {@link stop} avoids redundant re-execution when no captured parent
 * changed while stopped (unless `{ force: true }` is passed). Low-level view integrations may also
 * separate dependency capture ({@link execute}) from subscription management ({@link attach} /
 * {@link detach}).
 *
 * @example
 * ```ts
 * const sync = new Reaction(context, (reader) => {
 *   render(model.readPhysicalScale(reader));
 * });
 * sync.start();
 * sync.stop();
 * sync.dispose();
 * ```
 */
export class Reaction<TResult = void> extends AbstractReaction<TResult> {
  public constructor(
    context: IncrementalContext,
    effect: (reader: IReactionReader) => TResult,
    options?: ReactionOptions
  ) {
    super(context, effect, 'Reaction', options);
  }

  /**
   * Returns `true` when this reaction is attached and actively listening to its captured parents.
   */
  public override isActivelyListening(): boolean {
    return super.isActivelyListening();
  }

  /**
   * Returns the total number of times this reaction has been scheduled.
   */
  public getScheduleCount(): number {
    return this._getScheduleCount();
  }

  /**
   * Attaches this reaction to its parents and schedules execution if it has never run, if any
   * captured parent changed while stopped, or if `options?.force` is `true`.
   */
  public start(options?: StartReactionOptions): void {
    this._start(options);
  }

  /**
   * Detaches this reaction from its parents without disposing per-run stores, allowing a later
   * {@link start} call to resume without redundant re-execution when nothing changed.
   */
  public stop(): void {
    this._detach();
  }

  /**
   * Marks this reaction as actively listening and refreshes + attaches all previously captured
   * parents without immediately executing the reaction body.
   */
  public attach(): void {
    this._attach();
  }

  /**
   * Stops actively listening and detaches from all currently captured parents.
   */
  public detach(): void {
    this._detach();
  }

  /**
   * Immediately executes the reaction body once (capturing fresh dependencies) and settles any
   * synchronous self-invalidating writes sequentially afterwards.
   */
  public execute(): TResult {
    return this._execute();
  }
}

const _assertReactionEffect: GraphEffectNode = null as unknown as AbstractReaction<unknown>;
void _assertReactionEffect;
