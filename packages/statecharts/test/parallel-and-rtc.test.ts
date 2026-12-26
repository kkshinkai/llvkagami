import { describe, expect, it } from 'vitest';
import {
  AtomicState,
  CompoundState,
  ParallelState,
  Statechart,
} from '../src/index.js';

class RawPointerDownEvent {}
class RawPointerMoveEvent {}
class RawPointerUpEvent {}
class DragThresholdCrossedEvent {}
class SpaceDownEvent {}
class SpaceUpEvent {}
class PanicResetEvent {}
class ExternalFollowUpEvent {}

describe('Parallel orthogonal regions and Run-to-Completion microsteps/macrosteps', () => {
  it('coordinates orthogonal input recognition, modifier keys, and tool states via ctx.raise()', () => {
    const order: string[] = [];

    // Region 1: Pointer recognizer
    const pointerIdle = new AtomicState('pointerIdle');
    const pointerPressed = new AtomicState('pointerPressed');
    const pointerDragging = new AtomicState('pointerDragging');
    const pointerRegion = new CompoundState('pointerRegion')
      .addChildren(pointerIdle, pointerPressed, pointerDragging)
      .setInitial(pointerIdle);

    // Region 2: Modifier keys
    const spaceReleased = new AtomicState('spaceReleased');
    const spaceHeld = new AtomicState('spaceHeld');
    const modifierRegion = new CompoundState('modifierRegion')
      .addChildren(spaceReleased, spaceHeld)
      .setInitial(spaceReleased);

    // Region 3: Tool interaction
    const toolIdle = new AtomicState('toolIdle');
    const toolPanning = new AtomicState('toolPanning');
    const toolTranslating = new AtomicState('toolTranslating');
    const toolRegion = new CompoundState('toolRegion')
      .addChildren(toolIdle, toolPanning, toolTranslating)
      .setInitial(toolIdle);

    const workspace = new ParallelState('workspace').addRegions(
      pointerRegion,
      modifierRegion,
      toolRegion,
    );

    spaceReleased.addTransition(SpaceDownEvent, spaceHeld);
    spaceHeld.addTransition(SpaceUpEvent, spaceReleased);

    pointerIdle.addTransition(RawPointerDownEvent, pointerPressed);
    pointerPressed
      .addTransition(RawPointerMoveEvent, pointerDragging, {
        action: (ctx) => {
          order.push('raise:DragThresholdCrossed');
          ctx.raise(new DragThresholdCrossedEvent());
        },
      })
      .addTransition(RawPointerUpEvent, pointerIdle);
    pointerDragging.addTransition(RawPointerUpEvent, pointerIdle);

    // Tool region branches on orthogonal modifier state when internal DragThresholdCrossed arrives!
    toolIdle
      .addTransition(DragThresholdCrossedEvent, toolPanning, {
        guard: (ctx) => ctx.readIsIn(spaceHeld, undefined),
        action: () => order.push('enter-pan'),
      })
      .addTransition(DragThresholdCrossedEvent, toolTranslating, {
        action: () => order.push('enter-translate'),
      });

    toolPanning.addTransition(RawPointerUpEvent, toolIdle, {
      action: () => order.push('finish-pan'),
    });
    toolTranslating.addTransition(RawPointerUpEvent, toolIdle, {
      action: () => order.push('finish-translate'),
    });

    const chart = new Statechart({ root: workspace });
    chart.start();

    expect(chart.readActiveAtomicStates(undefined)).toEqual([pointerIdle, spaceReleased, toolIdle]);

    // Hold Space, press and move pointer -> both pointerDragging and toolPanning become active in ONE macrostep!
    chart.send(new SpaceDownEvent());
    chart.send(new RawPointerDownEvent());
    chart.send(new RawPointerMoveEvent());

    expect(chart.readActiveAtomicStates(undefined)).toEqual([pointerDragging, spaceHeld, toolPanning]);
    expect(order).toEqual(['raise:DragThresholdCrossed', 'enter-pan']);

    // Release pointer -> both pointerRegion and toolRegion transition simultaneously in one microstep!
    order.length = 0;
    chart.send(new RawPointerUpEvent());
    expect(chart.readActiveAtomicStates(undefined)).toEqual([pointerIdle, spaceHeld, toolIdle]);
    expect(order).toEqual(['finish-pan']);

    chart.dispose();
  });

  it('processes ctx.raise() inside the current macrostep before ctx.send() in the next macrostep', () => {
    const trace: string[] = [];

    const a1 = new AtomicState('a1');
    const a2 = new AtomicState('a2');
    const a3 = new AtomicState('a3');

    a1.addTransition(RawPointerDownEvent, a2, {
      action: (ctx) => {
        trace.push('a1->a2:before-send-and-raise');
        ctx.send(new ExternalFollowUpEvent());
        ctx.raise(new DragThresholdCrossedEvent());
        trace.push('a1->a2:after-send-and-raise');
      },
    });

    a2.addTransition(DragThresholdCrossedEvent, a3, {
      action: () => trace.push('a2->a3:via-raised'),
    });

    a3.addTransition(ExternalFollowUpEvent, a1, {
      action: () => trace.push('a3->a1:via-external-send'),
    });

    const root = new CompoundState('root').addChildren(a1, a2, a3).setInitial(a1);
    const chart = new Statechart({ root });
    chart.start();

    chart.send(new RawPointerDownEvent());

    expect(trace).toEqual([
      'a1->a2:before-send-and-raise',
      'a1->a2:after-send-and-raise',
      'a2->a3:via-raised',
      'a3->a1:via-external-send',
    ]);
    expect(chart.readIsIn(a1, undefined)).toBe(true);

    chart.dispose();
  });

  it('resolves conflicts correctly when inner region internal/external transition competes with outer parallel exit', () => {
    const r1a = new AtomicState('r1a');
    const r1b = new AtomicState('r1b');
    const r1 = new CompoundState('r1').addChildren(r1a, r1b).setInitial(r1a);

    const r2a = new AtomicState('r2a');
    const r2 = new CompoundState('r2').addChild(r2a).setInitial(r2a);

    const parallel = new ParallelState('parallel').addRegions(r1, r2);
    const stopped = new AtomicState('stopped');

    const root = new CompoundState('root').addChildren(parallel, stopped).setInitial(parallel);

    // Outer parallel exits to stopped on PanicResetEvent, UNLESS r2a handles it via internal transition!
    parallel.addTransition(PanicResetEvent, stopped);

    let absorbedCount = 0;
    r2a.addInternalTransition(PanicResetEvent, {
      guard: () => absorbedCount === 0,
      action: () => {
        absorbedCount++;
      },
    });

    const chart = new Statechart({ root });
    chart.start();

    // First PanicResetEvent: r1 bubbles to parallel->stopped, r2a matches internal transition.
    // Because r2a is a proper descendant of parallel, r2a preempts parallel->stopped!
    chart.send(new PanicResetEvent());
    expect(absorbedCount).toBe(1);
    expect(chart.readIsIn(parallel, undefined)).toBe(true);
    expect(chart.readIsIn(stopped, undefined)).toBe(false);

    // Second PanicResetEvent: r2a guard is false, so both regions bubble to parallel->stopped!
    chart.send(new PanicResetEvent());
    expect(chart.readIsIn(parallel, undefined)).toBe(false);
    expect(chart.readIsIn(stopped, undefined)).toBe(true);

    chart.dispose();
  });

  it('supports deep entry from outside directly into a nested parallel region substate', () => {
    const outside = new AtomicState('outside');

    const r1a = new AtomicState('r1a');
    const r1b = new AtomicState('r1b');
    const r1 = new CompoundState('r1').addChildren(r1a, r1b).setInitial(r1a);

    const r2a = new AtomicState('r2a');
    const r2b = new AtomicState('r2b');
    const r2 = new CompoundState('r2').addChildren(r2a, r2b).setInitial(r2a);

    const parallel = new ParallelState('parallel').addRegions(r1, r2);
    const root = new CompoundState('root').addChildren(outside, parallel).setInitial(outside);

    // Deep entry directly into r1b; sibling r2 must still enter its initial r2a!
    outside.addTransition(RawPointerDownEvent, r1b);

    const chart = new Statechart({ root });
    chart.start();

    chart.send(new RawPointerDownEvent());
    expect(chart.readActiveAtomicStates(undefined)).toEqual([r1b, r2a]);
    expect(chart.readIsIn(parallel, undefined)).toBe(true);
    expect(chart.readIsIn(r1, undefined)).toBe(true);
    expect(chart.readIsIn(r2, undefined)).toBe(true);

    chart.dispose();
  });
});
