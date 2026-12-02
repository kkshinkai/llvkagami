import { DisposableStore, type IDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it, vi } from 'vitest';
import {
  Emitter,
  Event,
  type DOMEventEmitter,
  type NodeEventEmitter,
} from '../src/index.js';

describe('Event synchronous combinators', () => {
  it('Event.None never fires and returns a safe disposable', () => {
    const fn = vi.fn();
    const sub = Event.None(fn);
    expect(fn).not.toHaveBeenCalled();
    expect(() => sub.dispose()).not.toThrow();
  });

  it('Event.once and Event.onceIf fire once and handle synchronous subscribe-time emissions', () => {
    const emitter = new Emitter<number>();
    const values: number[] = [];

    Event.once(emitter.event)((v) => values.push(v));
    emitter.fire(1);
    emitter.fire(2);
    expect(values).toEqual([1]);
    expect(emitter.hasListeners()).toBe(false);

    const conditional: number[] = [];
    Event.onceIf(emitter.event, (n) => n > 5)((n) => conditional.push(n));
    emitter.fire(3);
    emitter.fire(8);
    emitter.fire(10);
    expect(conditional).toEqual([8]);
    expect(emitter.hasListeners()).toBe(false);

    // Synchronous emission inside subscription itself
    let disposedCount = 0;
    const syncEvent: Event<string> = (listener) => {
      listener('immediate');
      listener('ignored');
      return {
        dispose() {
          disposedCount++;
        },
      };
    };

    const syncReceived: string[] = [];
    Event.once(syncEvent)((v) => syncReceived.push(v));
    expect(syncReceived).toEqual(['immediate']);
    expect(disposedCount).toBe(1);
  });

  it('Event.map, forEach, filter, signal, any, reduce, latch, and split transform lazily and clean up via store', () => {
    const source = new Emitter<number | string>();
    const store = new DisposableStore();
    const sideEffects: Array<number | string> = [];

    const tapped = Event.forEach(source.event, (v) => sideEffects.push(v), store);
    const [numbers, strings] = Event.split(
      tapped,
      (v): v is number => typeof v === 'number',
      store
    );
    const doubled = Event.map(numbers, (n) => n * 2, store);
    const runningSum = Event.reduce(doubled, (acc = 0, n) => acc + n, 0, store);
    const latchedStrings = Event.latch(strings, undefined, store);
    const anyPing = Event.signal(Event.any(Event.signal(runningSum), Event.signal(latchedStrings)));

    // Lazily unobserved before downstream listeners attach
    expect(source.hasListeners()).toBe(false);

    const sums: number[] = [];
    const seenStrings: string[] = [];
    let pings = 0;

    const s1 = runningSum((v) => sums.push(v));
    const s2 = latchedStrings((v) => seenStrings.push(v));
    const s3 = anyPing(() => pings++);

    expect(source.hasListeners()).toBe(true);

    source.fire(2);
    source.fire(3);
    source.fire('a');
    source.fire('a');
    source.fire('b');

    expect(sideEffects).toEqual([2, 3, 'a', 'a', 'b']);
    expect(sums).toEqual([4, 10]);
    expect(seenStrings).toEqual(['a', 'b']);
    expect(pings).toBe(4);

    // Disposing the owner store disconnects upstream even before s1/s2/s3 are disposed
    store.dispose();
    expect(source.hasListeners()).toBe(false);

    source.fire(100);
    expect(sums).toEqual([4, 10]);

    s1.dispose();
    s2.dispose();
    s3.dispose();
  });

  it('bridges DOM and Node event emitters lazily', () => {
    const domHandlers = new Map<string | symbol, (...args: any[]) => void>();
    const domTarget: DOMEventEmitter = {
      addEventListener: vi.fn((name, fn) => {
        domHandlers.set(name, fn);
      }),
      removeEventListener: vi.fn((name) => {
        domHandlers.delete(name);
      }),
    };

    const onClick = Event.fromDOMEventEmitter(domTarget, 'click', (ev: { x: number }) => ev.x);
    expect(domHandlers.size).toBe(0);

    const clicks: number[] = [];
    const domSub = onClick((x) => clicks.push(x));
    expect(domHandlers.size).toBe(1);
    domHandlers.get('click')!({ x: 42 });
    expect(clicks).toEqual([42]);

    domSub.dispose();
    expect(domHandlers.size).toBe(0);

    const nodeHandlers = new Map<string | symbol, (...args: any[]) => void>();
    const nodeTarget: NodeEventEmitter = {
      on: vi.fn((name, fn) => {
        nodeHandlers.set(name, fn);
      }),
      removeListener: vi.fn((name) => {
        nodeHandlers.delete(name);
      }),
    };

    const onData = Event.fromNodeEventEmitter(
      nodeTarget,
      'data',
      (chunk: string, seq: number) => `${seq}:${chunk}`
    );
    expect(nodeHandlers.size).toBe(0);

    const packets: string[] = [];
    const nodeSub = onData((p) => packets.push(p));
    nodeHandlers.get('data')!('hello', 1);
    expect(packets).toEqual(['1:hello']);

    nodeSub.dispose();
    expect(nodeHandlers.size).toBe(0);
  });

  it('supports toPromise, forward, and runAndSubscribe', async () => {
    const source = new Emitter<string>();
    const target = new Emitter<string>();
    const store = new DisposableStore();

    const forwardSub = Event.forward(source.event, target);
    const log: Array<string | undefined> = [];
    const runSub = Event.runAndSubscribe(target.event, (v) => log.push(v), 'init');
    expect(log).toEqual(['init']);

    const bucket: IDisposable[] = [];
    const nextFromStore = Event.toPromise(target.event, store);
    const nextFromBucket = Event.toPromise(target.event, bucket);
    expect(bucket).toHaveLength(1);

    source.fire('live');
    expect(await nextFromStore).toBe('live');
    expect(await nextFromBucket).toBe('live');
    // Resolved listener is cleaned out of the array after resolution
    await Promise.resolve();
    expect(bucket).toHaveLength(0);

    forwardSub.dispose();
    runSub.dispose();
    store.dispose();
  });
});
