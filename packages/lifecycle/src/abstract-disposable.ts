import { NONE_DISPOSABLE } from './disposable.js';
import type { IDisposable } from './disposable.js';
import { DisposableStore } from './disposable-store.js';

/**
 * Abstract base class for objects that own {@link IDisposable disposable} registrations.
 *
 * Subclasses inherit a protected {@link _store} and call {@link _register} to bind child disposables
 * to this object's lifetime.
 *
 * @example
 * ```ts
 * class Panel extends AbstractDisposable {
 *   public constructor(source: { onDidChange(fn: () => void): IDisposable }) {
 *     super();
 *     this._register(source.onDidChange(() => this.refresh()));
 *   }
 *
 *   private refresh(): void {}
 * }
 * ```
 */
export abstract class AbstractDisposable implements IDisposable {
  /**
   * A frozen no-op {@link IDisposable} that does nothing when `.dispose()` is called.
   */
  public static readonly None: IDisposable = NONE_DISPOSABLE;

  protected readonly _store = new DisposableStore();

  protected constructor() {}

  /**
   * Disposes all resources registered via {@link _register}.
   *
   * If a subclass overrides `dispose()`, it must call `super.dispose()`.
   */
  public dispose(): void {
    this._store.dispose();
  }

  /**
   * Registers `o` to be disposed when this object is disposed and returns `o`.
   * Throws if `o === this`.
   */
  protected _register<T extends IDisposable>(o: T): T {
    if ((o as unknown as AbstractDisposable) === this) {
      throw new Error('Cannot register a disposable on itself!');
    }
    return this._store.add(o);
  }
}
