import { Emitter, type Event } from '@llvkagami/event';
import {
  toDisposable,
  type DisposableStore,
  type IDisposable,
} from '@llvkagami/lifecycle';
import { ArraySet } from './array-set.js';
import type { RESET_VALUE } from './constants.js';
import { equals } from './helpers.js';
import { Reaction } from './reaction.js';
import type {
  GraphChildNode,
  GraphParentNode,
  IIncrementalValue,
  IIncrementalValueWithDiff,
  IReader,
  ValueOptions,
} from './types.js';

type ComputedFactory = <T>(
  compute: (reader: IReader) => T,
  options?: ValueOptions<T>
) => IIncrementalValue<T>;

let createDerivedValue: ComputedFactory | undefined;

/**
 * Registers the `ComputedValue` constructor so `map` and `flatten` on `AbstractIncrementalValue`
 * avoid a circular ES module `extends` dependency.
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
 * Abstract base class for all incremental value implementations (`WritableValue`,
 * `DisposableWritableValue`, `ComputedValue`, `ConstantValue`, `FromEventValue`, and custom
 * subclasses).
 *
 * Encapsulates internal dependency-graph child sets while providing standard implementations of:
 * - {@link read} and {@link readDiffSince} (delegating to `reader` when defined, or untracked
 *   `get()` / `getDiffSince()` when `undefined`).
 * - {@link onDidChange}, {@link toEvent}, and {@link toEventLight} backed by `@llvkagami/event`.
 * - {@link keepObserved}, {@link recomputeInitiallyAndOnChange}, {@link map}, and {@link flatten}.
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
  public readonly _children = new ArraySet<GraphChildNode>();
  /** @internal */
  public abstract readonly _isComputedNode: boolean;

  private _onDidChangeEvent: Event<T> | undefined = undefined;

  public get onDidChange(): Event<T> {
    this._onDidChangeEvent ??= this.toEvent();
    return this._onDidChangeEvent;
  }

  public abstract getName(): string;
  public abstract get(): T;
  public abstract getLastChangedEpoch(): number;
  public abstract getDiffSince(epoch: number): RESET_VALUE | TDiff[];

  /** @internal */
  public abstract _evaluateWithoutCapture(ignoreErrors?: boolean): T;
  /** @internal */
  public abstract _getDiffSinceWithoutCapture(epoch: number): RESET_VALUE | TDiff[];

  public read(reader: IReader | undefined): T {
    if (reader !== undefined) {
      return reader.read(this);
    }
    return this.get();
  }

  public readDiffSince(reader: IReader | undefined, epoch: number): RESET_VALUE | TDiff[] {
    if (reader !== undefined) {
      return reader.readDiffSince(this, epoch);
    }
    return this.getDiffSince(epoch);
  }

  public toEvent(store?: DisposableStore): Event<T> {
    let hasBaseline = false;
    let baselineValue: T | undefined;

    const reaction = new Reaction(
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
      { name: () => `${this.getName()}.toEvent` }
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

      const reaction = Reaction.autorun(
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
        { name: () => `${this.getName()}.toEventLight` }
      );

      return attachDisposable(reaction, disposables);
    };
  }

  public keepObserved(store?: DisposableStore): IDisposable {
    const reaction = new Reaction(
      (reader) => {
        try {
          this.read(reader);
        } catch {
          // Keep the dependency edge attached even across error states.
        }
      },
      { name: () => `${this.getName()}.keepObserved` }
    );
    reaction.start({ force: true });
    const registration = toDisposable(() => reaction.dispose());
    if (store !== undefined) {
      store.add(registration);
    }
    return registration;
  }

  public recomputeInitiallyAndOnChange(
    store: DisposableStore,
    handleValue?: (value: T) => void
  ): IDisposable {
    return Reaction.autorun(
      (reader) => {
        const value = this.read(reader);
        handleValue?.(value);
      },
      {
        name: () => `${this.getName()}.recomputeInitiallyAndOnChange`,
        store,
      }
    );
  }

  public map<TOut>(
    project: (value: T, reader: IReader) => TOut,
    options?: ValueOptions<TOut>
  ): IIncrementalValue<TOut> {
    if (createDerivedValue === undefined) {
      throw new Error('ComputedValue factory has not been initialized');
    }
    return createDerivedValue(
      (reader) => project(this.read(reader), reader),
      options ?? { name: () => `${this.getName()}.mapped` }
    );
  }

  public flatten<TInner>(
    this: IIncrementalValueWithDiff<IIncrementalValueWithDiff<TInner, any>, any>
  ): IIncrementalValue<TInner> {
    if (createDerivedValue === undefined) {
      throw new Error('ComputedValue factory has not been initialized');
    }
    return createDerivedValue(
      (reader) => this.read(reader).read(reader),
      { name: () => `${this.getName()}.flattened` }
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

  protected _isEqualForEvent(a: T, b: T): boolean {
    return equals(a, b);
  }

  protected _onFirstChildAdded(): void {}

  protected _onLastChildRemoved(): void {}
}

// Compile-time verification that AbstractIncrementalValue satisfies GraphParentNode without
// emitting an @internal interface into public `.d.ts` `implements` clauses.
const _assertGraphParent: GraphParentNode<unknown, unknown> =
  null as unknown as AbstractIncrementalValue<unknown, unknown>;
void _assertGraphParent;
