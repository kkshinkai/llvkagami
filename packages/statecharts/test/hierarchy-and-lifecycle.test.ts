import { toDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it } from 'vitest';
import {
  AtomicState,
  CompoundState,
  Statechart,
  type IStatechartContext,
  type IStateEnterContext,
} from '../src/index.js';

class AbstractInputEvent {
  public readonly timestamp: number;

  public constructor(timestamp: number) {
    this.timestamp = timestamp;
  }
}

class PointerDownEvent extends AbstractInputEvent {
  public readonly x: number;
  public readonly y: number;

  public constructor(x: number, y: number, timestamp: number = 0) {
    super(timestamp);
    this.x = x;
    this.y = y;
  }
}

class PointerMoveEvent extends AbstractInputEvent {
  public readonly x: number;
  public readonly y: number;

  public constructor(x: number, y: number, timestamp: number = 0) {
    super(timestamp);
    this.x = x;
    this.y = y;
  }
}

class PointerUpEvent extends AbstractInputEvent {
  public constructor(timestamp: number = 0) {
    super(timestamp);
  }
}

class EscapeKeyEvent {}

class CustomCounterState extends AtomicState {
  private _enterCount: number;
  private _exitCount: number;
  private _disposedCount: number;

  public constructor(id: string) {
    super(id);
    this._enterCount = 0;
    this._exitCount = 0;
    this._disposedCount = 0;
  }

  public getEnterCount(): number {
    return this._enterCount;
  }

  public getExitCount(): number {
    return this._exitCount;
  }

  public getDisposedCount(): number {
    return this._disposedCount;
  }

  protected override _onEnter(ctx: IStateEnterContext): void {
    this._enterCount++;
    ctx.register(
      toDisposable(() => {
        this._disposedCount++;
      }),
    );
  }

  protected override _onExit(_ctx: IStatechartContext): void {
    this._exitCount++;
  }
}

describe('Statechart hierarchy, priority, and activation lifecycle', () => {
  it('executes bottom-up exits, actions and top-down entries before committed cleanup', () => {
    const log: string[] = [];

    const s11 = new AtomicState('s11', {
      onEnter: (ctx) => {
        log.push('enter:s11');
        ctx.register(toDisposable(() => log.push('dispose:s11')));
      },
      onExit: () => log.push('exit:s11'),
    });

    const s1 = new CompoundState('s1', {
      onEnter: (ctx) => {
        log.push('enter:s1');
        ctx.register(toDisposable(() => log.push('dispose:s1')));
      },
      onExit: () => log.push('exit:s1'),
    })
      .addChild(s11)
      .setInitial(s11, () => log.push('init:s1'));

    const s21 = new AtomicState('s21', {
      onEnter: (ctx) => {
        log.push('enter:s21');
        ctx.register(toDisposable(() => log.push('dispose:s21')));
      },
      onExit: () => log.push('exit:s21'),
    });

    const s2 = new CompoundState('s2', {
      onEnter: (ctx) => {
        log.push('enter:s2');
        ctx.register(toDisposable(() => log.push('dispose:s2')));
      },
      onExit: () => log.push('exit:s2'),
    })
      .addChild(s21)
      .setInitial(s21, () => log.push('init:s2'));

    const root = new CompoundState('root', {
      onEnter: () => log.push('enter:root'),
      onExit: () => log.push('exit:root'),
    })
      .addChildren(s1, s2)
      .setInitial(s1);

    s11.addTransition(PointerDownEvent, s21, {
      action: () => log.push('action:s11->s21'),
    });

    const chart = new Statechart({ root });
    chart.start();

    expect(log).toEqual(['enter:root', 'enter:s1', 'init:s1', 'enter:s11']);
    expect(chart.readIsIn(root, undefined)).toBe(true);
    expect(chart.readIsIn(s1, undefined)).toBe(true);
    expect(chart.readIsIn(s11, undefined)).toBe(true);
    expect(chart.readIsIn(s2, undefined)).toBe(false);

    log.length = 0;
    chart.send(new PointerDownEvent(10, 20));

    expect(log).toEqual([
      'exit:s11',
      'exit:s1',
      'action:s11->s21',
      'enter:s2',
      'enter:s21',
      'dispose:s11',
      'dispose:s1',
    ]);
    expect(chart.readIsIn(root, undefined)).toBe(true);
    expect(chart.readIsIn(s1, undefined)).toBe(false);
    expect(chart.readIsIn(s2, undefined)).toBe(true);
    expect(chart.readIsIn(s21, undefined)).toBe(true);

    log.length = 0;
    chart.dispose();
    expect(log).toEqual(['exit:s21', 'exit:s2', 'exit:root', 'dispose:s21', 'dispose:s2']);
  });

  it('gives innermost states priority and bubbles to ancestors when guard returns false', () => {
    const idle = new AtomicState('idle');
    const pointing = new AtomicState('pointing');
    const dragging = new AtomicState('dragging');
    const cancelled = new AtomicState('cancelled');

    const activeGesture = new CompoundState('activeGesture')
      .addChildren(pointing, dragging)
      .setInitial(pointing);

    const root = new CompoundState('root')
      .addChildren(idle, activeGesture, cancelled)
      .setInitial(idle);

    idle.addTransition(PointerDownEvent, activeGesture);

    // Inner pointing only transitions to dragging if pointer moved > 4px; otherwise bubbles or stays.
    pointing.addTransition(PointerMoveEvent, dragging, {
      guard: (_ctx, ev) => Math.hypot(ev.x, ev.y) > 4,
    });

    // Parent handles EscapeKeyEvent for any substate unless inner overrides it.
    activeGesture.addTransition(EscapeKeyEvent, cancelled);
    // Suppose pointing overrides EscapeKeyEvent back to idle cleanly:
    pointing.addTransition(EscapeKeyEvent, idle);

    const chart = new Statechart({ root });
    chart.start();

    chart.send(new PointerDownEvent(0, 0));
    expect(chart.readIsIn(pointing, undefined)).toBe(true);

    // Guard returns false -> stays in pointing
    chart.send(new PointerMoveEvent(2, 1));
    expect(chart.readIsIn(pointing, undefined)).toBe(true);

    // Escape in pointing -> handled by inner pointing -> idle (does not bubble to activeGesture -> cancelled)
    chart.send(new EscapeKeyEvent());
    expect(chart.readIsIn(idle, undefined)).toBe(true);

    // Re-enter and cross drag threshold -> dragging
    chart.send(new PointerDownEvent(0, 0));
    chart.send(new PointerMoveEvent(10, 0));
    expect(chart.readIsIn(dragging, undefined)).toBe(true);

    // Escape in dragging -> bubbles to activeGesture -> cancelled
    chart.send(new EscapeKeyEvent());
    expect(chart.readIsIn(cancelled, undefined)).toBe(true);

    chart.dispose();
  });

  it('distinguishes external vs local ancestor-to-descendant transitions and zero-exit internal transitions', () => {
    const log: string[] = [];
    const childA = new AtomicState('childA', {
      onEnter: () => log.push('enter:childA'),
      onExit: () => log.push('exit:childA'),
    });
    const childB = new AtomicState('childB', {
      onEnter: () => log.push('enter:childB'),
      onExit: () => log.push('exit:childB'),
    });

    const parent = new CompoundState('parent', {
      onEnter: () => log.push('enter:parent'),
      onExit: () => log.push('exit:parent'),
    })
      .addChildren(childA, childB)
      .setInitial(childA);

    // Local transition: parent itself is NOT exited or re-entered
    parent.addTransition(PointerDownEvent, childB, {
      kind: 'local',
      action: () => log.push('local-action'),
    });

    // External transition from parent to childA: parent IS exited and re-entered
    parent.addTransition(PointerUpEvent, childA, {
      kind: 'external',
      action: () => log.push('external-action'),
    });

    // Internal transition matching base class AbstractInputEvent when not handled by others
    let moveCount = 0;
    childB.addInternalTransition(PointerMoveEvent, {
      action: () => {
        moveCount++;
        log.push(`internal:${moveCount}`);
      },
    });

    const chart = new Statechart({ root: parent });
    chart.start();
    log.length = 0;

    chart.send(new PointerDownEvent(1, 2));
    expect(log).toEqual(['exit:childA', 'local-action', 'enter:childB']);

    log.length = 0;
    chart.send(new PointerMoveEvent(5, 6));
    chart.send(new PointerMoveEvent(7, 8));
    expect(log).toEqual(['internal:1', 'internal:2']);

    log.length = 0;
    chart.send(new PointerUpEvent());
    expect(log).toEqual([
      'exit:childB',
      'exit:parent',
      'external-action',
      'enter:parent',
      'enter:childA',
    ]);

    chart.dispose();
  });

  it('supports OOP state subclasses and external self-transitions with clean per-entry disposal', () => {
    const counterState = new CustomCounterState('counter');
    counterState.addTransition(PointerDownEvent, counterState);

    const root = new CompoundState('root').addChild(counterState).setInitial(counterState);
    const chart = new Statechart({ root });
    chart.start();

    expect(counterState.getEnterCount()).toBe(1);
    expect(counterState.getExitCount()).toBe(0);
    expect(counterState.getDisposedCount()).toBe(0);

    chart.send(new PointerDownEvent(0, 0));
    expect(counterState.getEnterCount()).toBe(2);
    expect(counterState.getExitCount()).toBe(1);
    expect(counterState.getDisposedCount()).toBe(1);

    chart.dispose();
    expect(counterState.getExitCount()).toBe(2);
    expect(counterState.getDisposedCount()).toBe(2);
  });
});
