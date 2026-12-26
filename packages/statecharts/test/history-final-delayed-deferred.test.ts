import { describe, expect, it } from 'vitest';
import {
  AtomicState,
  CompoundState,
  FinalState,
  ParallelState,
  Statechart,
  VirtualTimerScheduler,
} from '../src/index.js';

class NextEvent {}
class PauseEvent {}
class ResumeShallowEvent {}
class ResumeDeepEvent {}
class FinishRegionAEvent {}
class FinishRegionBEvent {}
class SaveRequestedEvent {}
class LoadCompletedEvent {}

describe('History states, Final completion, Delayed transitions, and Deferred events', () => {
  it('restores shallow vs deep history accurately, including across nested parallel regions', () => {
    const standby = new AtomicState('standby');

    const sub1 = new AtomicState('sub1');
    const sub2 = new AtomicState('sub2');
    const phaseA = new CompoundState('phaseA').addChildren(sub1, sub2).setInitial(sub1);

    const p1a = new AtomicState('p1a');
    const p1b = new AtomicState('p1b');
    const p1 = new CompoundState('p1').addChildren(p1a, p1b).setInitial(p1a);

    const p2a = new AtomicState('p2a');
    const p2b = new AtomicState('p2b');
    const p2 = new CompoundState('p2').addChildren(p2a, p2b).setInitial(p2a);

    const phaseBParallel = new ParallelState('phaseBParallel').addRegions(p1, p2);

    const editor = new CompoundState('editor')
      .addChildren(phaseA, phaseBParallel)
      .setInitial(phaseA);

    let defaultHistoryFired = 0;
    const shallowHist = editor.createHistoryState('shallowHistory', 'shallow', phaseA, () => {
      defaultHistoryFired++;
    });
    const deepHist = editor.createHistoryState('deepHistory', 'deep', sub1);

    const root = new CompoundState('root').addChildren(standby, editor).setInitial(standby);

    standby
      .addTransition(ResumeShallowEvent, shallowHist)
      .addTransition(ResumeDeepEvent, deepHist);

    sub1.addTransition(NextEvent, sub2);
    sub2.addTransition(NextEvent, phaseBParallel);
    p1a.addTransition(FinishRegionAEvent, p1b);
    p2a.addTransition(FinishRegionBEvent, p2b);
    editor.addTransition(PauseEvent, standby);

    const chart = new Statechart({ root });
    chart.start();

    // Unvisited shallow history uses defaultTarget + defaultAction
    chart.send(new ResumeShallowEvent());
    expect(defaultHistoryFired).toBe(1);
    expect(chart.readActiveAtomicStates(undefined)).toEqual([sub1]);

    // Advance to sub2, pause, resume shallow -> enters phaseA's initial (sub1), NOT sub2!
    chart.send(new NextEvent());
    expect(chart.readActiveAtomicStates(undefined)).toEqual([sub2]);
    chart.send(new PauseEvent());
    chart.send(new ResumeShallowEvent());
    expect(defaultHistoryFired).toBe(1);
    expect(chart.readActiveAtomicStates(undefined)).toEqual([sub1]);

    // Advance into phaseBParallel with (p1b, p2b), pause, resume deep -> restores exact (p1b, p2b)!
    chart.send(new NextEvent());
    chart.send(new NextEvent());
    chart.send(new FinishRegionAEvent());
    chart.send(new FinishRegionBEvent());
    expect(chart.readActiveAtomicStates(undefined)).toEqual([p1b, p2b]);

    chart.send(new PauseEvent());
    expect(chart.readActiveAtomicStates(undefined)).toEqual([standby]);

    chart.send(new ResumeDeepEvent());
    expect(chart.readActiveAtomicStates(undefined)).toEqual([p1b, p2b]);

    chart.dispose();
  });

  it('fires completion transitions on CompoundState and ParallelState when FinalState is reached', () => {
    const r1Working = new AtomicState('r1Working');
    const r1Done = new FinalState('r1Done');
    const r1 = new CompoundState('r1').addChildren(r1Working, r1Done).setInitial(r1Working);
    r1Working.addTransition(FinishRegionAEvent, r1Done);

    const r2Working = new AtomicState('r2Working');
    const r2Done = new FinalState('r2Done');
    const r2 = new CompoundState('r2').addChildren(r2Working, r2Done).setInitial(r2Working);
    r2Working.addTransition(FinishRegionBEvent, r2Done);

    const bothWorking = new ParallelState('bothWorking').addRegions(r1, r2);
    const validating = new AtomicState('validating');
    const allComplete = new FinalState('allComplete');

    // Eventless transition automatically advances validating -> allComplete
    validating.addEventlessTransition(allComplete);

    const workflow = new CompoundState('workflow')
      .addChildren(bothWorking, validating, allComplete)
      .setInitial(bothWorking);

    bothWorking.addCompletionTransition(validating);

    const finishedScreen = new AtomicState('finishedScreen');
    workflow.addCompletionTransition(finishedScreen);

    const root = new CompoundState('root')
      .addChildren(workflow, finishedScreen)
      .setInitial(workflow);

    const chart = new Statechart({ root });
    chart.start();

    chart.send(new FinishRegionAEvent());
    expect(chart.readIsIn(r1Done, undefined)).toBe(true);
    expect(chart.readIsIn(r2Working, undefined)).toBe(true);
    expect(chart.readIsIn(finishedScreen, undefined)).toBe(false);

    // Completing second region completes ParallelState -> validating -> eventless -> allComplete -> workflow completion -> finishedScreen!
    chart.send(new FinishRegionBEvent());
    expect(chart.readIsIn(finishedScreen, undefined)).toBe(true);

    chart.dispose();
  });

  it('arms delayed transitions on entry and cancels them automatically when exiting early', () => {
    const scheduler = new VirtualTimerScheduler();

    const idle = new AtomicState('idle');
    const hovering = new AtomicState('hovering');
    const tooltipVisible = new AtomicState('tooltipVisible');

    idle.addTransition(NextEvent, hovering);
    hovering
      .addDelayedTransition(500, tooltipVisible)
      .addTransition(PauseEvent, idle);
    tooltipVisible.addTransition(PauseEvent, idle);

    const root = new CompoundState('root')
      .addChildren(idle, hovering, tooltipVisible)
      .setInitial(idle);

    const chart = new Statechart({ root, timerScheduler: scheduler });
    chart.start();

    chart.send(new NextEvent());
    expect(chart.readIsIn(hovering, undefined)).toBe(true);
    expect(scheduler.getPendingCount()).toBe(1);

    // Advance 300ms then exit early -> timer must be cancelled and never fire at 500ms!
    scheduler.advanceBy(300);
    expect(chart.readIsIn(hovering, undefined)).toBe(true);
    chart.send(new PauseEvent());
    expect(chart.readIsIn(idle, undefined)).toBe(true);
    expect(scheduler.getPendingCount()).toBe(0);

    scheduler.advanceBy(1000);
    expect(chart.readIsIn(idle, undefined)).toBe(true);

    // Enter hovering again and wait full 500ms -> transitions to tooltipVisible
    chart.send(new NextEvent());
    scheduler.advanceBy(499);
    expect(chart.readIsIn(hovering, undefined)).toBe(true);
    scheduler.advanceBy(1);
    expect(chart.readIsIn(tooltipVisible, undefined)).toBe(true);

    chart.dispose();
  });

  it('defers events while active state declares deferEvent and replays them in FIFO order on state exit', () => {
    const unhandled: object[] = [];
    const savedSeq: number[] = [];

    class NumberedSaveEvent extends SaveRequestedEvent {
      public readonly seq: number;

      public constructor(seq: number) {
        super();
        this.seq = seq;
      }
    }

    const loading = new AtomicState('loading');
    const ready = new AtomicState('ready');

    loading
      .deferEvent(SaveRequestedEvent)
      .addTransition(LoadCompletedEvent, ready);

    ready.addInternalTransition(NumberedSaveEvent, {
      action: (_ctx, ev) => {
        savedSeq.push(ev.seq);
      },
    });

    const root = new CompoundState('root').addChildren(loading, ready).setInitial(loading);
    const chart = new Statechart({ root });
    chart.onDidUnhandledEvent((ev) => unhandled.push(ev));
    chart.start();

    chart.send(new NumberedSaveEvent(1));
    chart.send(new NumberedSaveEvent(2));
    expect(unhandled).toHaveLength(0);
    expect(savedSeq).toEqual([]);

    // Transitioning to ready automatically releases deferred events in exact FIFO order [1, 2]!
    chart.send(new LoadCompletedEvent());
    expect(chart.readIsIn(ready, undefined)).toBe(true);
    expect(savedSeq).toEqual([1, 2]);
    expect(unhandled).toHaveLength(0);

    chart.dispose();
  });
});
