import type { IDisposable } from './disposable.js';

/**
 * Manages the lifecycle of a single replaceable {@link IDisposable disposable} slot.
 *
 * Use `MutableDisposable` when a long-lived owner holds at most one active disposable at a time that
 * changes repeatedly over its lifetime (such as a listener bound to the currently active document,
 * an active interaction tool, or a replaceable timer).
 *
 * Register the `MutableDisposable` once on an `AbstractDisposable` or `DisposableStore`:
 * every reassignment automatically disposes the previous value, and disposing the owner disposes
 * whichever value is currently held without requiring a custom `dispose()` override.
 *
 * Behaviour and caveats:
 * - Assigning to {@link value} after this container has been disposed is a **no-op** (the new value is
 *   **not** stored and **not** disposed).
 * - Assigning the exact same reference (`next === current`) is a **no-op**.
 * - Use {@link clear} to dispose the current value and reset to `undefined` while keeping the slot reusable.
 * - Use {@link clearAndLeak} to detach and return the current value without disposing it (transferring
 *   ownership to the caller).
 *
 * @example
 * ```ts
 * class Inspector extends AbstractDisposable {
 *   private readonly _docListener = this._register(new MutableDisposable());
 *
 *   public bindDocument(doc?: { onDidChange(fn: () => void): IDisposable }): void {
 *     // Disposes the previous listener automatically when switching or clearing.
 *     this._docListener.value = doc ? doc.onDidChange(() => this.render()) : undefined;
 *   }
 *
 *   private render(): void {}
 * }
 * ```
 */
export class MutableDisposable<T extends IDisposable = IDisposable> implements IDisposable {
  private _value?: T;
  private _isDisposed = false;

  public constructor() {}

  /**
   * Gets the currently held disposable, or `undefined` if the slot is empty or disposed.
   */
  public get value(): T | undefined {
    return this._isDisposed ? undefined : this._value;
  }

  /**
   * Replaces the held disposable.
   *
   * - No-op if this container has already been disposed.
   * - No-op if `value === this._value`.
   * - Otherwise disposes the previously held value (if any) and stores `value`.
   */
  public set value(value: T | undefined) {
    if (this._isDisposed || value === this._value) {
      return;
    }

    this._value?.dispose();
    this._value = value;
  }

  /**
   * Disposes the currently held value (if any) and resets the slot to `undefined`.
   * The slot remains open and reusable afterward.
   */
  public clear(): void {
    this.value = undefined;
  }

  /**
   * Permanently marks this container as disposed, disposes the currently held value (if any),
   * and clears the reference.
   */
  public dispose(): void {
    this._isDisposed = true;
    this._value?.dispose();
    this._value = undefined;
  }

  /**
   * Clears the slot and returns the previously held value **without** disposing it.
   * Ownership transfers to the caller, who becomes responsible for disposing the returned value.
   */
  public clearAndLeak(): T | undefined {
    const oldValue = this._value;
    this._value = undefined;
    return oldValue;
  }
}
