import { Event } from '@llvkagami/event';
import { AbstractDisposable, type DisposableStore, type IDisposable } from '@llvkagami/lifecycle';
import { AbstractIncrementalValue } from './abstract-incremental-value.js';
import { EMPTY_ARRAY, RESET_VALUE } from './constants.js';
import { getGlobalEpoch } from './transaction.js';

/**
 * Zero-overhead immutable `IIncrementalValue` whose value never changes after construction
 * (modeled after VS Code `ConstObservable`).
 *
 * `onDidChange`, `toEvent`, and `toEventLight` all return `Event.None`, and `keepObserved` returns
 * `AbstractDisposable.None` without allocating reactions or emitters.
 */
export class ConstantValue<T> extends AbstractIncrementalValue<T, never> {
  /** @internal */
  public readonly _isComputedNode = false as const;

  private readonly _value: T;
  private readonly _name: string;
  private readonly _epoch: number;

  public constructor(value: T, name = 'ConstantValue') {
    super();
    this._value = value;
    this._name = name;
    this._epoch = getGlobalEpoch();
  }

  public override get onDidChange(): Event<T> {
    return Event.None;
  }

  public override toEvent(_store?: DisposableStore): Event<T> {
    return Event.None;
  }

  public override toEventLight(): Event<void> {
    return Event.None;
  }

  public override keepObserved(_store?: DisposableStore): IDisposable {
    return AbstractDisposable.None;
  }

  public override recomputeInitiallyAndOnChange(
    _store: DisposableStore,
    handleValue?: (value: T) => void
  ): IDisposable {
    handleValue?.(this._value);
    return AbstractDisposable.None;
  }

  public getName(): string {
    return this._name;
  }

  public get(): T {
    return this._value;
  }

  public getLastChangedEpoch(): number {
    return this._epoch;
  }

  public getDiffSince(epoch: number): RESET_VALUE | never[] {
    return this._getDiffSinceWithoutCapture(epoch);
  }

  /** @internal */
  public _evaluateWithoutCapture(_ignoreErrors?: boolean): T {
    return this._value;
  }

  /** @internal */
  public _getDiffSinceWithoutCapture(epoch: number): RESET_VALUE | never[] {
    if (epoch >= this._epoch) {
      return EMPTY_ARRAY as never[];
    }
    return RESET_VALUE;
  }
}
