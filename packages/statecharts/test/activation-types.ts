// Checked by tsc. These definitions are intentionally never executed by Vitest.
import {
  AtomicState,
  CompoundState,
  type IStateContext,
  type IStateEnterContext,
  type IStateNodeOptions,
  Statechart,
} from '../src/index.js';

class Down {
  public readonly x = 10;
}

class Move {
  public readonly dx = 2;
}

interface IPress {
  readonly origin: number;
}

interface IDrag {
  readonly offset: number;
}

class Dragging extends AtomicState<IDrag> {
  protected override _onEnter(ctx: IStateEnterContext<IDrag>): void {
    ctx.getData().offset.toFixed();
  }

  protected override _onExit(ctx: IStateContext<IDrag>): void {
    ctx.getData().offset.toFixed();
  }
}

const idle = new AtomicState('idle');
const pressed = new AtomicState<IPress>('pressed');
const dragging = new Dragging('dragging');
const tool = new CompoundState('tool').addChildren(idle, pressed, dragging).setInitial(idle);

idle.addTransition(Down, pressed, { createData: (_ctx, down) => ({ origin: down.x }) });
pressed.addTransition(Move, dragging, {
  guard: (ctx, move) => ctx.getData().origin < move.dx,
  createData: (ctx, move) => ({ offset: move.dx - ctx.getData().origin }),
  action: (ctx) => ctx.getData().origin.toFixed(),
});
dragging.addInternalTransition(Move, {
  action: (ctx, move) => {
    ctx.getData().offset.toFixed(move.dx);
    // @ts-expect-error A drag cannot read press data.
    ctx.getData().origin;
  },
});

// @ts-expect-error A typed target always needs an incoming factory.
pressed.addTransition(Move, dragging);
// @ts-expect-error A guard does not replace a factory.
pressed.addTransition(Move, dragging, { guard: () => true });
pressed.addTransition(Move, dragging, {
  // @ts-expect-error Returning the source data cannot satisfy IDrag.
  createData: (ctx) => ctx.getData(),
});
pressed.addTransition(Move, dragging, {
  // @ts-expect-error The factory receives Move, not Down.
  createData: (_ctx, event: Down) => ({ offset: event.x }),
});
// @ts-expect-error Automatic edges must provide the same data as event-driven edges.
idle.addEventlessTransition(pressed);
// @ts-expect-error Delayed transitions must also supply data.
idle.addDelayedTransition(5, pressed);
// @ts-expect-error Completion transitions must also supply data.
tool.addCompletionTransition(pressed);
pressed.addTransition(Move, idle, {
  // @ts-expect-error Plain states do not consume data.
  createData: () => ({ origin: 0 }),
});
idle.addInternalTransition(Down, {
  // @ts-expect-error An internal transition keeps the same activation.
  createData: () => ({ origin: 0 }),
});

// No activation data or resources are available from a plain state's action.
idle.addInternalTransition(Down, {
  action: ctx => {
    // @ts-expect-error Calling getData on a plain state would throw at runtime.
    ctx.getData();
    // @ts-expect-error Resource registration belongs to the entry hook.
    ctx.register({ dispose: () => {} });
  },
});
const optional = new AtomicState<IPress | undefined>('optional');
idle.addTransition(Down, optional, {
  // @ts-expect-error Undefined marks a missing factory result, even in a union.
  createData: () => undefined,
});
new AtomicState<void>('plain', {
  // @ts-expect-error Plain states cannot declare a default data factory.
  createDefaultData: () => 1,
});
const options: IStateNodeOptions<IPress | null> = { createDefaultData: () => null };
const nullable = new AtomicState('nullable', options);
idle.addTransition(Down, nullable, { createData: () => null });
nullable.addInternalTransition(Down, { action: ctx => ctx.getData()?.origin.toFixed() });

class SessionState<T extends object> extends AtomicState<T> {
  protected override _onEnter(ctx: IStateEnterContext<T>): void {
    const session: T = ctx.getData();
    Object.keys(session);
  }
}
new SessionState<IDrag>('session');

const chart = new Statechart({ root: tool });
// @ts-expect-error Untracked reads also require an explicit reader argument.
chart.readIsIn(idle);
// @ts-expect-error Only exclusive states have one active child.
chart.readActiveChild(dragging, undefined);
// @ts-expect-error The configuration is an immutable snapshot.
chart.readActiveConfiguration(undefined).clear();
