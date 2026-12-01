/**
 * An object that performs a cleanup operation when `.dispose()` is called.
 *
 * Typical examples:
 * - An event subscription that removes its listener when `.dispose()` is called.
 * - A registration handle returned by registering a provider or command.
 * - A controller or service that owns timers, DOM listeners, or child resources.
 *
 * Implementations should make `.dispose()` idempotent so calling it more than once is safe.
 */
export interface IDisposable {
  /**
   * Releases the resources owned by this object.
   */
  dispose(): void;
}

/**
 * Shared frozen no-op disposable exposed publicly as `AbstractDisposable.None`.
 *
 * @internal
 */
export const NONE_DISPOSABLE: IDisposable = Object.freeze<IDisposable>({ dispose() {} });

function isIterable<T = unknown>(thing: unknown): thing is Iterable<T> {
  return (
    !!thing &&
    typeof thing === 'object' &&
    typeof (thing as Iterable<T>)[Symbol.iterator] === 'function'
  );
}

/**
 * Checks whether `thing` is a non-null object with a zero-argument `dispose()` method.
 *
 * Checking `dispose.length === 0` avoids misidentifying objects whose `dispose` method requires arguments.
 */
export function isDisposable<E>(thing: E): thing is E & IDisposable {
  return (
    typeof thing === 'object' &&
    thing !== null &&
    typeof (thing as Partial<IDisposable>).dispose === 'function' &&
    (thing as Partial<IDisposable>).dispose!.length === 0
  );
}

/**
 * Disposes a single {@link IDisposable}, an `undefined` value, or every item in an iterable of disposables.
 *
 * Behaviour for iterables:
 * - Every truthy item is disposed even if an earlier item throws.
 * - If exactly one item throws, that original error is rethrown.
 * - If multiple items throw, an `AggregateError` containing all thrown errors is thrown after all items finish.
 * - When given an array, returns a new empty array (`[]`) so callers can write `items = dispose(items)`.
 * - When given any other iterable (such as a `Set`), returns the iterable itself.
 */
export function dispose<T extends IDisposable>(disposable: T): T;
export function dispose<T extends IDisposable>(disposable: T | undefined): T | undefined;
export function dispose<T extends IDisposable, A extends Iterable<T> = Iterable<T>>(
  disposables: A
): A;
export function dispose<T extends IDisposable>(disposables: Array<T>): Array<T>;
export function dispose<T extends IDisposable>(disposables: ReadonlyArray<T>): ReadonlyArray<T>;
export function dispose<T extends IDisposable>(
  arg: T | Iterable<T> | undefined
): T | Iterable<T> | Array<T> | undefined {
  if (isIterable(arg)) {
    const errors: unknown[] = [];

    for (const d of arg) {
      if (d) {
        try {
          d.dispose();
        } catch (e) {
          errors.push(e);
        }
      }
    }

    if (errors.length === 1) {
      throw errors[0];
    } else if (errors.length > 1) {
      throw new AggregateError(errors, 'Encountered errors while disposing of store');
    }

    return Array.isArray(arg) ? [] : arg;
  } else if (arg) {
    arg.dispose();
    return arg;
  }

  return undefined;
}

/**
 * Disposes every entry in `disposables` that satisfies {@link isDisposable}, ignoring all other entries,
 * and returns an empty array.
 *
 * Unlike {@link dispose}, this does not aggregate errors if an entry throws.
 */
export function disposeIfDisposable<T extends IDisposable | object>(
  disposables: Array<T>
): Array<T> {
  for (const d of disposables) {
    if (isDisposable(d)) {
      d.dispose();
    }
  }
  return [];
}

/**
 * Combines multiple {@link IDisposable disposables} into a single one-shot {@link IDisposable}.
 *
 * Calling `.dispose()` on the returned handle disposes every passed item once (aggregating multiple errors
 * into an `AggregateError`). Subsequent `.dispose()` calls are no-ops.
 */
export function combinedDisposable(...disposables: IDisposable[]): IDisposable {
  return toDisposable(() => dispose(disposables));
}

class FunctionDisposable implements IDisposable {
  private _isDisposed: boolean;
  private readonly _fn: () => void;

  public constructor(fn: () => void) {
    this._isDisposed = false;
    this._fn = fn;
  }

  public dispose(): void {
    if (this._isDisposed) {
      return;
    }
    if (!this._fn) {
      throw new Error(
        'Unbound disposable context: Need to use an arrow function to preserve the value of this'
      );
    }
    this._isDisposed = true;
    this._fn();
  }
}

/**
 * Wraps a plain cleanup callback as a one-shot {@link IDisposable}.
 *
 * The callback `fn` is guaranteed to run at most once. Passing `.dispose` detached from its object
 * without binding `this` throws an error instead of silently failing.
 *
 * @param fn Cleanup function to run once on `.dispose()`.
 */
export function toDisposable(fn: () => void): IDisposable {
  return new FunctionDisposable(fn);
}
