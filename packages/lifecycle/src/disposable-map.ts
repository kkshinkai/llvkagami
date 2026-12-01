import { dispose } from './disposable.js';
import type { IDisposable } from './disposable.js';

/**
 * A `Map`-like container that owns the lifecycle of every {@link IDisposable disposable} value it holds.
 *
 * `DisposableMap` is the keyed counterpart to `MutableDisposable`. Use it when a long-lived owner
 * manages a dynamic set of disposable values indexed by key (such as per-node viewport controllers or
 * per-document listener groups).
 *
 * Ownership methods are deliberately explicit—there is no ambiguous `delete()` or `clear()`:
 * - {@link set} disposes any existing value at `key` before storing the new one (unless
 *   `skipDisposeOnOverwrite` is `true`).
 * - {@link deleteAndDispose} removes `key` and disposes its value.
 * - {@link deleteAndLeak} removes `key` and returns its value without disposing it so the caller takes
 *   ownership.
 * - {@link clearAndDisposeAll} disposes all values (aggregating multiple errors) and empties the map
 *   while keeping it reusable.
 * - {@link dispose} marks the map as disposed and calls {@link clearAndDisposeAll}.
 *
 * Caveats:
 * - Calling {@link set} after {@link dispose} logs a `console.warn` and still inserts the value into
 *   the underlying map without disposing it.
 * - Calling {@link set} with the **same** instance already stored under `key` will dispose that instance
 *   first unless `skipDisposeOnOverwrite` is `true`.
 *
 * @example
 * ```ts
 * class ViewportManager extends AbstractDisposable {
 *   private readonly _views = this._register(new DisposableMap<string, IDisposable>());
 *
 *   public mount(id: string, view: IDisposable): void {
 *     // Automatically disposes any existing view registered under `id`.
 *     this._views.set(id, view);
 *   }
 *
 *   public unmount(id: string): void {
 *     this._views.deleteAndDispose(id);
 *   }
 * }
 * ```
 */
export class DisposableMap<K, V extends IDisposable = IDisposable> implements IDisposable {
  private readonly _store: Map<K, V>;
  private _isDisposed = false;

  public constructor(store: Map<K, V> = new Map<K, V>()) {
    this._store = store;
  }

  /**
   * Marks this map as disposed and disposes all stored values.
   */
  public dispose(): void {
    this._isDisposed = true;
    this.clearAndDisposeAll();
  }

  /**
   * Disposes all stored values and empties the map while keeping it open for reuse.
   *
   * All remaining values are still disposed if one throws; multiple errors are thrown as an `AggregateError`.
   */
  public clearAndDisposeAll(): void {
    if (!this._store.size) {
      return;
    }

    try {
      dispose(this._store.values());
    } finally {
      this._store.clear();
    }
  }

  public has(key: K): boolean {
    return this._store.has(key);
  }

  public get size(): number {
    return this._store.size;
  }

  public get(key: K): V | undefined {
    return this._store.get(key);
  }

  /**
   * Associates `value` with `key`.
   *
   * - If this map has already been disposed, logs a leak warning and still stores `value`.
   * - Unless `skipDisposeOnOverwrite` is `true`, any value currently stored at `key` is disposed before
   *   `value` is stored (even if `value` is the same reference).
   */
  public set(key: K, value: V, skipDisposeOnOverwrite = false): void {
    if (this._isDisposed) {
      console.warn(
        new Error(
          'Trying to add a disposable to a DisposableMap that has already been disposed of. The added object will be leaked!'
        ).stack
      );
    }

    if (!skipDisposeOnOverwrite) {
      this._store.get(key)?.dispose();
    }

    this._store.set(key, value);
  }

  /**
   * Disposes the value stored at `key` (if present) and removes `key` from the map.
   */
  public deleteAndDispose(key: K): void {
    this._store.get(key)?.dispose();
    this._store.delete(key);
  }

  /**
   * Removes `key` from the map and returns its value **without** disposing it.
   * Ownership transfers to the caller, who becomes responsible for disposing the returned value.
   */
  public deleteAndLeak(key: K): V | undefined {
    const value = this._store.get(key);
    this._store.delete(key);
    return value;
  }

  public keys(): IterableIterator<K> {
    return this._store.keys();
  }

  public values(): IterableIterator<V> {
    return this._store.values();
  }

  public [Symbol.iterator](): IterableIterator<[K, V]> {
    return this._store[Symbol.iterator]();
  }
}
