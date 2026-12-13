import { toDisposable, type IDisposable } from '@llvkagami/lifecycle';
import type { AnyRecord } from './record.js';

/**
 * Origin of a store mutation batch:
 * - `'user'`: local application or user-initiated mutations (including cascading changes made by
 *   `after*` and `operationComplete` side-effect handlers).
 * - `'remote'`: external synchronization mutations applied inside a transaction started with
 *   `{ source: 'remote' }`.
 */
export type ChangeSource = 'user' | 'remote';

/**
 * Synchronous interceptor invoked before a new record of type `S` is inserted.
 *
 * Returning a modified record stores that replacement instead. Multiple handlers run in
 * registration order, each receiving the previous handler's returned record.
 */
export type StoreBeforeCreateHandler<S extends AnyRecord> = (
  record: S,
  source: ChangeSource
) => S;

/**
 * Side-effect callback invoked during transaction commit flush after a record of type `S` has been
 * created (and not deleted within the same transaction).
 */
export type StoreAfterCreateHandler<S extends AnyRecord> = (
  record: S,
  source: ChangeSource
) => void;

/**
 * Synchronous interceptor invoked before an existing record of type `S` is updated.
 *
 * Returning a modified record stores that replacement; returning `prev` (or a value equal to
 * `prev`) cancels the update cleanly as a no-op.
 */
export type StoreBeforeChangeHandler<S extends AnyRecord> = (
  prev: S,
  next: S,
  source: ChangeSource
) => S;

/**
 * Side-effect callback invoked during transaction commit flush after an existing record of type `S`
 * has been updated to a distinct value.
 */
export type StoreAfterChangeHandler<S extends AnyRecord> = (
  prev: S,
  next: S,
  source: ChangeSource
) => void;

/**
 * Synchronous interceptor invoked before an existing record of type `S` is deleted.
 *
 * Returning `false` blocks deletion of that record while allowing other records in the same
 * `remove` batch to proceed.
 */
export type StoreBeforeDeleteHandler<S extends AnyRecord> = (
  record: S,
  source: ChangeSource
) => void | false;

/**
 * Side-effect callback invoked during transaction commit flush after an existing record of type `S`
 * has been deleted.
 */
export type StoreAfterDeleteHandler<S extends AnyRecord> = (
  record: S,
  source: ChangeSource
) => void;

/**
 * Callback invoked inside the outermost transaction flush once all pending `after*` handlers for
 * the current pass have settled.
 */
export type StoreOperationCompleteHandler = (source: ChangeSource) => void;

function withoutFirst<T>(array: readonly T[], target: T): T[] {
  const index = array.indexOf(target);
  if (index < 0) {
    return array as T[];
  }
  return [...array.slice(0, index), ...array.slice(index + 1)];
}

/**
 * Copy-on-write registry of per-type and store-wide side-effect handlers.
 *
 * Handler arrays are replaced rather than mutated in place so registering or disposing a handler
 * during dispatch affects only subsequent dispatches (`SE1`).
 *
 * @internal
 */
export class StoreSideEffectsRegistry<R extends AnyRecord> {
  private readonly _beforeCreateHandlers: Record<string, StoreBeforeCreateHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreBeforeCreateHandler<any>[] | undefined>;
  private readonly _afterCreateHandlers: Record<string, StoreAfterCreateHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreAfterCreateHandler<any>[] | undefined>;
  private readonly _beforeChangeHandlers: Record<string, StoreBeforeChangeHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreBeforeChangeHandler<any>[] | undefined>;
  private readonly _afterChangeHandlers: Record<string, StoreAfterChangeHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreAfterChangeHandler<any>[] | undefined>;
  private readonly _beforeDeleteHandlers: Record<string, StoreBeforeDeleteHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreBeforeDeleteHandler<any>[] | undefined>;
  private readonly _afterDeleteHandlers: Record<string, StoreAfterDeleteHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreAfterDeleteHandler<any>[] | undefined>;
  private _operationCompleteHandlers: StoreOperationCompleteHandler[] = [];
  private _isEnabled = true;

  public isEnabled(): boolean {
    return this._isEnabled;
  }

  public setIsEnabled(enabled: boolean): void {
    this._isEnabled = enabled;
  }

  public handleBeforeCreate(record: R, source: ChangeSource): R {
    if (!this._isEnabled) {
      return record;
    }
    const handlers = this._beforeCreateHandlers[record.type];
    if (handlers === undefined) {
      return record;
    }
    let current = record;
    for (let i = 0; i < handlers.length; i++) {
      current = handlers[i](current, source);
    }
    return current;
  }

  public handleAfterCreate(record: R, source: ChangeSource): void {
    if (!this._isEnabled) {
      return;
    }
    const handlers = this._afterCreateHandlers[record.type];
    if (handlers === undefined) {
      return;
    }
    for (let i = 0; i < handlers.length; i++) {
      handlers[i](record, source);
    }
  }

  public handleBeforeChange(prev: R, next: R, source: ChangeSource): R {
    if (!this._isEnabled) {
      return next;
    }
    const handlers = this._beforeChangeHandlers[next.type];
    if (handlers === undefined) {
      return next;
    }
    let current = next;
    for (let i = 0; i < handlers.length; i++) {
      current = handlers[i](prev, current, source);
    }
    return current;
  }

  public handleAfterChange(prev: R, next: R, source: ChangeSource): void {
    if (!this._isEnabled) {
      return;
    }
    const handlers = this._afterChangeHandlers[next.type];
    if (handlers === undefined) {
      return;
    }
    for (let i = 0; i < handlers.length; i++) {
      handlers[i](prev, next, source);
    }
  }

  public handleBeforeDelete(record: R, source: ChangeSource): boolean {
    if (!this._isEnabled) {
      return true;
    }
    const handlers = this._beforeDeleteHandlers[record.type];
    if (handlers === undefined) {
      return true;
    }
    for (let i = 0; i < handlers.length; i++) {
      if (handlers[i](record, source) === false) {
        return false;
      }
    }
    return true;
  }

  public handleAfterDelete(record: R, source: ChangeSource): void {
    if (!this._isEnabled) {
      return;
    }
    const handlers = this._afterDeleteHandlers[record.type];
    if (handlers === undefined) {
      return;
    }
    for (let i = 0; i < handlers.length; i++) {
      handlers[i](record, source);
    }
  }

  public handleOperationComplete(source: ChangeSource): void {
    if (!this._isEnabled) {
      return;
    }
    const handlers = this._operationCompleteHandlers;
    for (let i = 0; i < handlers.length; i++) {
      handlers[i](source);
    }
  }

  public registerBeforeCreate<S extends R>(
    type: S['type'],
    handler: StoreBeforeCreateHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._beforeCreateHandlers, type, handler);
  }

  public registerAfterCreate<S extends R>(
    type: S['type'],
    handler: StoreAfterCreateHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._afterCreateHandlers, type, handler);
  }

  public registerBeforeChange<S extends R>(
    type: S['type'],
    handler: StoreBeforeChangeHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._beforeChangeHandlers, type, handler);
  }

  public registerAfterChange<S extends R>(
    type: S['type'],
    handler: StoreAfterChangeHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._afterChangeHandlers, type, handler);
  }

  public registerBeforeDelete<S extends R>(
    type: S['type'],
    handler: StoreBeforeDeleteHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._beforeDeleteHandlers, type, handler);
  }

  public registerAfterDelete<S extends R>(
    type: S['type'],
    handler: StoreAfterDeleteHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._afterDeleteHandlers, type, handler);
  }

  public registerOperationComplete(handler: StoreOperationCompleteHandler): IDisposable {
    this._operationCompleteHandlers = [...this._operationCompleteHandlers, handler];
    return toDisposable(() => {
      this._operationCompleteHandlers = withoutFirst(this._operationCompleteHandlers, handler);
    });
  }

  private _addTypedHandler<H>(
    map: Record<string, H[] | undefined>,
    type: string,
    handler: H
  ): IDisposable {
    map[type] = [...(map[type] ?? []), handler];
    return toDisposable(() => {
      const current = map[type];
      if (current !== undefined) {
        const next = withoutFirst(current, handler);
        if (next.length === 0) {
          delete map[type];
        } else {
          map[type] = next;
        }
      }
    });
  }
}
