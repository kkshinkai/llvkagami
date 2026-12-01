import { dispose } from './disposable.js';
import type { IDisposable } from './disposable.js';

/**
 * A `Set`-like container that owns the lifecycle of every {@link IDisposable disposable} value it holds.
 *
 * Compared with `DisposableStore`:
 * - `DisposableSet` exposes collection queries ({@link has}, {@link size}, {@link values}, and iteration).
 * - {@link deleteAndDispose} only disposes `value` when `value` was actually present in the set (whereas
 *   `DisposableStore.delete` disposes the argument even if it was never registered).
 * - Like `DisposableMap`, removal methods are explicitly named {@link deleteAndDispose},
 *   {@link deleteAndLeak}, and {@link clearAndDisposeAll} so ownership transitions remain visible at call sites.
 *
 * Caveats:
 * - Calling {@link add} after {@link dispose} logs a `console.warn` and still inserts `value` into the
 *   underlying set without disposing it.
 *
 * @example
 * ```ts
 * class ConnectionPool extends AbstractDisposable {
 *   private readonly _active = this._register(new DisposableSet<IDisposable>());
 *
 *   public track(conn: IDisposable): void {
 *     this._active.add(conn);
 *   }
 *
 *   public close(conn: IDisposable): void {
 *     this._active.deleteAndDispose(conn);
 *   }
 * }
 * ```
 */
export class DisposableSet<V extends IDisposable = IDisposable> implements IDisposable {
  private readonly _store: Set<V>;
  private _isDisposed = false;

  public constructor(store: Set<V> = new Set<V>()) {
    this._store = store;
  }

  /**
   * Marks this set as disposed and disposes all stored values.
   */
  public dispose(): void {
    this._isDisposed = true;
    this.clearAndDisposeAll();
  }

  /**
   * Disposes all stored values and empties the set while keeping it open for reuse.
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

  public has(value: V): boolean {
    return this._store.has(value);
  }

  public get size(): number {
    return this._store.size;
  }

  /**
   * Adds `value` to the set.
   *
   * If this set has already been disposed, logs a leak warning and still inserts `value` without disposing it.
   */
  public add(value: V): void {
    if (this._isDisposed) {
      console.warn(
        new Error(
          'Trying to add a disposable to a DisposableSet that has already been disposed of. The added object will be leaked!'
        ).stack
      );
    }

    this._store.add(value);
  }

  /**
   * Removes `value` from the set and disposes it **only if** it was present in the set.
   */
  public deleteAndDispose(value: V): void {
    if (this._store.delete(value)) {
      value.dispose();
    }
  }

  /**
   * Removes `value` from the set and returns it **without** disposing it (or `undefined` if not present).
   * Ownership transfers to the caller, who becomes responsible for disposing the returned value.
   */
  public deleteAndLeak(value: V): V | undefined {
    if (this._store.delete(value)) {
      return value;
    }
    return undefined;
  }

  public values(): IterableIterator<V> {
    return this._store.values();
  }

  public [Symbol.iterator](): IterableIterator<V> {
    return this._store[Symbol.iterator]();
  }
}
