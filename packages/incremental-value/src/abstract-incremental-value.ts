import { Emitter, type Event } from '@llvkagami/event';
import type { DisposableStore, IDisposable } from '@llvkagami/lifecycle';
import { ArraySet } from './array-set.js';
import { GLOBAL_START_EPOCH, RESET_VALUE } from './constants.js';
import { attach, detach } from './helpers.js';
import { Revision, type IncrementalContext } from './incremental-context.js';
import { Autorun, Reaction } from './reaction.js';
import {
  EqualityComparer,
  type GraphChildNode,
  type GraphEffectNode,
  type GraphParentNode,
  type IIncrementalValue,
  type IIncrementalValueWithDiff,
  type IReader,
  type ValueOptions,
} from './types.js';

type ComputedFactory = <T>(
  context: IncrementalContext,
  compute: (reader: IReader) => T,
  options?: ValueOptions<T>
) => IIncrementalValue<T>;

let createDerivedValue: ComputedFactory | undefined;

/**
 * Registers the `ComputedValue` constructor once at module initialization so `map` and `flatten` on
 * `AbstractIncrementalValue` avoid a circular ES module `extends` dependency.
 *
 * @internal
 */
export function registerComputedFactory(factory: ComputedFactory): void {
  createDerivedValue = factory;
}

function attachDisposable<T extends IDisposable>(
  disposable: T,
  target: DisposableStore | IDisposable[] | undefined
): T {
  if (Array.isArray(target)) {
    target.push(disposable);
  } else if (target !== undefined) {
    target.add(disposable);
  }
  return disposable;
}

/**
 * Lightweight passive effect node attached by {@link AbstractIncrementalValue.keepObserved} to keep
 * upstream liveness hooks and traversal-epoch caches active without forcing eager recomputation on
 * every write.
 */
class KeepAliveObserverNode implements GraphEffectNode, IDisposable {
  public readonly _context: IncrementalContext;
  public readonly _isEffectNode = true as const;
  public _lastTraversedEpoch = GLOBAL_START_EPOCH;
  public readonly _isAttaching = false;
  public _debugAncestorEpochs: Map<GraphParentNode, number> | null = null;
  public readonly _parents: GraphParentNode[];
  public _parentEpochs: number | number[] = GLOBAL_START_EPOCH;

  private readonly _target: GraphParentNode;
  private _isDisposed = false;

  public constructor(target: GraphParentNode) {
    this._context = target._context;
    this._target = target;
    this._parents = [target];
    attach(target, this);
  }

  public getName(): string {
    return `${this._target.getName()}.keepObserved`;
  }

  public isActivelyListening(): boolean {
    return !this._isDisposed;
  }

  public _maybeScheduleEffect(): void {
    // Passive observer: marks upstream `_lastTraversedEpoch` during graph traversal without
    // forcing eager recomputation until a consumer reads the value.
  }

  public dispose(): void {
    if (this._isDisposed) {
      return;
    }
    this._isDisposed = true;
    detach(this._target, this);
    this._parents.length = 0;
  }
}

/**
 * Abstract base class for context-bound stateful incremental values (`WritableValue`,
 * `DisposableWritableValue`, `ComputedValue`, `FromEventValue`, and custom subclasses).
 *
 * Encapsulates internal dependency-graph child sets and context ownership while providing standard
 * implementations of:
 * - {@link read} and {@link readDiff} (delegating to `reader` when defined, or performing an
 *   explicit untracked evaluation when `reader` is `undefined`).
 * - {@link getDiffSince} and {@link getLastChangedRevision} with cross-context validation.
 * - {@link toEvent} and {@link toEventLight} backed by `@llvkagami/event`.
 * - {@link keepObserved}, {@link recomputeInitiallyAndOnChange}, {@link map}, and {@link flatten}
 *   automatically inheriting this value's {@link IncrementalContext}.
 * - Protected {@link _onFirstChildAdded} and {@link _onLastChildRemoved} hooks invoked when active
 *   downstream listeners transition `0 -> 1` and `1 -> 0`.
 */
export abstract class AbstractIncrementalValue<T, TDiff = unknown>
  implements IIncrementalValueWithDiff<T, TDiff>
{
  /**
   * Returns `true` if `value` is an `AbstractIncrementalValue` instance.
   */
  public static is(value: unknown): value is AbstractIncrementalValue<unknown, unknown> {
    return value instanceof AbstractIncrementalValue;
  }

  /** @internal */
  public readonly _context: IncrementalContext;
  /** @internal */
  public readonly _children = new ArraySet<GraphChildNode>();
  /** @internal */
  public readonly _isComputedNode: boolean = false;

  protected constructor(context: IncrementalContext) {
    this._context = context;
  }

  /**
   * Returns the owning {@link IncrementalContext} of this value.
   */
  public getContext(): IncrementalContext {
    return this._context;
  }

  /**
   * Returns an opaque {@link Revision} marking when this value last transitioned to a distinct
   * value.
   */
  public getLastChangedRevision(): Revision {
    return Revision._create(this._context, this._getLastChangedEpoch());
  }

  public abstract getName(): string;

  /** @internal */
  public _getLastChangedEpoch(): number {
    return this._context._epoch;
  }

  /** @internal */
  public abstract _evaluateWithoutCapture(ignoreErrors?: boolean): T;

  /** @internal */
  public _getDiffSinceWithoutCapture(_epoch: number): RESET_VALUE | TDiff[] {
    return RESET_VALUE;
  }

  // NOTE(2026-12-16): `read(reader: IReader | undefined)` intentionally replaces a zero-argument
  // `get()` method. Requiring explicit `undefined` makes every untracked read intentional at the
  // call site while letting tracked helpers pass `reader` straight through without branching.
  public read(reader: IReader | undefined): T {
    if (reader !== undefined) {
      return reader.read(this);
    }
    return this._evaluateWithoutCapture(false);
  }

  public readDiff(reader: IReader): RESET_VALUE | TDiff[] {
    return reader.readDiff(this);
  }

  public getDiffSince(revision: Revision): RESET_VALUE | TDiff[] {
    this._ensureSameRevisionContext(revision);
    return this._getDiffSinceWithoutCapture(revision._epoch);
  }

  public toEvent(store?: DisposableStore): Event<T> {
    let hasBaseline = false;
    let baselineValue: T | undefined;

    const reaction = new Reaction(
      this._context,
      (reader) => {
        let current: T;
        try {
          current = this.read(reader);
        } catch {
          hasBaseline = false;
          baselineValue = undefined;
          return;
        }

        if (!hasBaseline) {
          hasBaseline = true;
          baselineValue = current;
          return;
        }

        if (!this._isEqualForEvent(baselineValue as T, current)) {
          baselineValue = current;
          emitter.fire(current);
        }
      },
      { name: `${this.getName()}.toEvent` }
    );

    const emitter = new Emitter<T>({
      onWillAddFirstListener: () => {
        hasBaseline = false;
        baselineValue = undefined;
        reaction.start({ force: true });
      },
      onDidRemoveLastListener: () => {
        reaction.stop();
        hasBaseline = false;
        baselineValue = undefined;
      },
    });

    if (store !== undefined) {
      store.add(emitter);
      store.add(reaction);
    }

    return emitter.event;
  }

  public toEventLight(): Event<void> {
    return (
      listener: (e: void) => unknown,
      thisArgs?: unknown,
      disposables?: IDisposable[] | DisposableStore
    ): IDisposable => {
      let hasBaseline = false;
      let baselineValue: T | undefined;

      const subscription = new Autorun(
        this._context,
        (reader) => {
          let current: T;
          try {
            current = this.read(reader);
          } catch {
            hasBaseline = false;
            baselineValue = undefined;
            return;
          }

          if (!hasBaseline) {
            hasBaseline = true;
            baselineValue = current;
            return;
          }

          if (!this._isEqualForEvent(baselineValue as T, current)) {
            baselineValue = current;
            listener.call(thisArgs);
          }
        },
        { name: `${this.getName()}.toEventLight` }
      );

      return attachDisposable(subscription, disposables);
    };
  }

  public keepObserved(store?: DisposableStore): IDisposable {
    const observer = new KeepAliveObserverNode(this);
    if (store !== undefined) {
      store.add(observer);
    }
    return observer;
  }

  public recomputeInitiallyAndOnChange(
    store: DisposableStore,
    handleValue?: (value: T) => void
  ): IDisposable {
    return store.add(
      new Autorun(
        this._context,
        (reader) => {
          const value = this.read(reader);
          handleValue?.(value);
        },
        { name: `${this.getName()}.recomputeInitiallyAndOnChange` }
      )
    );
  }

  public map<TOut>(
    project: (value: T) => TOut,
    options?: ValueOptions<TOut>
  ): IIncrementalValue<TOut> {
    if (createDerivedValue === undefined) {
      throw new Error('ComputedValue factory has not been initialized');
    }
    return createDerivedValue(
      this._context,
      (reader) => project(this.read(reader)),
      options ?? { name: `${this.getName()}.mapped` }
    );
  }

  public flatten<TInner>(
    this: AbstractIncrementalValue<IIncrementalValueWithDiff<TInner, any>, any>
  ): IIncrementalValue<TInner> {
    if (createDerivedValue === undefined) {
      throw new Error('ComputedValue factory has not been initialized');
    }
    return createDerivedValue(
      this._context,
      (reader) => this.read(reader).read(reader),
      { name: `${this.getName()}.flattened` }
    );
  }

  /** @internal */
  public _notifyFirstChildAdded(): void {
    this._onFirstChildAdded();
  }

  /** @internal */
  public _notifyLastChildRemoved(): void {
    this._onLastChildRemoved();
  }

  protected _ensureSameRevisionContext(revision: Revision): void {
    if (revision._context !== this._context) {
      throw new Error(
        `Revision belongs to a different IncrementalContext than '${this.getName()}'`
      );
    }
  }

  protected _isEqualForEvent(a: T, b: T): boolean {
    return EqualityComparer.strict(a, b);
  }

  protected _onFirstChildAdded(): void {}

  protected _onLastChildRemoved(): void {}
}

// Compile-time verification that AbstractIncrementalValue satisfies GraphParentNode without
// emitting an @internal interface into public `.d.ts` `implements` clauses.
const _assertGraphParent: GraphParentNode<unknown, unknown> =
  null as unknown as AbstractIncrementalValue<unknown, unknown>;
void _assertGraphParent;
