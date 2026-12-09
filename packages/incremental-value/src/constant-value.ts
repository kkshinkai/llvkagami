import { Event } from '@llvkagami/event';
import { AbstractDisposable, type DisposableStore, type IDisposable } from '@llvkagami/lifecycle';
import { EMPTY_ARRAY, type RESET_VALUE } from './constants.js';
import type { Revision } from './incremental-context.js';
import type {
  IIncrementalValue,
  IIncrementalValueWithDiff,
  IReader,
  ValueOptions,
} from './types.js';

/**
 * Context-free immutable `IIncrementalValue` whose value never changes after construction
 * (modeled after VS Code `ConstObservable`).
 *
 * Carries no `IncrementalContext` and allocates no dependency-graph `_children` set, so a single
 * `ConstantValue` (for example in a `public static readonly` field) can be read safely across any
 * number of independent `IncrementalContext` instances without creating cross-context edges.
 *
 * `toEvent` and `toEventLight` return `Event.None`, `keepObserved` returns
 * `AbstractDisposable.None`, `map` produces a new `ConstantValue`, and `flatten` unwraps and
 * returns the inner `IIncrementalValue` directly.
 */
export class ConstantValue<T> implements IIncrementalValue<T> {
  /**
   * Returns `true` if `value` is a `ConstantValue` instance.
   */
  public static is(value: unknown): value is ConstantValue<unknown> {
    return value instanceof ConstantValue;
  }

  private readonly _value: T;
  private readonly _name: string;

  public constructor(value: T, name = 'ConstantValue') {
    this._value = value;
    this._name = name;
  }

  public getContext(): undefined {
    return undefined;
  }

  public getName(): string {
    return this._name;
  }

  public get(): T {
    return this._value;
  }

  public read(reader: IReader | undefined): T {
    if (reader !== undefined) {
      return reader.read(this);
    }
    return this._value;
  }

  public readDiff(reader: IReader): RESET_VALUE | never[] {
    return reader.readDiff(this) as RESET_VALUE | never[];
  }

  public getDiffSince(_revision: Revision): RESET_VALUE | never[] {
    return EMPTY_ARRAY as unknown as never[];
  }

  public toEvent(_store?: DisposableStore): Event<T> {
    return Event.None;
  }

  public toEventLight(): Event<void> {
    return Event.None;
  }

  public keepObserved(_store?: DisposableStore): IDisposable {
    return AbstractDisposable.None;
  }

  public recomputeInitiallyAndOnChange(
    _store: DisposableStore,
    handleValue?: (value: T) => void
  ): IDisposable {
    handleValue?.(this._value);
    return AbstractDisposable.None;
  }

  public map<TOut>(project: (value: T) => TOut, options?: ValueOptions<TOut>): ConstantValue<TOut> {
    return new ConstantValue(project(this._value), options?.name ?? `${this._name}.mapped`);
  }

  public flatten<TInner>(
    this: ConstantValue<IIncrementalValueWithDiff<TInner, any>>
  ): IIncrementalValue<TInner> {
    return this._value;
  }
}
