import { Autorun, ComputedValue, IncrementalContext, WritableValue } from '@llvkagami/incremental-value';
import { toDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it } from 'vitest';
import {
  AtomicState,
  CompoundState,
  ParallelState,
  Statechart,
  StatechartValidationError,
  VirtualTimerScheduler,
} from '../src/index.js';

class Go {}
class Back {}
class Reset {}
class Tick {}
class Fail {}

describe('Reactive configuration', () => {
  it('reads immutable paths across parallel regions and tracks only the selected branch', () => {
    const a = new AtomicState('idle');
    const b = new AtomicState('busy');
    const left = new CompoundState('left').addChildren(a, b).setInitial(a);
    const c = new AtomicState('idle');
    const d = new AtomicState('busy');
    const right = new CompoundState('right').addChildren(c, d).setInitial(c);
    const root = new ParallelState('root').addRegions(left, right);
    a.addTransition(Go, b);
    c.addTransition(Back, d);
    const chart = new Statechart({ root });
    const children: Array<string | undefined> = [];
    const observer = new Autorun(chart.getIncrementalContext(), reader => {
      children.push(chart.readActiveChild(left, reader)?.getId());
    });
    expect(chart.readActivePaths(undefined)).toEqual([]);
    chart.start();
    const original = chart.readActivePaths(undefined);
    expect(original).toEqual([[root, left, a], [root, right, c]]);
    expect(Object.isFrozen(original)).toBe(true);
    expect(Object.isFrozen(original[0])).toBe(true);
    chart.send(new Back());
    expect(chart.readActiveAtomicStates(undefined)).toEqual([a, d]);
    chart.send(new Go());
    expect(chart.readActivePaths(undefined)).toEqual([[root, left, b], [root, right, d]]);
    expect(original).toEqual([[root, left, a], [root, right, c]]);
    expect([...chart.readActiveConfiguration(undefined)]).toEqual([root, left, b, right, d]);
    chart.stop();
    expect(children).toEqual([undefined, 'idle', 'busy', undefined]);
    expect(() => chart.readIsIn(new AtomicState('missing'), undefined))
      .toThrow(StatechartValidationError);
    observer.dispose();
    chart.dispose();
  });

  it('separates activation identity, membership and the sequence of transitions', () => {
    const idle = new AtomicState('idle');
    const busy = new AtomicState('busy');
    const root = new CompoundState('root').addChildren(idle, busy).setInitial(idle);
    idle.addTransition(Go, busy);
    busy.addEventlessTransition(idle);
    idle.addInternalTransition(Tick, { action: () => {} });
    idle.addTransition(Reset, idle);
    const chart = new Statechart({ root });
    const context = chart.getIncrementalContext();
    chart.start();
    const ids: Array<number | null> = [];
    const active: boolean[] = [];
    const steps: string[] = [];
    chart.onDidTransition(step => steps.push(step.entered[0]!.getId()));
    const identity = new Autorun(context, reader => {
      ids.push(chart.readActivationId(idle, reader));
    });
    const membership = new Autorun(context, reader => {
      active.push(chart.readIsIn(idle, reader));
    });
    chart.send(new Tick());
    expect(ids).toHaveLength(1);
    chart.send(new Reset());
    chart.send(new Go());
    expect(new Set(ids).size).toBe(3);
    expect(active).toEqual([true]);
    expect(steps).toEqual(['idle', 'busy', 'idle']);
    identity.dispose();
    membership.dispose();
    chart.dispose();
  });

  it('restores the original activation, its data, resources, timer and subscriptions on abort', () => {
    const context = new IncrementalContext();
    const timer = new VirtualTimerScheduler();
    const x = new WritableValue(context, 0);
    const released: string[] = [];
    const session = { x };
    const idle = new AtomicState<typeof session>('idle', {
      createDefaultData: () => session,
      onEnter: ctx => ctx.register(toDisposable(() => released.push('idle'))),
    });
    const busy = new AtomicState('busy', {
      onEnter: ctx => ctx.register(toDisposable(() => released.push('busy'))),
    });
    const root = new CompoundState('root').addChildren(idle, busy).setInitial(idle);
    idle.addTransition(Go, busy, { action: ctx => ctx.getData().x.set(5) });
    idle.addDelayedTransition(20, busy);
    busy.addDelayedTransition(5, idle, { createData: () => session });
    const chart = new Statechart({ context, root, timerScheduler: timer });
    const steps: string[] = [];
    const observed: string[] = [];
    chart.start();
    chart.onDidEnterState(state => steps.push(state.getId()));
    const id = chart.readActivationId(idle, undefined);
    const label = new ComputedValue(context, reader =>
      chart.readActiveChild(root, reader)?.getId() + '/' + x.read(reader));
    const observer = new Autorun(context, reader => { observed.push(label.read(reader)); });
    const tx = context.beginTransaction();
    chart.send(new Go());
    expect(chart.readIsIn(busy, undefined)).toBe(true);
    expect(chart.readActiveAtomicStates(undefined)).toEqual([busy]);
    expect(label.read(undefined)).toBe('busy/5');
    expect(steps).toEqual([]);
    expect(released).toEqual([]);
    tx.abort();
    expect(chart.readActivationId(idle, undefined)).toBe(id);
    expect(chart.readActiveChild(root, undefined)).toBe(idle);
    expect(chart.readIsIn(busy, undefined)).toBe(false);
    expect(chart.readActiveAtomicStates(undefined)).toEqual([idle]);
    expect(chart.readActivePaths(undefined)).toEqual([[root, idle]]);
    expect(x.read(undefined)).toBe(0);
    expect(new Set(observed)).toEqual(new Set(['idle/0']));
    expect(steps).toEqual([]);
    expect(released).toEqual(['busy']);
    expect(timer.getPendingCount()).toBe(1);
    timer.advanceBy(20);
    expect(chart.readIsIn(busy, undefined)).toBe(true);
    expect(steps).toEqual(['busy']);
    expect(released).toEqual(['busy', 'idle']);
    observer.dispose();
    chart.dispose();
  });

  it('commits only surviving savepoints and preserves the final activation on an aborted stop', () => {
    const context = new IncrementalContext();
    const live = new Set<string>();
    const states = ['a', 'b', 'c'].map(name => new AtomicState(name, {
      onEnter: ctx => {
        live.add(name);
        ctx.register(toDisposable(() => live.delete(name)));
      },
    }));
    const [a, b, c] = states;
    const root = new CompoundState('root').addChildren(...states).setInitial(a);
    a.addTransition(Go, b);
    b.addTransition(Go, c);
    const chart = new Statechart({ context, root });
    chart.start();
    const committed: string[] = [];
    chart.onDidTransition(step => committed.push(step.entered[0]!.getId()));
    const outer = context.beginTransaction();
    chart.send(new Go());
    const inner = context.beginTransaction();
    chart.send(new Go());
    inner.abort();
    expect(chart.readActiveChild(root, undefined)).toBe(b);
    expect(live.has('c')).toBe(false);
    expect(committed).toEqual([]);
    outer.commit();
    expect(live).toEqual(new Set(['b']));
    expect(committed).toEqual(['b']);
    const stop = context.beginTransaction();
    chart.stop();
    expect(chart.readActiveConfiguration(undefined).size).toBe(0);
    stop.abort();
    expect(chart.readActiveChild(root, undefined)).toBe(b);
    expect(live).toEqual(new Set(['b']));
    chart.dispose();
    expect(live.size).toBe(0);
  });

  it('detaches a retired subscription before flushing the writes that retired it', () => {
    const context = new IncrementalContext();
    const value = new WritableValue(context, 0);
    const seen: number[] = [];
    const from = new AtomicState('from', {
      onEnter: ctx => ctx.register(new Autorun(context, reader => {
        seen.push(value.read(reader));
      })),
    });
    const to = new AtomicState('to');
    from.addTransition(Go, to, { action: () => value.set(1) });
    const root = new CompoundState('root').addChildren(from, to).setInitial(from);
    const chart = new Statechart({ context, root });
    chart.start();
    chart.send(new Go());
    expect(seen).toEqual([0]);
    chart.dispose();
  });

  it.each(['commit', 'abort'] as const)('resolves timers due during provisional exit on %s', outcome => {
    const timer = new VirtualTimerScheduler();
    const waiting = new AtomicState('waiting');
    const paused = new AtomicState('paused');
    const done = new AtomicState('done');
    waiting.addTransition(Go, paused).addDelayedTransition(5, done);
    const root = new CompoundState('root').addChildren(waiting, paused, done).setInitial(waiting);
    const chart = new Statechart({ root, timerScheduler: timer });
    chart.start();
    const outer = chart.getIncrementalContext().beginTransaction();
    chart.send(new Go());
    timer.advanceBy(5);
    expect(chart.readActiveChild(root, undefined)).toBe(paused);
    outer[outcome]();
    timer.advanceBy(0);
    expect(chart.readActiveChild(root, undefined)).toBe(outcome === 'abort' ? done : paused);
    expect(timer.getPendingCount()).toBe(0);
    chart.dispose();
  });

  it('rolls back speculative history and deferred inputs with the active configuration', () => {
    const idle = new AtomicState('idle');
    const editing = new AtomicState('editing');
    const tool = new CompoundState('tool').addChildren(idle, editing).setInitial(idle);
    const previous = tool.createHistoryState('history', 'deep', idle);
    const paused = new AtomicState('paused');
    const root = new CompoundState('root').addChildren(tool, paused).setInitial(tool);
    const handled: string[] = [];
    paused.addTransition(Back, previous);
    tool.addTransition(Reset, paused);
    idle.addTransition(Go, editing);
    idle.deferEvent(Tick);
    editing.addInternalTransition(Tick, { action: () => handled.push('update') });
    const chart = new Statechart({ root });
    chart.start();
    chart.send(new Reset());
    const tx = chart.getIncrementalContext().beginTransaction();
    chart.send(new Back());
    chart.send(new Go());
    chart.send(new Reset());
    tx.abort();
    chart.send(new Back());
    expect(chart.readActiveChild(tool, undefined)).toBe(idle);
    const deferred = chart.getIncrementalContext().beginTransaction();
    chart.send(new Tick());
    deferred.abort();
    chart.send(new Go());
    expect(handled).toEqual([]);
    chart.dispose();
  });

  it('does not resurrect a disposed chart on an enclosing rollback', () => {
    const context = new IncrementalContext();
    const timer = new VirtualTimerScheduler();
    const idle = new AtomicState('idle');
    idle.addDelayedTransition(10, idle);
    const root = new CompoundState('root').addChild(idle).setInitial(idle);
    const chart = new Statechart({ root, context, timerScheduler: timer });
    chart.start();
    const tx = context.beginTransaction();
    chart.dispose();
    tx.abort();
    expect(timer.getPendingCount()).toBe(0);
    expect(chart.readActivationId(idle, undefined)).toBeNull();
    expect(chart.readActiveAtomicStates(undefined)).toEqual([]);
  });

  it('rolls back thrown entries and drops queued work without aborting the caller', () => {
    const context = new IncrementalContext();
    const value = new WritableValue(context, 0);
    let pending = 0;
    const idle = new AtomicState('idle');
    const broken = new AtomicState('broken', {
      onEnter: ctx => {
        pending++;
        ctx.register(toDisposable(() => pending--));
        value.set(10);
        ctx.raise(new Tick());
        ctx.send(new Tick());
        throw new Error('failed entry');
      },
    });
    idle.addTransition(Fail, broken);
    idle.addInternalTransition(Tick, { action: () => value.set(20) });
    idle.addInternalTransition(Go, { action: () => {} });
    const root = new CompoundState('root').addChildren(idle, broken).setInitial(idle);
    const chart = new Statechart({ context, root });
    chart.start();
    const tx = context.beginTransaction();
    value.set(2);
    expect(() => chart.send(new Fail())).toThrow('failed entry');
    expect(value.read(undefined)).toBe(2);
    expect(pending).toBe(0);
    expect(chart.readActiveChild(root, undefined)).toBe(idle);
    chart.send(new Go());
    tx.commit();
    expect(value.read(undefined)).toBe(2);
    chart.dispose();
  });
});
