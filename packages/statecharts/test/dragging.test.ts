import { Autorun, ComputedValue } from '@llvkagami/incremental-value';
import { describe, expect, it } from 'vitest';
import {
  CancelEvent,
  NoteTool,
  PointerDownEvent,
  PointerMoveEvent,
  PointerUpEvent,
  StickyNote,
} from '../examples/dragging.js';
import { Statechart } from '../src/index.js';

describe('Sticky note drag example', () => {
  it('preserves the press offset, applies the first move and keeps the final position on release', () => {
    const root = new NoteTool();
    const chart = new Statechart({ root });
    const context = chart.getIncrementalContext();
    const note = new StickyNote(context, 80);
    const preview = new ComputedValue(context, reader =>
      chart.readIsIn(root.dragging, reader) ? note.readX(reader) : null);
    const snapshots: Array<number | null> = [];
    const subscription = new Autorun(context, reader => { snapshots.push(preview.read(reader)); });
    chart.start();
    chart.send(new PointerDownEvent(note, 100));
    chart.send(new PointerMoveEvent(103));
    expect(chart.readIsIn(root.dragging, undefined)).toBe(false);
    expect(note.readX(undefined)).toBe(80);
    chart.send(new PointerMoveEvent(105));
    expect(chart.readIsIn(root.dragging, undefined)).toBe(true);
    expect(note.readX(undefined)).toBe(85);
    chart.send(new PointerMoveEvent(130));
    chart.send(new PointerUpEvent());
    expect(note.readX(undefined)).toBe(110);
    expect(chart.readIsIn(root.dragging, undefined)).toBe(false);

    chart.send(new PointerDownEvent(note, 120));
    chart.send(new PointerMoveEvent(100));
    expect(note.readX(undefined)).toBe(90);
    chart.send(new CancelEvent());
    expect(note.readX(undefined)).toBe(110);
    expect(chart.readIsIn(root.dragging, undefined)).toBe(false);
    expect(snapshots).toEqual([null, 85, 110, null, 90, null]);
    subscription.dispose();
    chart.dispose();
  });

  it('isolates two charts sharing one definition and cancels active drags on stop or disposal', () => {
    const root = new NoteTool();
    const a = new Statechart({ root });
    const b = new Statechart({ root });
    const first = new StickyNote(a.getIncrementalContext(), 20);
    const second = new StickyNote(b.getIncrementalContext(), 40);
    a.start();
    b.start();
    a.send(new PointerDownEvent(first, 25));
    b.send(new PointerDownEvent(second, 45));
    b.send(new PointerMoveEvent(55));
    a.send(new PointerMoveEvent(20));
    expect([first.readX(undefined), second.readX(undefined)]).toEqual([15, 50]);
    a.stop();
    expect([first.readX(undefined), second.readX(undefined)]).toEqual([20, 50]);
    expect(a.readIsIn(root.dragging, undefined)).toBe(false);
    expect(b.readIsIn(root.dragging, undefined)).toBe(true);
    b.dispose();
    expect(second.readX(undefined)).toBe(40);
    expect(b.readIsIn(root.dragging, undefined)).toBe(false);
    a.dispose();
  });
});
