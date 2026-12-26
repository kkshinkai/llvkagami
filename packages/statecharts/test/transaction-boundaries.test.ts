import { Autorun, IncrementalContext, WritableValue } from '@llvkagami/incremental-value';
import { describe, expect, it } from 'vitest';
import { AtomicState, CompoundState, Statechart, VirtualTimerScheduler } from '../src/index.js';

class Advance {}
class Finish {}
class Ignored {}

describe('Statechart commit order', () => {
  it.each(['direct', 'nested'])('queues sends during %s delivery until all transitions are reported', mode => {
    const a = new AtomicState('a');
    const b = new AtomicState('b');
    const c = new AtomicState('c');
    const d = new AtomicState('d');
    a.addTransition(Advance, b);
    b.addEventlessTransition(c);
    c.addTransition(Finish, d);
    const root = new CompoundState('root').addChildren(a, b, c, d).setInitial(a);
    const chart = new Statechart({ root });
    chart.start();
    const trace: string[] = [];
    chart.onDidExitState(state => trace.push('exit ' + state.getId()));
    chart.onDidEnterState(state => {
      trace.push('enter ' + state.getId());
      if (state === b) {
        chart.send(new Finish());
        trace.push('visible ' + chart.readActiveChild(root, undefined)?.getId());
      }
    });
    chart.onDidTransition(step => trace.push('step ' + step.entered[0]!.getId()));
    const outer = mode === 'nested' ? chart.getIncrementalContext().beginTransaction() : undefined;
    chart.send(new Advance());
    outer?.commit();
    expect(trace).toEqual([
      'exit a', 'enter b', 'visible c', 'step b',
      'exit b', 'enter c', 'step c',
      'exit c', 'enter d', 'step d',
    ]);
    chart.dispose();
  });

  it('keeps events sent by an earlier transaction listener behind outstanding reports', () => {
    const a = new AtomicState('a');
    const b = new AtomicState('b');
    const c = new AtomicState('c');
    a.addTransition(Advance, b);
    b.addTransition(Finish, c);
    const root = new CompoundState('root').addChildren(a, b, c).setInitial(a);
    const chart = new Statechart({ root });
    chart.start();
    const trace: string[] = [];
    chart.onDidTransition(step => trace.push(step.entered[0]!.getId()));
    const outer = chart.getIncrementalContext().beginTransaction();
    outer.onDidResolve(() => chart.send(new Finish()));
    chart.send(new Advance());
    outer.commit();
    expect(trace).toEqual(['b', 'c']);
    chart.dispose();
  });

  it('finishes reporting all committed savepoints before dispatching listener input in FIFO order', () => {
    const a = new AtomicState('a');
    const b = new AtomicState('b');
    const c = new AtomicState('c');
    const d = new AtomicState('d');
    a.addTransition(Advance, b);
    b.addTransition(Advance, c);
    c.addTransition(Finish, d);
    d.addTransition(Finish, a);
    const chart = new Statechart({
      root: new CompoundState('root').addChildren(a, b, c, d).setInitial(a),
    });
    chart.start();
    const trace: string[] = [];
    chart.onDidUnhandledEvent(() => {
      trace.push('unhandled');
      chart.send(new Finish());
    });
    chart.onDidTransition(step => {
      trace.push(step.entered[0]!.getId());
      if (step.entered[0] === b) {
        chart.send(new Finish());
      }
    });
    const context = chart.getIncrementalContext();
    const outer = context.beginTransaction();
    chart.send(new Ignored());
    chart.send(new Advance());
    const inner = context.beginTransaction();
    chart.send(new Advance());
    inner.abort();
    expect(chart.readIsIn(b, undefined)).toBe(true);
    chart.send(new Advance());
    expect(chart.readIsIn(c, undefined)).toBe(true);
    expect(trace).toEqual([]);
    outer.commit();
    expect(trace).toEqual(['unhandled', 'b', 'c', 'd', 'a']);
    expect(chart.readIsIn(a, undefined)).toBe(true);
    chart.dispose();
  });
});

describe('Timers consumed inside a transaction', () => {
  it.each(['commit', 'abort'] as const)('resolves an elapsed timer once on outer %s', outcome => {
    const timer = new VirtualTimerScheduler();
    const waiting = new AtomicState('waiting');
    const done = new AtomicState('done');
    const root = new CompoundState('root').addChildren(waiting, done).setInitial(waiting);
    waiting.addDelayedTransition(5, done);
    const chart = new Statechart({ root, timerScheduler: timer });
    const context = chart.getIncrementalContext();
    chart.start();
    const views: boolean[] = [];
    const observer = new Autorun(context, reader => {
      views.push(chart.readIsIn(done, reader));
    });
    const entered: string[] = [];
    chart.onDidEnterState(state => entered.push(state.getId()));
    const outer = context.beginTransaction();
    timer.advanceBy(5);
    expect(chart.readIsIn(done, undefined)).toBe(true);
    expect(entered).toEqual([]);
    outer[outcome]();
    expect(chart.readIsIn(waiting, undefined)).toBe(outcome === 'abort');
    expect(timer.getPendingCount()).toBe(outcome === 'abort' ? 1 : 0);
    timer.advanceBy(0);
    expect(entered).toEqual(['done']);
    expect(chart.readIsIn(done, undefined)).toBe(true);
    expect(views).toEqual([false, true]);
    expect(timer.getPendingCount()).toBe(0);
    observer.dispose();
    chart.dispose();
  });

  it('rechecks a guard after a nested rollback and cancels the retry on exit', () => {
    const timer = new VirtualTimerScheduler();
    const waiting = new AtomicState('waiting');
    const done = new AtomicState('done');
    const root = new CompoundState('root').addChildren(waiting, done).setInitial(waiting);
    const context = new IncrementalContext();
    const enabled = new WritableValue(context, true);
    waiting.addDelayedTransition(5, done, { guard: () => enabled.read(undefined) });
    waiting.addTransition(Advance, done);
    const chart = new Statechart({ root, timerScheduler: timer, context });
    chart.start();
    const outer = context.beginTransaction();
    const inner = context.beginTransaction();
    enabled.set(false);
    timer.advanceBy(5);
    expect(chart.readIsIn(waiting, undefined)).toBe(true);
    inner.abort();
    expect(timer.getPendingCount()).toBe(1);
    timer.advanceBy(0);
    expect(chart.readIsIn(done, undefined)).toBe(true);
    outer.abort();
    expect(timer.getPendingCount()).toBe(1);
    chart.send(new Advance());
    expect(timer.getPendingCount()).toBe(0);
    chart.dispose();
  });

  it('does not repeatedly invoke a throwing timer handler', () => {
    const timer = new VirtualTimerScheduler();
    const waiting = new AtomicState('waiting');
    waiting.addDelayedTransition(5, waiting, {
      action: () => { throw new Error('timeout failed'); },
    });
    const root = new CompoundState('root').addChild(waiting).setInitial(waiting);
    const chart = new Statechart({ root, timerScheduler: timer });
    chart.start();
    expect(() => timer.advanceBy(5)).toThrow('timeout failed');
    expect(chart.readIsIn(waiting, undefined)).toBe(true);
    expect(timer.getPendingCount()).toBe(0);
    chart.dispose();
  });

  it('discards expired timers from a rolled-back entry', () => {
    const timer = new VirtualTimerScheduler();
    const waiting = new AtomicState('waiting');
    waiting.addDelayedTransition(5, waiting);
    const root = new CompoundState('root').addChild(waiting).setInitial(waiting);
    const chart = new Statechart({ root, timerScheduler: timer });
    const tx = chart.getIncrementalContext().beginTransaction();
    chart.start();
    timer.advanceBy(5);
    tx.abort();
    expect(timer.getPendingCount()).toBe(0);
    expect(chart.readIsIn(root, undefined)).toBe(false);
    chart.dispose();
  });
});
