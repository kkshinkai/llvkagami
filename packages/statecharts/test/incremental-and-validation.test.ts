import { Autorun, ComputedValue, IncrementalContext, WritableValue } from '@llvkagami/incremental-value';
import { describe, expect, it } from 'vitest';
import {
  AtomicState,
  CompoundState,
  FinalState,
  ParallelState,
  Statechart,
  StatechartValidationError,
} from '../src/index.js';

class BeginDragEvent {}
class MoveDragEvent {
  public readonly dx: number;

  public constructor(dx: number) {
    this.dx = dx;
  }
}
class EndDragEvent {}

describe('IncrementalContext integration and structural validation', () => {
  it('batches state transitions and WritableValue updates atomically and avoids recomputing readIsIn on internal steps', () => {
    const context = new IncrementalContext();
    const positionX = new WritableValue<number>(context, 0);

    const idle = new AtomicState('idle');
    const dragging = new AtomicState('dragging');
    const root = new CompoundState('root').addChildren(idle, dragging).setInitial(idle);

    idle.addTransition(BeginDragEvent, dragging, {
      action: () => {
        positionX.set(10);
      },
    });
    dragging
      .addInternalTransition(MoveDragEvent, {
        action: (_ctx, ev) => {
          positionX.set(positionX.read(undefined) + ev.dx);
        },
      })
      .addTransition(EndDragEvent, idle);

    const chart = new Statechart({ root, context });

    let isDraggingEvalCount = 0;
    const isDraggingLabel = new ComputedValue<string>(context, (reader) => {
      isDraggingEvalCount++;
      return chart.readIsIn(dragging, reader) ? 'active' : 'inactive';
    });

    const snapshots: Array<{ label: string; x: number }> = [];
    const autorun = new Autorun(context, (reader) => {
      snapshots.push({
        label: isDraggingLabel.read(reader),
        x: positionX.read(reader),
      });
    });

    chart.start();
    expect(snapshots).toEqual([{ label: 'inactive', x: 0 }]);
    expect(isDraggingEvalCount).toBe(1);

    // BeginDragEvent mutates BOTH active state (idle -> dragging) AND positionX (0 -> 10) in ONE transaction!
    snapshots.length = 0;
    chart.send(new BeginDragEvent());
    expect(snapshots).toEqual([{ label: 'active', x: 10 }]);
    expect(isDraggingEvalCount).toBe(2);

    // 50 high-frequency internal MoveDragEvent steps: positionX changes, but isDraggingLabel NEVER recomputes!
    snapshots.length = 0;
    for (let i = 0; i < 50; i++) {
      chart.send(new MoveDragEvent(2));
    }
    expect(positionX.read(undefined)).toBe(110);
    expect(isDraggingEvalCount).toBe(2);
    expect(snapshots).toHaveLength(50);

    chart.send(new EndDragEvent());
    expect(isDraggingEvalCount).toBe(3);
    expect(isDraggingLabel.read(undefined)).toBe('inactive');

    autorun.dispose();
    chart.dispose();
  });

  it('rejects malformed statechart definitions with StatechartValidationError', () => {
    // 1. Empty CompoundState
    const emptyCompound = new CompoundState('empty');
    expect(() => new Statechart({ root: emptyCompound })).toThrow(StatechartValidationError);

    // 2. CompoundState missing setInitial()
    const c1 = new AtomicState('c1');
    const noInitial = new CompoundState('noInitial').addChild(c1);
    expect(() => new Statechart({ root: noInitial })).toThrow(StatechartValidationError);

    // 3. Cross-orthogonal-sibling-region transition
    const a1 = new AtomicState('a1');
    const regionA = new CompoundState('regionA').addChild(a1).setInitial(a1);
    const b1 = new AtomicState('b1');
    const regionB = new CompoundState('regionB').addChild(b1).setInitial(b1);
    a1.addTransition(BeginDragEvent, b1);
    const badParallel = new ParallelState('badParallel').addRegions(regionA, regionB);
    expect(() => new Statechart({ root: badParallel })).toThrow(StatechartValidationError);

    // 4. Outgoing transition on FinalState
    const done = new FinalState('done');
    const target = new AtomicState('target');
    expect(() => done.addTransition(BeginDragEvent, target)).toThrow(StatechartValidationError);

    // 5. Infinite eventless loop detection
    const loopA = new AtomicState('loopA');
    const loopB = new AtomicState('loopB');
    loopA.addEventlessTransition(loopB);
    loopB.addEventlessTransition(loopA);
    const loopRoot = new CompoundState('loopRoot').addChildren(loopA, loopB).setInitial(loopA);
    const loopChart = new Statechart({ root: loopRoot });
    expect(() => loopChart.start()).toThrow(/exceeded/);
    loopChart.dispose();
  });
});
