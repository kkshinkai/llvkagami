# @llvkagami/statecharts

Object-oriented Harel and W3C SCXML hierarchical and orthogonal statecharts integrated with `@llvkagami/lifecycle`, `@llvkagami/event`, and `@llvkagami/incremental-value`.

## Install

```bash
npm install @llvkagami/statecharts
```

## Example

```ts
import { IncrementalContext, WritableValue } from '@llvkagami/incremental-value';
import {
  AtomicState,
  CompoundState,
  ParallelState,
  Statechart,
} from '@llvkagami/statecharts';

class PointerDownEvent {
  public readonly x: number;
  public readonly y: number;

  public constructor(x: number, y: number) {
    this.x = x;
    this.y = y;
  }
}

class PointerMoveEvent {
  public readonly x: number;
  public readonly y: number;

  public constructor(x: number, y: number) {
    this.x = x;
    this.y = y;
  }
}

class PointerUpEvent {}

const context = new IncrementalContext();
const dragX = new WritableValue<number>(context, 0);
const dragY = new WritableValue<number>(context, 0);

const idle = new AtomicState('idle');
const dragging = new AtomicState('dragging');

idle.addTransition(PointerDownEvent, dragging, {
  action: (_ctx, event) => {
    dragX.set(event.x);
    dragY.set(event.y);
  },
});

dragging
  .addInternalTransition(PointerMoveEvent, {
    action: (_ctx, event) => {
      dragX.set(event.x);
      dragY.set(event.y);
    },
  })
  .addTransition(PointerUpEvent, idle);

const toolRegion = new CompoundState('tool').addChildren(idle, dragging).setInitial(idle);
const root = new ParallelState('editor').addRegion(toolRegion);

const chart = new Statechart({ root, context });
chart.start();

chart.send(new PointerDownEvent(10, 20));
chart.send(new PointerMoveEvent(45, 60));
chart.send(new PointerUpEvent());

chart.dispose();
```

## License

[MIT](../../LICENSE)

Original implementation of Harel and W3C SCXML hierarchical and orthogonal statecharts, Copyright (c) Kk Shinkai, licensed under the MIT License.
