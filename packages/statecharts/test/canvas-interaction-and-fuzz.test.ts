import { IncrementalContext, WritableValue } from '@llvkagami/incremental-value';
import { toDisposable } from '@llvkagami/lifecycle';
import { describe, expect, it } from 'vitest';
import {
  AtomicState,
  CompoundState,
  ParallelState,
  Statechart,
  VirtualTimerScheduler,
} from '../src/index.js';

class SpaceDownEvent {}
class SpaceUpEvent {}
class ToolSelectEvent {
  public readonly tool: 'select' | 'connector';

  public constructor(tool: 'select' | 'connector') {
    this.tool = tool;
  }
}
class PointerDownCanvasEvent {
  public readonly x: number;
  public readonly y: number;

  public constructor(x: number, y: number) {
    this.x = x;
    this.y = y;
  }
}
class PointerMoveCanvasEvent {
  public readonly x: number;
  public readonly y: number;
  public readonly nearViewportEdge: boolean;

  public constructor(x: number, y: number, nearViewportEdge: boolean) {
    this.x = x;
    this.y = y;
    this.nearViewportEdge = nearViewportEdge;
  }
}
class PointerUpCanvasEvent {}
class EdgeScrollStartInternalEvent {}
class EdgeScrollStopInternalEvent {}

function assertValidConfiguration(
  chart: Statechart,
  root: CompoundState | ParallelState,
): void {
  const active = chart.readActiveConfiguration(undefined);
  expect(active.has(root)).toBe(true);

  for (const state of active) {
    const parent = state.getParent();
    if (parent !== null) {
      expect(active.has(parent)).toBe(true);
    }
    if (state instanceof CompoundState) {
      let activeChildCount = 0;
      for (const child of state.getChildren()) {
        if (active.has(child)) {
          activeChildCount++;
        }
      }
      expect(activeChildCount).toBe(1);
    } else if (state instanceof ParallelState) {
      for (const region of state.getChildren()) {
        expect(active.has(region)).toBe(true);
      }
    }
  }
}

describe('Canvas multi-region interaction model and deterministic statechart fuzzing', () => {
  it('models temporary Spacebar hand-pan with history restoration alongside orthogonal edge-scrolling', () => {
    const context = new IncrementalContext();
    const timer = new VirtualTimerScheduler();
    const cameraX = new WritableValue<number>(context, 0);

    // Region 1: Edge scrolling subsystem
    const edgeIdle = new AtomicState('edgeIdle');
    const edgeScrolling = new AtomicState('edgeScrolling');
    edgeScrolling.addDelayedTransition(
      16,
      edgeScrolling,
      {
        action: () => {
          cameraX.set(cameraX.read(undefined) + 10);
        },
      },
    );
    edgeIdle.addTransition(EdgeScrollStartInternalEvent, edgeScrolling);
    edgeScrolling.addTransition(EdgeScrollStopInternalEvent, edgeIdle);
    const edgeRegion = new CompoundState('edgeRegion')
      .addChildren(edgeIdle, edgeScrolling)
      .setInitial(edgeIdle);

    // Region 2: Tool hierarchy with shallow history so temporary Spacebar pan returns to active tool
    const selectIdle = new AtomicState('selectIdle');
    const selectMarquee = new AtomicState('selectMarquee', {
      onExit: (ctx) => ctx.raise(new EdgeScrollStopInternalEvent()),
    });
    selectIdle.addTransition(PointerDownCanvasEvent, selectMarquee);
    selectMarquee
      .addInternalTransition(PointerMoveCanvasEvent, {
        action: (ctx, ev) => {
          if (ev.nearViewportEdge && !ctx.readIsIn(edgeScrolling, undefined)) {
            ctx.raise(new EdgeScrollStartInternalEvent());
          } else if (!ev.nearViewportEdge && ctx.readIsIn(edgeScrolling, undefined)) {
            ctx.raise(new EdgeScrollStopInternalEvent());
          }
        },
      })
      .addTransition(PointerUpCanvasEvent, selectIdle);

    const selectTool = new CompoundState('selectTool')
      .addChildren(selectIdle, selectMarquee)
      .setInitial(selectIdle);

    const connectorIdle = new AtomicState('connectorIdle');
    const connectorTool = new CompoundState('connectorTool')
      .addChild(connectorIdle)
      .setInitial(connectorIdle);

    const persistentTools = new CompoundState('persistentTools')
      .addChildren(selectTool, connectorTool)
      .setInitial(selectTool);
    const previousToolHistory = persistentTools.createHistoryState(
      'previousTool',
      'shallow',
      selectTool,
    );

    selectTool.addTransition(ToolSelectEvent, connectorTool, {
      guard: (_ctx, ev) => ev.tool === 'connector',
    });
    connectorTool.addTransition(ToolSelectEvent, selectTool, {
      guard: (_ctx, ev) => ev.tool === 'select',
    });

    const tempHandPan = new AtomicState('tempHandPan');
    persistentTools.addTransition(SpaceDownEvent, tempHandPan);
    tempHandPan.addTransition(SpaceUpEvent, previousToolHistory);

    const modeRegion = new CompoundState('modeRegion')
      .addChildren(persistentTools, tempHandPan)
      .setInitial(persistentTools);

    const root = new ParallelState('canvasRoot').addRegions(edgeRegion, modeRegion);
    const chart = new Statechart({ root, context, timerScheduler: timer });
    chart.start();

    assertValidConfiguration(chart, root);

    // Switch to connector tool, hold Spacebar -> tempHandPan, release Spacebar -> restores connectorTool!
    chart.send(new ToolSelectEvent('connector'));
    expect(chart.readIsIn(connectorTool, undefined)).toBe(true);
    chart.send(new SpaceDownEvent());
    expect(chart.readIsIn(tempHandPan, undefined)).toBe(true);
    chart.send(new SpaceUpEvent());
    expect(chart.readIsIn(connectorTool, undefined)).toBe(true);

    // Switch back to selectTool, drag marquee near viewport edge -> triggers 16ms edge-scroll ticks!
    chart.send(new ToolSelectEvent('select'));
    chart.send(new PointerDownCanvasEvent(10, 10));
    chart.send(new PointerMoveCanvasEvent(795, 10, true));
    expect(chart.readIsIn(edgeScrolling, undefined)).toBe(true);

    timer.advanceBy(48);
    expect(cameraX.read(undefined)).toBe(30);
    assertValidConfiguration(chart, root);

    // Releasing pointer exits selectMarquee, which raises EdgeScrollStopInternalEvent in same macrostep!
    chart.send(new PointerUpCanvasEvent());
    expect(chart.readIsIn(selectIdle, undefined)).toBe(true);
    expect(chart.readIsIn(edgeIdle, undefined)).toBe(true);
    expect(timer.getPendingCount()).toBe(0);

    chart.dispose();
  });

  it('preserves strict Harel/SCXML configuration and disposable-balance invariants across 20 deterministic fuzz seeds', () => {
    class EvA {}
    class EvB {}
    class EvC {}
    class EvD {}
    class EvE {}
    const eventFactories: Array<() => object> = [
      () => new EvA(),
      () => new EvB(),
      () => new EvC(),
      () => new EvD(),
      () => new EvE(),
    ];

    for (let seed = 1; seed <= 20; seed++) {
      let rng = seed * 2654435761;
      const nextRand = (): number => {
        rng ^= rng << 13;
        rng ^= rng >>> 17;
        rng ^= rng << 5;
        return (rng >>> 0) / 4294967296;
      };

      const scheduler = new VirtualTimerScheduler();
      let liveDisposables = 0;
      const trackLifecycle = {
        onEnter: (ctx: { register: <T extends { dispose(): void }>(d: T) => T }) => {
          liveDisposables++;
          ctx.register(
            toDisposable(() => {
              liveDisposables--;
            }),
          );
        },
      };

      const a1 = new AtomicState('a1', trackLifecycle);
      const a2 = new AtomicState('a2', trackLifecycle);
      const r1 = new CompoundState('r1', trackLifecycle).addChildren(a1, a2).setInitial(a1);

      const b1 = new AtomicState('b1', trackLifecycle);
      const b2 = new AtomicState('b2', trackLifecycle);
      const r2 = new CompoundState('r2', trackLifecycle).addChildren(b1, b2).setInitial(b1);

      const par = new ParallelState('par', trackLifecycle).addRegions(r1, r2);
      const solo1 = new AtomicState('solo1', trackLifecycle);
      const solo2 = new AtomicState('solo2', trackLifecycle);
      const group = new CompoundState('group', trackLifecycle)
        .addChildren(par, solo1)
        .setInitial(par);
      const deepHist = group.createHistoryState('deepH', 'deep', a1);
      const shallowHist = group.createHistoryState('shallowH', 'shallow', par);

      const root = new CompoundState('root', trackLifecycle)
        .addChildren(group, solo2)
        .setInitial(group);

      a1.addTransition(EvA, a2).addDelayedTransition(25, a2);
      a2.addTransition(EvB, a1).addInternalTransition(EvC, { action: () => {} });
      b1.addTransition(EvA, b2).addTransition(EvC, solo1);
      b2.addTransition(EvB, b1);
      solo1.addTransition(EvD, par).addDelayedTransition(40, solo2);
      group.addTransition(EvE, solo2);
      solo2
        .deferEvent(EvC)
        .addTransition(EvA, deepHist)
        .addTransition(EvB, shallowHist);

      const chart = new Statechart({ root, timerScheduler: scheduler });
      chart.start();

      for (let step = 0; step < 80; step++) {
        assertValidConfiguration(chart, root);
        expect(liveDisposables).toBe(chart.readActiveConfiguration(undefined).size);

        if (nextRand() < 0.25) {
          scheduler.advanceBy(Math.floor(nextRand() * 35));
        } else {
          const idx = Math.floor(nextRand() * eventFactories.length);
          chart.send(eventFactories[idx]!());
        }
      }

      assertValidConfiguration(chart, root);
      expect(liveDisposables).toBe(chart.readActiveConfiguration(undefined).size);

      chart.dispose();
      expect(chart.readActiveConfiguration(undefined).size).toBe(0);
      expect(liveDisposables).toBe(0);
      expect(scheduler.getPendingCount()).toBe(0);
    }
  });
});
