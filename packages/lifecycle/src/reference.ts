import type { IDisposable } from './disposable.js';

/**
 * Wraps an {@link IDisposable disposable} with a manual reference count that starts at `1`.
 *
 * Use `RefCountedDisposable` when a single underlying resource is shared across overlapping lifetimes
 * and must stay alive until the last holder finishes—for example, keeping a worker connection or GPU
 * context alive while an in-flight async export finishes even after the user closes its owning panel.
 *
 * Lifecycle rules and caveats:
 * - The initial reference count is `1` (representing the creator's own hold).
 * - Each additional borrower calls {@link acquire} before starting and {@link release} in a `finally` block.
 * - The wrapped disposable's `.dispose()` is invoked once, when {@link release} decrements the count to `0`.
 * - `RefCountedDisposable` intentionally does **not** implement {@link IDisposable}. To tie the creator's
 *   initial hold to an `AbstractDisposable` or `DisposableStore`, register
 *   `toDisposable(() => ref.release())` (which also guards that owner's release against double calls).
 * - **Unchecked double-release hazard**: {@link acquire} and {@link release} must be strictly paired.
 *   If one borrower calls {@link release} twice for a single {@link acquire}, it decrements another
 *   borrower's count and may dispose the underlying resource prematurely. For cross-module sharing by key
 *   where each consumer needs an isolated one-shot handle, prefer {@link AbstractReferenceCollection}.
 *
 * @example
 * ```ts
 * class CanvasSession extends AbstractDisposable {
 *   private readonly _conn: IDisposable & { exportPng(): Promise<Uint8Array> };
 *   private readonly _connRef: RefCountedDisposable;
 *
 *   public constructor(conn: IDisposable & { exportPng(): Promise<Uint8Array> }) {
 *     super();
 *     this._conn = conn;
 *     this._connRef = new RefCountedDisposable(conn);
 *     // Releases the session's initial hold (1 -> 0 if no export is running).
 *     this._register(toDisposable(() => this._connRef.release()));
 *   }
 *
 *   public async exportPng(): Promise<Uint8Array> {
 *     this._connRef.acquire();
 *     try {
 *       return await this._conn.exportPng();
 *     } finally {
 *       // Whichever finishes last (session disposal or export) disposes `conn`.
 *       this._connRef.release();
 *     }
 *   }
 * }
 * ```
 */
export class RefCountedDisposable {
  private _counter = 1;
  private readonly _disposable: IDisposable;

  public constructor(disposable: IDisposable) {
    this._disposable = disposable;
  }

  /**
   * Increments the reference count by `1` and returns `this`.
   */
  public acquire(): this {
    this._counter++;
    return this;
  }

  /**
   * Decrements the reference count by `1` and disposes the wrapped disposable when the count reaches `0`.
   * Returns `this`.
   */
  public release(): this {
    if (--this._counter === 0) {
      this._disposable.dispose();
    }
    return this;
  }
}

/**
 * A leased reference to a shared object `T`.
 *
 * Call `.dispose()` when finished using {@link object}. Disposing a reference is guaranteed to release
 * only this caller's lease (unlike raw {@link RefCountedDisposable.release}, calling `.dispose()` twice
 * on the same `IReference` is safe and will not decrement another holder's count).
 */
export interface IReference<T> extends IDisposable {
  readonly object: T;
}

/**
 * Abstract base class for a keyed pool of reference-counted shared objects.
 *
 * Each call to {@link acquire} with the same `key` returns an independent one-shot {@link IReference}
 * pointing to the same underlying `T` instance. The object is created lazily via
 * {@link _createReferencedObject} on the first acquisition for `key`, and destroyed via
 * {@link _destroyReferencedObject} once every acquired reference for `key` has been disposed.
 *
 * Prefer `AbstractReferenceCollection` over {@link RefCountedDisposable} whenever multiple independent
 * consumers share resources by key (for example, two split views editing the same document model), because
 * each consumer receives its own idempotent {@link IReference.dispose} handle.
 *
 * @example
 * ```ts
 * class DocumentModelPool extends AbstractReferenceCollection<DocumentModel> {
 *   protected _createReferencedObject(key: string): DocumentModel {
 *     return new DocumentModel(key);
 *   }
 *
 *   protected _destroyReferencedObject(_key: string, model: DocumentModel): void {
 *     model.dispose();
 *   }
 * }
 *
 * const pool = new DocumentModelPool();
 * const refA = pool.acquire('doc-1');
 * const refB = pool.acquire('doc-1'); // Same DocumentModel instance, ref count is 2
 * refA.dispose();                     // Still alive (ref count is 1)
 * refA.dispose();                     // Safe no-op (still 1)
 * refB.dispose();                     // Ref count reaches 0 -> _destroyReferencedObject runs
 * ```
 */
export abstract class AbstractReferenceCollection<T> {
  private readonly _references = new Map<string, { readonly object: T; counter: number }>();

  protected constructor() {}

  /**
   * Acquires a reference to the shared object identified by `key`.
   *
   * Creates the object via {@link _createReferencedObject} if no active entry exists for `key`.
   * The returned handle's `.dispose()` is one-shot idempotent.
   */
  public acquire(key: string, ...args: unknown[]): IReference<T> {
    let reference = this._references.get(key);

    if (!reference) {
      reference = { counter: 0, object: this._createReferencedObject(key, ...args) };
      this._references.set(key, reference);
    }

    const { object } = reference;
    let disposed = false;
    const dispose = (): void => {
      if (disposed) {
        return;
      }
      disposed = true;
      if (--reference.counter === 0) {
        this._destroyReferencedObject(key, reference.object);
        this._references.delete(key);
      }
    };

    reference.counter++;

    return { object, dispose };
  }

  /**
   * Creates the shared object for `key` when its reference count transitions from `0` to `1`.
   */
  protected abstract _createReferencedObject(key: string, ...args: unknown[]): T;

  /**
   * Cleans up the shared object for `key` when its reference count drops back to `0`.
   */
  protected abstract _destroyReferencedObject(key: string, object: T): void;
}

/**
 * Unwraps an {@link AbstractReferenceCollection} whose entries are `Promise<T>` values.
 *
 * Ensures that if the underlying promise rejects during {@link acquire}, the leased reference is
 * immediately disposed so the failed entry is not leaked in the backing collection.
 *
 * @example
 * ```ts
 * class AsyncModelLoader extends AbstractReferenceCollection<Promise<DocumentModel>> {
 *   protected _createReferencedObject(key: string): Promise<DocumentModel> {
 *     return loadDocumentModel(key);
 *   }
 *
 *   protected _destroyReferencedObject(_key: string, promise: Promise<DocumentModel>): void {
 *     void promise.then((model) => model.dispose(), () => {});
 *   }
 * }
 *
 * const pool = new AsyncReferenceCollection(new AsyncModelLoader());
 * const ref = await pool.acquire('doc-1');
 * try {
 *   useModel(ref.object);
 * } finally {
 *   ref.dispose();
 * }
 * ```
 */
export class AsyncReferenceCollection<T> {
  private readonly _referenceCollection: AbstractReferenceCollection<Promise<T>>;

  public constructor(referenceCollection: AbstractReferenceCollection<Promise<T>>) {
    this._referenceCollection = referenceCollection;
  }

  /**
   * Acquires the promise reference for `key` and resolves to an {@link IReference} holding the resolved `T`.
   * If the promise rejects, the underlying reference is disposed before rethrowing the rejection reason.
   */
  public async acquire(key: string, ...args: unknown[]): Promise<IReference<T>> {
    const ref = this._referenceCollection.acquire(key, ...args);

    try {
      const object = await ref.object;

      return {
        object,
        dispose: () => ref.dispose(),
      };
    } catch (error) {
      ref.dispose();
      throw error;
    }
  }
}

/**
 * An {@link IReference} wrapper whose `.dispose()` is a no-op.
 *
 * Useful when an API expects an `IReference<T>` but the caller is providing a singleton or externally
 * owned object whose lifetime is not governed by reference counting.
 */
export class ImmortalReference<T> implements IReference<T> {
  public readonly object: T;

  public constructor(object: T) {
    this.object = object;
  }

  public dispose(): void {
    // Intentionally empty: immortal references never release their target object.
  }
}
