import { describe, expect, it, vi } from 'vitest';
import {
  DisposableStore,
  thenIfNotDisposed,
  thenRegisterOrDispose,
  toDisposable,
} from '../src/index.js';

describe('thenIfNotDisposed', () => {
  it('invokes the callback when the promise resolves before disposal', async () => {
    const callback = vi.fn();
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((r) => {
      resolve = r;
    });

    const handle = thenIfNotDisposed(promise, callback);
    resolve('ok');
    await promise;

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith('ok');
    handle.dispose();
  });

  it('skips the callback if disposed before the promise resolves', async () => {
    const callback = vi.fn();
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((r) => {
      resolve = r;
    });

    const handle = thenIfNotDisposed(promise, callback);
    handle.dispose();
    resolve('stale');
    await promise;

    expect(callback).not.toHaveBeenCalled();
  });
});

describe('thenRegisterOrDispose', () => {
  it('registers the resolved disposable when the store is still active', async () => {
    const store = new DisposableStore();
    const cleanup = vi.fn();
    const resource = toDisposable(cleanup);

    const resolved = await thenRegisterOrDispose(Promise.resolve(resource), store);

    expect(resolved).toBe(resource);
    expect(cleanup).not.toHaveBeenCalled();

    store.dispose();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('disposes the resolved disposable immediately if the store was already disposed', async () => {
    const store = new DisposableStore();
    const cleanup = vi.fn();
    const resource = toDisposable(cleanup);

    let resolve!: (value: typeof resource) => void;
    const promise = new Promise<typeof resource>((r) => {
      resolve = r;
    });

    const pending = thenRegisterOrDispose(promise, store);
    store.dispose();
    resolve(resource);

    const resolved = await pending;
    expect(resolved).toBe(resource);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});
