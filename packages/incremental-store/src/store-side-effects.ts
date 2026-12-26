import { toDisposable, type IDisposable } from '@llvkagami/lifecycle';
import type { AnyRecord } from './record.js';
import type { RecordsDiff } from './records-diff.js';

/**
 * Origin of a store mutation batch:
 * - `'user'`: local application or user-initiated mutations (including cascading changes made by
 *   table `onDid*` handlers and `Store.onWillCommit`).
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
export type StoreWillCreateHandler<S extends AnyRecord> = (
  record: S,
  source: ChangeSource
) => S;

/**
 * Side-effect callback invoked during transaction commit flush after a record of type `S` has been
 * created (and not deleted within the same transaction).
 */
export type StoreDidCreateHandler<S extends AnyRecord> = (
  record: S,
  source: ChangeSource
) => void;

/**
 * Synchronous interceptor invoked before an existing record of type `S` is updated.
 *
 * Returning a modified record stores that replacement; returning `prev` (or a value equal to
 * `prev`) cancels the update cleanly as a no-op.
 */
export type StoreWillUpdateHandler<S extends AnyRecord> = (
  prev: S,
  next: S,
  source: ChangeSource
) => S;

/**
 * Side-effect callback invoked during transaction commit flush after an existing record of type `S`
 * has been updated to a distinct value.
 */
export type StoreDidUpdateHandler<S extends AnyRecord> = (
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
export type StoreWillDeleteHandler<S extends AnyRecord> = (
  record: S,
  source: ChangeSource
) => void | false;

/**
 * Side-effect callback invoked during transaction commit flush after an existing record of type `S`
 * has been deleted.
 */
export type StoreDidDeleteHandler<S extends AnyRecord> = (
  record: S,
  source: ChangeSource
) => void;

/**
 * Synchronous hook invoked inside the outermost store transaction after the table hooks settle.
 * Each pass receives the net changes since the previous pass and the source of the last table
 * dispatch. Treat the diff as read-only. Use the store to make further changes or throw to abort.
 */
export type StoreWillCommitHandler<R extends AnyRecord = AnyRecord> = (
  changes: RecordsDiff<R>,
  source: ChangeSource
) => void;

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
  private readonly _willCreateHandlers: Record<string, StoreWillCreateHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreWillCreateHandler<any>[] | undefined>;
  private readonly _didCreateHandlers: Record<string, StoreDidCreateHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreDidCreateHandler<any>[] | undefined>;
  private readonly _willUpdateHandlers: Record<string, StoreWillUpdateHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreWillUpdateHandler<any>[] | undefined>;
  private readonly _didUpdateHandlers: Record<string, StoreDidUpdateHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreDidUpdateHandler<any>[] | undefined>;
  private readonly _willDeleteHandlers: Record<string, StoreWillDeleteHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreWillDeleteHandler<any>[] | undefined>;
  private readonly _didDeleteHandlers: Record<string, StoreDidDeleteHandler<any>[] | undefined> =
    Object.create(null) as Record<string, StoreDidDeleteHandler<any>[] | undefined>;
  private _willCommitHandlers: StoreWillCommitHandler<R>[] = [];
  private _isEnabled = true;

  public isEnabled(): boolean {
    return this._isEnabled;
  }

  public setIsEnabled(enabled: boolean): void {
    this._isEnabled = enabled;
  }

  public handleWillCreate(record: R, source: ChangeSource): R {
    if (!this._isEnabled) {
      return record;
    }
    const handlers = this._willCreateHandlers[record.type];
    if (handlers === undefined) {
      return record;
    }
    let current = record;
    for (let i = 0; i < handlers.length; i++) {
      current = handlers[i](current, source);
    }
    return current;
  }

  public handleDidCreate(record: R, source: ChangeSource): void {
    if (!this._isEnabled) {
      return;
    }
    const handlers = this._didCreateHandlers[record.type];
    if (handlers === undefined) {
      return;
    }
    for (let i = 0; i < handlers.length; i++) {
      handlers[i](record, source);
    }
  }

  public handleWillUpdate(prev: R, next: R, source: ChangeSource): R {
    if (!this._isEnabled) {
      return next;
    }
    const handlers = this._willUpdateHandlers[next.type];
    if (handlers === undefined) {
      return next;
    }
    let current = next;
    for (let i = 0; i < handlers.length; i++) {
      current = handlers[i](prev, current, source);
    }
    return current;
  }

  public handleDidUpdate(prev: R, next: R, source: ChangeSource): void {
    if (!this._isEnabled) {
      return;
    }
    const handlers = this._didUpdateHandlers[next.type];
    if (handlers === undefined) {
      return;
    }
    for (let i = 0; i < handlers.length; i++) {
      handlers[i](prev, next, source);
    }
  }

  public handleWillDelete(record: R, source: ChangeSource): boolean {
    if (!this._isEnabled) {
      return true;
    }
    const handlers = this._willDeleteHandlers[record.type];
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

  public handleDidDelete(record: R, source: ChangeSource): void {
    if (!this._isEnabled) {
      return;
    }
    const handlers = this._didDeleteHandlers[record.type];
    if (handlers === undefined) {
      return;
    }
    for (let i = 0; i < handlers.length; i++) {
      handlers[i](record, source);
    }
  }

  public hasWillCommitHandlers(): boolean {
    return this._willCommitHandlers.length > 0;
  }

  public handleWillCommit(changes: RecordsDiff<R>, source: ChangeSource): void {
    if (!this._isEnabled) {
      return;
    }
    const handlers = this._willCommitHandlers;
    for (let i = 0; i < handlers.length; i++) {
      handlers[i](changes, source);
    }
  }

  public registerWillCreate<S extends R>(
    type: S['type'],
    handler: StoreWillCreateHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._willCreateHandlers, type, handler);
  }

  public registerDidCreate<S extends R>(
    type: S['type'],
    handler: StoreDidCreateHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._didCreateHandlers, type, handler);
  }

  public registerWillUpdate<S extends R>(
    type: S['type'],
    handler: StoreWillUpdateHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._willUpdateHandlers, type, handler);
  }

  public registerDidUpdate<S extends R>(
    type: S['type'],
    handler: StoreDidUpdateHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._didUpdateHandlers, type, handler);
  }

  public registerWillDelete<S extends R>(
    type: S['type'],
    handler: StoreWillDeleteHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._willDeleteHandlers, type, handler);
  }

  public registerDidDelete<S extends R>(
    type: S['type'],
    handler: StoreDidDeleteHandler<S>
  ): IDisposable {
    return this._addTypedHandler(this._didDeleteHandlers, type, handler);
  }

  public registerWillCommit(handler: StoreWillCommitHandler<R>): IDisposable {
    this._willCommitHandlers = [...this._willCommitHandlers, handler];
    return toDisposable(() => {
      this._willCommitHandlers = withoutFirst(this._willCommitHandlers, handler);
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
