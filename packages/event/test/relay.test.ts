import { describe, expect, it } from 'vitest';
import { Emitter, Event, EventBufferer, EventMultiplexer, Relay } from '../src/index.js';

describe('Relay', () => {
  it('hooks lazily and switches upstream inputs without re-subscribing downstream', () => {
    const sourceA = new Emitter<string>();
    const sourceB = new Emitter<string>();
    const relay = new Relay<string>();

    relay.input = sourceA.event;
    // Lazy: not attached to sourceA until relay.event has a listener
    expect(sourceA.hasListeners()).toBe(false);

    const out: string[] = [];
    const sub = relay.event((v) => out.push(v));
    expect(sourceA.hasListeners()).toBe(true);

    sourceA.fire('from-a');
    relay.input = sourceB.event;
    expect(sourceA.hasListeners()).toBe(false);
    expect(sourceB.hasListeners()).toBe(true);

    sourceA.fire('ignored');
    sourceB.fire('from-b');

    relay.input = Event.None;
    expect(sourceB.hasListeners()).toBe(false);
    sourceB.fire('ignored-b');

    sub.dispose();
    relay.dispose();
    expect(out).toEqual(['from-a', 'from-b']);
  });
});

describe('EventMultiplexer', () => {
  it('aggregates dynamic sources lazily and unhooks removed sources', () => {
    const a = new Emitter<number>();
    const b = new Emitter<number>();
    const mux = new EventMultiplexer<number>();

    const handleA = mux.add(a.event);
    expect(a.hasListeners()).toBe(false);

    const out: number[] = [];
    const sub = mux.event((n) => out.push(n));
    expect(a.hasListeners()).toBe(true);

    const handleB = mux.add(b.event);
    expect(b.hasListeners()).toBe(true);

    a.fire(1);
    b.fire(2);

    handleA.dispose();
    expect(a.hasListeners()).toBe(false);
    a.fire(99);
    b.fire(3);

    sub.dispose();
    expect(b.hasListeners()).toBe(false);

    handleB.dispose();
    mux.dispose();
    expect(out).toEqual([1, 2, 3]);
  });
});

describe('EventBufferer', () => {
  it('defers wrapped emissions during bufferEvents, supports falsy initial values, and recovers from errors', () => {
    const bufferer = new EventBufferer();
    const a = new Emitter<number>();
    const b = new Emitter<number>();

    const wrappedA = bufferer.wrapEvent(a.event);
    const wrappedSum = bufferer.wrapEvent(b.event, (acc = 0, cur) => acc + cur, 0);

    const log: string[] = [];
    wrappedA((v) => log.push(`a:${v}`));
    wrappedSum((v) => log.push(`sum:${v}`));

    // Outside bufferEvents: immediate pass-through
    a.fire(1);
    b.fire(5);
    expect(log).toEqual(['a:1', 'sum:5']);

    const ret = bufferer.bufferEvents(() => {
      a.fire(2);
      b.fire(10);
      b.fire(-10); // Reduces to 0 (falsy!)
      expect(log).toEqual(['a:1', 'sum:5']);
      return 'done';
    });

    expect(ret).toBe('done');
    expect(log).toEqual(['a:1', 'sum:5', 'a:2', 'sum:0']);

    // Exception inside bufferEvents must pop the frame cleanly without corrupting future calls
    expect(() =>
      bufferer.bufferEvents(() => {
        a.fire(999);
        throw new Error('aborted');
      })
    ).toThrow('aborted');
    expect(log).toEqual(['a:1', 'sum:5', 'a:2', 'sum:0']);

    a.fire(3);
    expect(log).toEqual(['a:1', 'sum:5', 'a:2', 'sum:0', 'a:3']);
  });
});
