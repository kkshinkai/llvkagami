import { toDisposable } from './disposable.js';
import type { IDisposable } from './disposable.js';
import type { DisposableStore } from './disposable-store.js';

/**
 * Invokes `then` when `promise` resolves, unless the returned {@link IDisposable} has been disposed first.
 *
 * Register the returned handle on an `AbstractDisposable` or `DisposableStore` to prevent stale async
 * callbacks from mutating or rendering a view that has already been closed.
 *
 * Caveat: Rejections from `promise` are not swallowed; handle rejections on `promise` separately if needed.
 *
 * @example
 * ```ts
 * class PreviewPanel extends AbstractDisposable {
 *   public load(id: string): void {
 *     this._register(
 *       thenIfNotDisposed(fetchPreview(id), (preview) => {
 *         this.render(preview);
 *       })
 *     );
 *   }
 *
 *   private render(_preview: unknown): void {}
 * }
 * ```
 */
export function thenIfNotDisposed<T>(promise: Promise<T>, then: (result: T) => void): IDisposable {
  let disposed = false;
  promise.then((result) => {
    if (disposed) {
      return;
    }
    then(result);
  });
  return toDisposable(() => {
    disposed = true;
  });
}

/**
 * Awaits a `promise` that resolves to an {@link IDisposable} and either registers it into `store`
 * (if `store` is still active) or disposes it immediately (if `store` was disposed while the promise
 * was in flight).
 *
 * Prevents a common async race leak where an asynchronous resource finishes initializing after its
 * owning controller has already been disposed.
 *
 * @returns A promise resolving to the same `disposable` after registration or immediate disposal.
 *
 * @example
 * ```ts
 * class WorkerClient extends AbstractDisposable {
 *   public readonly ready: Promise<IDisposable>;
 *
 *   public constructor() {
 *     super();
 *     // If WorkerClient is disposed before connect() resolves, the resolved connection is disposed immediately.
 *     this.ready = thenRegisterOrDispose(connectWorker(), this._store);
 *   }
 * }
 * ```
 */
export function thenRegisterOrDispose<T extends IDisposable>(
  promise: Promise<T>,
  store: DisposableStore
): Promise<T> {
  return promise.then((disposable) => {
    if (store.isDisposed) {
      disposable.dispose();
    } else {
      store.add(disposable);
    }
    return disposable;
  });
}
