import { toDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it } from 'vitest';
import {
  AtomicState,
  CompoundState,
  FinalState,
  ParallelState,
  Statechart,
  StatechartValidationError,
  VirtualTimerScheduler,
  type IStateContext,
} from '../src/index.js';

class Advance {}
class Pause {}
class Resume {}
class Update {}

interface ISession {
  readonly id: number;
}

describe('Activation data and triggering events', () => {
  it('hands off data once, before exit, and releases it after actions on external re-entry', () => {
    const trace: string[] = [];
    const contexts: IStateContext<ISession>[] = [];
    const first = { id: 1 };
    const next = new Advance();
    const editing = new AtomicState<ISession>('editing', {
      createDefaultData: () => first,
      onEnter: ctx => {
        contexts.push(ctx);
        const id = ctx.getData().id;
        expect(ctx.getEvent()).toBe(id === 1 ? null : next);
        trace.push(`enter ${id}`);
        ctx.register(toDisposable(() => trace.push(`dispose ${id}`)));
      },
      onExit: ctx => {
        const id = ctx.getData().id;
        expect(ctx.getEvent()).toBe(id === 1 ? next : null);
        trace.push(`exit ${id}`);
      },
    });
    editing.addTransition(Advance, editing, {
      guard: () => false,
      createData: () => {
        throw new Error('disabled');
      },
    });
    editing.addTransition(Advance, editing, {
      guard: (ctx, event) => ctx.getData() === first && ctx.getEvent() === event,
      createData: (ctx, event) => {
        expect(ctx.readIsIn(editing, undefined)).toBe(true);
        expect(ctx.getEvent()).toBe(event);
        trace.push('create');
        return { id: ctx.getData().id + 1 };
      },
      action: ctx => {
        expect(ctx.readIsIn(editing, undefined)).toBe(false);
        expect(ctx.getEvent()).toBe(next);
        trace.push(`action ${ctx.getData().id}`);
      },
    });
    const root = new CompoundState('root').addChild(editing).setInitial(editing);
    const chart = new Statechart({ root });
    chart.start();
    chart.send(next);
    expect(trace).toEqual(['enter 1', 'create', 'exit 1', 'action 1', 'enter 2', 'dispose 1']);
    expect(() => contexts[0]!.getData()).toThrow(StatechartValidationError);
    chart.dispose();
    expect(trace.slice(-2)).toEqual(['exit 2', 'dispose 2']);
    expect(() => contexts[1]!.getData()).toThrow(StatechartValidationError);
  });

  it('keeps a parent activation across local transitions and handles raised and deferred events', () => {
    const update = new Update();
    const resume = new Resume();
    const received: object[] = [];
    const session = { id: 7 };
    const waiting = new AtomicState('waiting');
    const ready = new AtomicState<ISession>('ready', {
      onEnter: ctx => {
        expect(ctx.getData().id).toBe(7);
        expect(ctx.getEvent()).toBe(resume);
      },
    });
    const tool = new CompoundState<ISession>('tool', {
      createDefaultData: () => session,
    }).addChildren(waiting, ready).setInitial(waiting);
    tool.deferEvent(Update, (ctx, event) => {
      expect(ctx.getEvent()).toBe(event);
      expect(ctx.getData()).toBe(session);
      return ctx.readIsIn(waiting, undefined);
    });
    tool.addInternalTransition(Advance, {
      action: ctx => ctx.raise(resume),
    });
    tool.addTransition(Resume, ready, {
      kind: 'local',
      createData: ctx => ({ id: ctx.getData().id }),
    });
    ready.addInternalTransition(Update, {
      action: (ctx, event) => {
        expect(ctx.getEvent()).toBe(update);
        received.push(event);
      },
    });
    tool.addInternalTransition(Pause, {
      action: ctx => expect(ctx.getData()).toBe(session),
    });
    const chart = new Statechart({ root: tool });
    chart.start();
    chart.send(update);
    expect(received).toEqual([]);
    chart.send(new Advance());
    chart.send(new Pause());
    expect(received).toEqual([update]);
    chart.dispose();
  });

  it('isolates simultaneous target data and skips preempted parent factories', () => {
    const received: number[] = [];
    const regions = [1, 2, 3].map(id => {
      const initial = new AtomicState<ISession>('initial', {
        createDefaultData: () => ({ id }),
      });
      const target = new AtomicState<ISession>('target', {
        onEnter: ctx => received.push(ctx.getData().id),
      });
      // The third region bubbles to the parent. Its exit set conflicts with both child edges.
      if (id !== 3) {
        initial.addTransition(Advance, target, {
          createData: ctx => ({ id: ctx.getData().id * 10 }),
        });
      }
      return new CompoundState('region').addChildren(initial, target).setInitial(initial);
    });
    const both = new ParallelState('both').addRegions(...regions);
    const paused = new AtomicState<ISession>('paused');
    both.addTransition(Advance, paused, {
      createData: () => {
        throw new Error('preempted');
      },
    });
    const root = new CompoundState('root').addChildren(both, paused).setInitial(both);
    const chart = new Statechart({ root });
    chart.start();
    chart.send(new Advance());
    expect(received).toEqual([10, 20]);
    chart.dispose();
  });

  it('starts a new session without replaying exit events from a stopped chart', () => {
    let count = 0;
    const ids: number[] = [];
    const active = new AtomicState<ISession>('active', {
      createDefaultData: () => ({ id: ++count }),
      onEnter: ctx => ids.push(ctx.getData().id),
      onExit: ctx => {
        ctx.raise(new Update());
        ctx.send(new Update());
      },
    });
    active.addInternalTransition(Update, { action: () => ids.push(-1) });
    const root = new CompoundState('root').addChild(active).setInitial(active);
    const chart = new Statechart({ root });
    chart.start();
    chart.stop();
    chart.start();
    expect(ids).toEqual([1, 2]);
    chart.dispose();
  });

  it('does not exit either region when a selected factory throws', () => {
    const exits: number[] = [];
    const regions = [1, 2].map(id => {
      const from = new AtomicState('from', { onExit: () => exits.push(id) });
      const to = new AtomicState<ISession>('to');
      from.addTransition(Advance, to, {
        createData: () => {
          if (id === 2) {
            throw new Error('invalid session');
          }
          return { id };
        },
      });
      return new CompoundState('region').addChildren(from, to).setInitial(from);
    });
    const chart = new Statechart({ root: new ParallelState('root').addRegions(...regions) });
    chart.start();
    expect(() => chart.send(new Advance())).toThrow('invalid session');
    expect(exits).toEqual([]);
    expect(chart.readActiveAtomicStates(undefined).map(state => state.getId())).toEqual(['from', 'from']);
    chart.dispose();
  });

  it('passes source data and a null event through delayed, eventless and completion steps', () => {
    const timer = new VirtualTimerScheduler();
    const seen: number[] = [];
    const idle = new AtomicState('idle');
    const pending = new AtomicState<ISession>('pending');
    const saving = new AtomicState<ISession>('saving');
    const saved = new FinalState<ISession>('saved', {
      onEnter: ctx => seen.push(ctx.getData().id),
    });
    const job = new CompoundState<ISession>('job', {
      createDefaultData: () => ({ id: 10 }),
    }).addChildren(pending, saving, saved).setInitial(pending);
    const done = new AtomicState<ISession>('done', {
      onEnter: ctx => {
        expect(ctx.getEvent()).toBeNull();
        seen.push(ctx.getData().id);
      },
    });
    idle.addTransition(Advance, pending, { createData: () => ({ id: 5 }) });
    pending.addDelayedTransition(ctx => ctx.getData().id, saving, {
      guard: ctx => ctx.getEvent() === null && ctx.getData().id === 5,
      createData: ctx => ({ id: ctx.getData().id + 1 }),
      action: ctx => seen.push(ctx.getData().id),
    });
    saving.addEventlessTransition(saved, {
      createData: ctx => {
        expect(ctx.getEvent()).toBeNull();
        return { id: ctx.getData().id + 1 };
      },
    });
    job.addCompletionTransition(done, {
      createData: ctx => ({ id: ctx.getData().id + 1 }),
    });
    const root = new CompoundState('root').addChildren(idle, job, done).setInitial(idle);
    const chart = new Statechart({ root, timerScheduler: timer });
    chart.start();
    chart.send(new Advance());
    timer.advanceBy(4);
    expect(seen).toEqual([]);
    timer.advanceBy(1);
    expect(seen).toEqual([5, 7, 11]);
    chart.dispose();
  });

  it.each(['shallow', 'deep'] as const)('rebuilds data for %s history on every restore', kind => {
    let id = 0;
    const seen: number[] = [];
    const idle = new AtomicState('idle');
    const editing = new AtomicState<ISession>('editing', {
      createDefaultData: () => ({ id: ++id }),
      onEnter: ctx => seen.push(ctx.getData().id),
    });
    const tool = new CompoundState('tool').addChildren(idle, editing).setInitial(idle);
    const history = tool.createHistoryState('previous', kind, editing);
    const paused = new AtomicState('paused');
    const root = new CompoundState('root').addChildren(tool, paused).setInitial(paused);
    paused.addTransition(Resume, history);
    tool.addTransition(Pause, paused);
    editing.addTransition(Advance, editing, { createData: () => ({ id: 100 }) });
    const chart = new Statechart({ root });
    chart.start();
    chart.send(new Resume());
    chart.send(new Advance());
    chart.send(new Pause());
    chart.send(new Resume());
    expect(seen).toEqual([1, 100, 2]);
    chart.dispose();
  });

  it('requires a default factory when an initial state normally receives transition data', () => {
    const active = new AtomicState<ISession>('active');
    active.addTransition(Advance, active, { createData: () => ({ id: 1 }) });
    const root = new CompoundState('root').addChild(active).setInitial(active);
    const chart = new Statechart({ root });
    expect(() => chart.start()).toThrow(/active.*createDefaultData/);
    expect(chart.readIsIn(root, undefined)).toBe(false);
    expect(chart.readActiveConfiguration(undefined).size).toBe(0);
    chart.dispose();
  });

  it('rejects missing history data before leaving the current state', () => {
    const idle = new AtomicState('idle');
    const editing = new AtomicState<ISession>('editing');
    const tool = new CompoundState('tool').addChildren(idle, editing).setInitial(idle);
    const history = tool.createHistoryState('previous', 'deep', idle);
    const paused = new AtomicState('paused');
    const root = new CompoundState('root').addChildren(tool, paused).setInitial(tool);
    idle.addTransition(Advance, editing, { createData: () => ({ id: 1 }) });
    tool.addTransition(Pause, paused);
    paused.addTransition(Resume, history);
    const chart = new Statechart({ root });
    chart.start();
    chart.send(new Advance());
    chart.send(new Pause());
    expect(() => chart.send(new Resume())).toThrow(/editing.*createDefaultData/);
    expect(chart.readIsIn(paused, undefined)).toBe(true);
    chart.dispose();
  });
});
