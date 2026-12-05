import { DisposableStore, type IDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it, vi } from 'vitest';
import {
  createEventDeliveryQueue,
  Emitter,
  MicrotaskEmitter,
  PauseableEmitter,
} from '../src/index.js';

describe('Emitter', () => {
  it('delivers events in registration order for single and multiple listeners', () => {
    const emitter = new Emitter<number>();
    const log: string[] = [];

    expect(emitter.hasListeners()).toBe(false);

    const sub1 = emitter.event((n) => log.push(`a:${n}`));
    expect(emitter.hasListeners()).toBe(true);
    emitter.fire(1);
    expect(log).toEqual(['a:1']);

    const sub2 = emitter.event((n) => log.push(`b:${n}`));
    emitter.fire(2);
    expect(log).toEqual(['a:1', 'a:2', 'b:2']);

    sub1.dispose();
    emitter.fire(3);
    expect(log).toEqual(['a:1', 'a:2', 'b:2', 'b:3']);

    sub2.dispose();
    expect(emitter.hasListeners()).toBe(false);
    emitter.fire(4);
    expect(log).toEqual(['a:1', 'a:2', 'b:2', 'b:3']);
  });

  it('treats duplicate registrations of the same function as independent subscriptions', () => {
    const emitter = new Emitter<number>();
    let total = 0;
    const fn = (n: number): void => {
      total += n;
    };

    const first = emitter.event(fn);
    const second = emitter.event(fn);

    emitter.fire(3);
    expect(total).toBe(6);

    first.dispose();
    emitter.fire(3);
    expect(total).toBe(9);

    second.dispose();
    emitter.fire(3);
    expect(total).toBe(9);
  });

  it('binds thisArgs and registers subscriptions into DisposableStore or arrays', () => {
    const emitter = new Emitter<number>();
    const store = new DisposableStore();
    const bucket: IDisposable[] = [];

    const receiver = {
      factor: 10,
      values: [] as number[],
      handle(this: { factor: number; values: number[] }, n: number) {
        this.values.push(n * this.factor);
      },
    };

    emitter.event(receiver.handle, receiver, store);
    emitter.event((n) => receiver.values.push(n), undefined, bucket);

    emitter.fire(2);
    expect(receiver.values).toEqual([20, 2]);
    expect(bucket).toHaveLength(1);

    store.dispose();
    emitter.fire(3);
    expect(receiver.values).toEqual([20, 2, 3]);

    bucket[0].dispose();
    emitter.fire(4);
    expect(receiver.values).toEqual([20, 2, 3]);
  });

  it('preserves snapshot and compaction semantics when listeners mutate subscriptions during fire', () => {
    const emitter = new Emitter<string>();
    const received: string[] = [];

    let sub2!: IDisposable;
    let sub3!: IDisposable;
    let sub4!: IDisposable;

    const sub1 = emitter.event((v) => {
      received.push(`1:${v}`);
      // Remove multiple listeners during active dispatch to trigger sparse compaction mid-delivery
      sub2.dispose();
      sub3.dispose();
      // Listener added during active dispatch must not receive the current event
      emitter.event((later) => received.push(`late:${later}`));
    });
    sub2 = emitter.event((v) => received.push(`2:${v}`));
    sub3 = emitter.event((v) => received.push(`3:${v}`));
    sub4 = emitter.event((v) => received.push(`4:${v}`));

    emitter.fire('first');
    expect(received).toEqual(['1:first', '4:first']);

    sub1.dispose();
    emitter.fire('second');
    expect(received).toEqual(['1:first', '4:first', '4:second', 'late:second']);

    sub4.dispose();
  });

  it('drains the current event before dispatching reentrant fire calls on the same emitter', () => {
    const emitter = new Emitter<number>();
    const order: string[] = [];

    emitter.event((n) => {
      order.push(`a:${n}`);
      if (n === 1) {
        emitter.fire(2);
      }
    });
    emitter.event((n) => {
      order.push(`b:${n}`);
    });

    emitter.fire(1);
    expect(order).toEqual(['a:1', 'b:1', 'a:2', 'b:2']);
  });

  it('serializes cross-emitter nested fire calls when sharing an EventDeliveryQueue', () => {
    const queue = createEventDeliveryQueue();
    const emitterA = new Emitter<string>({ deliveryQueue: queue });
    const emitterB = new Emitter<string>({ deliveryQueue: queue });
    const order: string[] = [];

    emitterA.event((v) => {
      order.push(`A1:${v}`);
      emitterB.fire('from-A1');
    });
    emitterA.event((v) => order.push(`A2:${v}`));

    emitterB.event((v) => order.push(`B1:${v}`));
    emitterB.event((v) => order.push(`B2:${v}`));

    emitterA.fire('root');
    expect(order).toEqual(['A1:root', 'A2:root', 'B1:from-A1', 'B2:from-A1']);
  });

  it('isolates listener errors via onListenerError or globalThis.reportError', () => {
    const errors: unknown[] = [];
    const customEmitter = new Emitter<number>({
      onListenerError: (err) => errors.push(err),
    });
    const afterThrow = vi.fn();

    customEmitter.event(() => {
      throw new Error('custom boom');
    });
    customEmitter.event(afterThrow);

    customEmitter.fire(7);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('custom boom');
    expect(afterThrow).toHaveBeenCalledWith(7);

    const reportSpy = vi.fn();
    vi.stubGlobal('reportError', reportSpy);
    try {
      const defaultEmitter = new Emitter<number>();
      const secondListener = vi.fn();
      defaultEmitter.event(() => {
        throw new Error('default boom');
      });
      defaultEmitter.event(secondListener);

      defaultEmitter.fire(9);
      expect(reportSpy).toHaveBeenCalledTimes(1);
      expect(secondListener).toHaveBeenCalledWith(9);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('invokes lifecycle hooks in order and stops delivery when disposed mid-fire', () => {
    const log: string[] = [];
    const emitter = new Emitter<number>({
      onWillAddFirstListener: (e) => log.push(`willAddFirst:${e.hasListeners()}`),
      onDidAddFirstListener: (e) => log.push(`didAddFirst:${e.hasListeners()}`),
      onDidAddListener: () => log.push('didAdd'),
      onWillRemoveListener: (e) => log.push(`willRemove:${e.hasListeners()}`),
      onDidRemoveLastListener: (e) => log.push(`didRemoveLast:${e.hasListeners()}`),
    });

    const s1 = emitter.event((n) => {
      log.push(`s1:${n}`);
      if (n === 99) {
        emitter.dispose();
      }
    });
    const s2 = emitter.event((n) => log.push(`s2:${n}`));

    expect(log).toEqual(['willAddFirst:false', 'didAddFirst:true', 'didAdd', 'didAdd']);

    s1.dispose();
    s2.dispose();
    expect(log).toEqual([
      'willAddFirst:false',
      'didAddFirst:true',
      'didAdd',
      'didAdd',
      'willRemove:true',
      'willRemove:true',
      'didRemoveLast:false',
    ]);

    // Re-subscribe and dispose mid-fire
    emitter.event((n) => {
      log.push(`first:${n}`);
      emitter.dispose();
    });
    emitter.event((n) => log.push(`never:${n}`));

    emitter.fire(1);
    expect(log).toContain('first:1');
    expect(log).not.toContain('never:1');

    // Subscribing after dispose is an inert no-op
    const inert = emitter.event(() => log.push('after-dispose'));
    emitter.fire(2);
    inert.dispose();
    expect(log).not.toContain('after-dispose');
  });

  it('clears hasListeners() before onDidRemoveLastListener and preserves reentrant subscriptions', async () => {
    let reentrantSub: IDisposable | undefined;
    let shouldResubscribe = true;
    const received: number[] = [];
    const hookStates: boolean[] = [];

    const emitter = new Emitter<number>({
      onDidRemoveLastListener: (e) => {
        hookStates.push(e.hasListeners());
        if (shouldResubscribe) {
          shouldResubscribe = false;
          reentrantSub = e.event((n) => received.push(n));
        }
      },
    });

    const initialSub = emitter.event((n) => received.push(n * 10));
    initialSub.dispose();

    expect(hookStates).toEqual([false]);
    expect(emitter.hasListeners()).toBe(true);

    emitter.fire(5);
    expect(received).toEqual([5]);

    reentrantSub?.dispose();
    expect(hookStates).toEqual([false, false]);
    expect(emitter.hasListeners()).toBe(false);

    // Subclasses relying on _size / hasListeners() must also see false inside onDidRemoveLastListener
    const pauseable = new PauseableEmitter<number>({
      onDidRemoveLastListener: (e) => {
        expect(e.hasListeners()).toBe(false);
        pauseable.pause();
        pauseable.fire(42);
        pauseable.resume();
      },
    });
    const pSub = pauseable.event(() => {});
    pSub.dispose();
    const afterPauseable: number[] = [];
    pauseable.event((n) => afterPauseable.push(n));
    expect(afterPauseable).toEqual([]);

    const microtaskReceived: number[] = [];
    const microtask = new MicrotaskEmitter<number>({
      onDidRemoveLastListener: (e) => {
        expect(e.hasListeners()).toBe(false);
        e.fire(99);
      },
    });
    const mSub = microtask.event((n) => microtaskReceived.push(n));
    mSub.dispose();
    microtask.event((n) => microtaskReceived.push(n));
    await Promise.resolve();
    expect(microtaskReceived).toEqual([]);
  });
});
