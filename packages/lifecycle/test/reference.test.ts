import { describe, expect, it, vi } from 'vitest';
import {
  AbstractReferenceCollection,
  AsyncReferenceCollection,
  ImmortalReference,
  RefCountedDisposable,
  toDisposable,
} from '../src/index.js';

describe('RefCountedDisposable', () => {
  it('starts with a count of 1 and disposes when the last holder releases', () => {
    const cleanup = vi.fn();
    const ref = new RefCountedDisposable(toDisposable(cleanup));

    expect(ref.acquire()).toBe(ref);
    expect(ref.release()).toBe(ref);
    expect(cleanup).not.toHaveBeenCalled();

    expect(ref.release()).toBe(ref);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('keeps a shared resource alive while an overlapping borrower is still active', () => {
    const cleanup = vi.fn();
    const ref = new RefCountedDisposable(toDisposable(cleanup));
    const ownerHandle = toDisposable(() => ref.release());

    ref.acquire();
    ownerHandle.dispose();
    expect(cleanup).not.toHaveBeenCalled();

    ref.release();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });
});

describe('AbstractReferenceCollection', () => {
  it('shares instances by key, guards double dispose per lease, and recreates after last release', () => {
    const created: Array<{ key: string; version: number; tag?: unknown }> = [];
    const destroyed: Array<{ key: string; version: number }> = [];
    let version = 0;

    class TestCollection extends AbstractReferenceCollection<{ key: string; version: number; tag?: unknown }> {
      public constructor() {
        super();
      }

      protected _createReferencedObject(key: string, tag?: unknown): { key: string; version: number; tag?: unknown } {
        const obj = { key, version: ++version, tag };
        created.push(obj);
        return obj;
      }

      protected _destroyReferencedObject(key: string, object: { key: string; version: number }): void {
        destroyed.push({ key, version: object.version });
      }
    }

    const collection = new TestCollection();
    const ref1 = collection.acquire('doc-a', 'initial');
    const ref2 = collection.acquire('doc-a', 'ignored');

    expect(ref1.object).toBe(ref2.object);
    expect(ref1.object.tag).toBe('initial');
    expect(created).toHaveLength(1);

    // Double-disposing ref1 must not decrement ref2's count
    ref1.dispose();
    ref1.dispose();
    expect(destroyed).toHaveLength(0);

    // Disposing ref2 drops the count to 0 and destroys the object
    ref2.dispose();
    expect(destroyed).toEqual([{ key: 'doc-a', version: 1 }]);

    // Acquiring the same key again creates a fresh instance
    const ref3 = collection.acquire('doc-a');
    expect(ref3.object.version).toBe(2);
    expect(ref3.object).not.toBe(ref1.object);

    ref3.dispose();
    expect(destroyed).toEqual([
      { key: 'doc-a', version: 1 },
      { key: 'doc-a', version: 2 },
    ]);
  });
});

describe('AsyncReferenceCollection', () => {
  it('unwraps resolved promises and forwards disposal to the backing collection', async () => {
    const destroyed = vi.fn();

    class PromiseCollection extends AbstractReferenceCollection<Promise<{ id: string }>> {
      public constructor() {
        super();
      }

      protected _createReferencedObject(key: string): Promise<{ id: string }> {
        return Promise.resolve({ id: key });
      }

      protected _destroyReferencedObject(key: string, _object: Promise<{ id: string }>): void {
        destroyed(key);
      }
    }

    const asyncPool = new AsyncReferenceCollection(new PromiseCollection());
    const ref1 = await asyncPool.acquire('model-1');
    const ref2 = await asyncPool.acquire('model-1');

    expect(ref1.object).toBe(ref2.object);
    expect(ref1.object.id).toBe('model-1');

    ref1.dispose();
    expect(destroyed).not.toHaveBeenCalled();

    ref2.dispose();
    expect(destroyed).toHaveBeenCalledWith('model-1');
  });

  it('releases the backing reference when the underlying promise rejects', async () => {
    const destroyed = vi.fn();
    const error = new Error('load failed');

    class FailingCollection extends AbstractReferenceCollection<Promise<string>> {
      public constructor() {
        super();
      }

      protected _createReferencedObject(_key: string): Promise<string> {
        return Promise.reject(error);
      }

      protected _destroyReferencedObject(key: string, _object: Promise<string>): void {
        destroyed(key);
      }
    }

    const asyncPool = new AsyncReferenceCollection(new FailingCollection());

    await expect(asyncPool.acquire('bad-key')).rejects.toThrow(error);
    expect(destroyed).toHaveBeenCalledWith('bad-key');
  });
});

describe('ImmortalReference', () => {
  it('exposes the wrapped object and performs a no-op on dispose', () => {
    const target = { name: 'singleton' };
    const ref = new ImmortalReference(target);

    expect(ref.object).toBe(target);
    expect(() => ref.dispose()).not.toThrow();
    expect(ref.object).toBe(target);
  });
});
