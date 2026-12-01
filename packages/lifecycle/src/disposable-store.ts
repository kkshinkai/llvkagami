import { dispose, NONE_DISPOSABLE } from './disposable.js';
import type { IDisposable } from './disposable.js';

/**
 * Owns a dynamic set of {@link IDisposable disposables} and disposes all of them together.
 *
 * Prefer `DisposableStore` over a raw `IDisposable[]`:
 * - Deduplicates repeated registrations of the same instance (backed by a `Set`).
 * - Ignores `AbstractDisposable.None` and rejects registering the store on itself.
 * - Supports reusable {@link clear} as well as permanent {@link dispose}.
 * - Disposes all remaining items even when one throws (rethrowing a single error or an `AggregateError`).
 *
 * Ownership caveats:
 * - Adding an item after the store has already been disposed logs a warning (unless
 *   {@link DISABLE_DISPOSED_WARNING} is `true`) and **does not** dispose the added item; ownership stays
 *   with the caller.
 * - For a single replaceable slot (e.g. rebinding a listener when the active document changes), prefer
 *   `MutableDisposable` instead of calling {@link add} repeatedly, which would retain dead handles until
 *   the store itself is disposed.
 * - For a keyed collection of replaceable items (e.g. per-node controllers), prefer `DisposableMap`.
 * - For a readable, iterable `Set` of owned disposables, prefer `DisposableSet`.
 *
 * @example
 * ```ts
 * const store = new DisposableStore();
 * const sub = store.add(emitter.event(handleChange));
 *
 * // Remove and dispose a single entry early without closing the store:
 * store.delete(sub);
 *
 * // Dispose everything and close the store permanently:
 * store.dispose();
 * ```
 */
export class DisposableStore implements IDisposable {
  /**
   * Set to `true` to suppress the `console.warn` emitted when {@link add} is called on a disposed store.
   */
  public static DISABLE_DISPOSED_WARNING = false;

  private readonly _toDispose = new Set<IDisposable>();
  private _isDisposed = false;

  public constructor() {}

  /**
   * Disposes all registered disposables and permanently marks this store as disposed.
   * Subsequent calls are no-ops.
   */
  public dispose(): void {
    if (this._isDisposed) {
      return;
    }

    this._isDisposed = true;
    this.clear();
  }

  /**
   * Returns `true` if this store has been permanently disposed via {@link dispose}.
   */
  public get isDisposed(): boolean {
    return this._isDisposed;
  }

  /**
   * Disposes all currently registered disposables and empties the store while keeping it open for reuse.
   *
   * Even if one or more disposables throw, all remaining disposables still run and the internal set is
   * emptied before rethrowing.
   */
  public clear(): void {
    if (this._toDispose.size === 0) {
      return;
    }

    try {
      dispose(this._toDispose);
    } finally {
      this._toDispose.clear();
    }
  }

  /**
   * Registers `o` for disposal with this store and returns `o`.
   *
   * - Passing a falsy value or `AbstractDisposable.None` is a no-op and returns `o`.
   * - Passing `this` throws an `Error`.
   * - If this store is already disposed, a warning is logged (unless {@link DISABLE_DISPOSED_WARNING} is
   *   `true`) and `o` is **not** added or disposed.
   */
  public add<T extends IDisposable>(o: T): T {
    if (!o || o === NONE_DISPOSABLE) {
      return o;
    }
    if ((o as unknown as DisposableStore) === this) {
      throw new Error('Cannot register a disposable on itself!');
    }

    if (this._isDisposed) {
      if (!DisposableStore.DISABLE_DISPOSED_WARNING) {
        console.warn(
          new Error(
            'Trying to add a disposable to a DisposableStore that has already been disposed of. The added object will be leaked!'
          ).stack
        );
      }
    } else {
      this._toDispose.add(o);
    }

    return o;
  }

  /**
   * Removes `o` from this store and disposes it immediately.
   *
   * Proceeds to dispose `o` even if `o` was not registered in this store. Throws if `o === this`.
   */
  public delete<T extends IDisposable>(o: T): void {
    if (!o) {
      return;
    }
    if ((o as unknown as DisposableStore) === this) {
      throw new Error('Cannot dispose a disposable on itself!');
    }
    this._toDispose.delete(o);
    o.dispose();
  }

  /**
   * Removes `o` from this store **without** disposing it.
   *
   * Use this to transfer ownership of `o` out of the store; the caller becomes responsible for disposing `o`.
   */
  public deleteAndLeak<T extends IDisposable>(o: T): void {
    if (!o) {
      return;
    }
    this._toDispose.delete(o);
  }
}

/**
 * Runs `fn` with a temporary {@link DisposableStore} and guarantees that the store is disposed
 * as soon as `fn` returns or throws.
 *
 * Useful for synchronous local scopes that create short-lived disposables and want deterministic cleanup
 * without relying on `using` syntax.
 *
 * Caveat: Do **not** use `disposeOnReturn` to manage resources that must stay alive across an `await`;
 * the store is disposed synchronously as soon as `fn` returns its `Promise`.
 *
 * @example
 * ```ts
 * const count = disposeOnReturn((store) => {
 *   const handle = store.add(openTemporaryReader());
 *   return handle.countItems();
 * });
 * ```
 */
export function disposeOnReturn<T>(fn: (store: DisposableStore) => T): T {
  const store = new DisposableStore();
  try {
    return fn(store);
  } finally {
    store.dispose();
  }
}
