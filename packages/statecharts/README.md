# @llvkagami/statecharts

Object-oriented Harel and W3C SCXML hierarchical and orthogonal statecharts integrated with `@llvkagami/lifecycle`, `@llvkagami/event`, and `@llvkagami/incremental-value`.

## Install

```bash
npm install @llvkagami/statecharts @llvkagami/incremental-value
```

## Drag a sticky note

Give the model and the chart the same `IncrementalContext`. The model owns a stable
position cell. The chart owns the active states. A preview can subscribe to both.

```ts
import { Autorun, IncrementalContext, WritableValue } from '@llvkagami/incremental-value';
import { AtomicState, CompoundState, Statechart } from '@llvkagami/statecharts';

class PointerPosition {
  public readonly x: number;

  public constructor(x: number) {
    this.x = x;
  }
}

class Down extends PointerPosition {}
class Move extends PointerPosition {}
class Up {}
class Cancel {}

interface IPress {
  readonly origin: number;
  readonly initialX: number;
}

const context = new IncrementalContext();
const x = new WritableValue(context, 80);
const idle = new AtomicState('idle');
const pressed = new AtomicState<IPress>('pressed');
const dragging = new AtomicState<IPress>('dragging', {
  onEnter: ctx => {
    const move = ctx.getEvent();
    const press = ctx.getData();
    if (move instanceof Move) {
      x.set(press.initialX + move.x - press.origin);
    }
  },
  onExit: ctx => {
    if (!(ctx.getEvent() instanceof Up)) {
      x.set(ctx.getData().initialX);
    }
  },
});

idle.addTransition(Down, pressed, {
  createData: (_ctx, down) => ({ origin: down.x, initialX: x.read(undefined) }),
});
pressed.addTransition(Move, dragging, {
  guard: (ctx, move) => Math.abs(move.x - ctx.getData().origin) >= 4,
  createData: ctx => ctx.getData(),
});
dragging.addInternalTransition(Move, {
  action: (ctx, move) => x.set(ctx.getData().initialX + move.x - ctx.getData().origin),
});
pressed.addTransition(Up, idle).addTransition(Cancel, idle);
dragging.addTransition(Up, idle).addTransition(Cancel, idle);

const root = new CompoundState('tool').addChildren(idle, pressed, dragging).setInitial(idle);
const chart = new Statechart({ root, context });
chart.start();
const preview = new Autorun(context, reader => {
  console.log(chart.readIsIn(dragging, reader) ? x.read(reader) : null);
});

chart.send(new Down(100));
chart.send(new Move(105)); // 85, including the move that crossed the threshold
chart.send(new Move(112)); // 92
chart.send(new Cancel());  // null, with x restored to 80
preview.dispose();
chart.dispose();
```

## Definition and lifetime

Finish wiring children, history and transitions before the first `new Statechart`.
Successful validation seals the tree. Multiple interpreters can share it. Each owns
its activations and resources. Use `stop()` to allow restart and `dispose()` for final cleanup.

## Reading and changing state

- Pass `reader` to track a dependency and `undefined` for an untracked read. Use
  `readIsIn` for membership and `readActivationId` to distinguish re-entry.
- Use `readActiveChild` for a compound state. `readActiveAtomicStates`,
  `readActivePaths` and `readActiveConfiguration` cover parallel regions.
- Use `send` for transitions. A selected edge's `createData` can reuse immutable
  input or build a new session. Use `createDefaultData` for implicit entry and history.
  Only data states can call `ctx.getData()`. A factory must return a defined value.
- Exit hooks run before actions and entries. The outermost commit releases retired
  resources and reports transitions before reactive effects run. Abort restores the
  previous configuration and releases provisional resources. Only writes in the same
  incremental context roll back automatically.

## Migration

Rename `StateNodeOptions` to `IStateNodeOptions`. Replace `chart.isIn(node)` and `ctx.isIn(node)` with
`readIsIn(node, undefined)` on the same receiver. To check whether the chart is running,
read the root's membership. Pass a reader instead of `undefined` in a reactive computation.

## Examples

The [complete tool](examples/dragging.ts) separates a reusable state class from each
drag session. Its [tests](test/dragging.test.ts) observe the preview across consecutive
drags and verify that two charts can share the same state definitions.

The [note board](examples/board-drag.ts) adds `@llvkagami/incremental-store`.
The note and its arrow share the `shape` table. Both follow one preview cell during
a drag. Cancel discards the preview. Drop commits position and column membership in
one explicit store transaction. The [board tests](test/board-drag.test.ts) exercise
undo, cancellation and a rejected drop.

Use `ctx.register` for activation resources. Ending a history group there can miss
the final write because disposal precedes Store notifications. The board avoids
that ordering dependency by writing the document only on drop.

## License

[MIT](../../LICENSE)

Original implementation of Harel and W3C SCXML hierarchical and orthogonal statecharts, Copyright (c) Kk Shinkai, licensed under the MIT License.
