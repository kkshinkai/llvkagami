# Llvkagami Incremental Value

Context-isolated incremental value primitives with explicit dependency readers, bounded diff history buffers, reactions, and rollbackable transactions for TypeScript.

## Install

```bash
npm install @llvkagami/incremental-value
```

## Overview

- **Context & transactions**: `IncrementalContext`, `Transaction`, `ITransactionScope`, `Revision`
- **Values**: `IIncrementalValue`, `IIncrementalValueWithDiff`, `IWritableIncrementalValue`, `AbstractIncrementalValue`, `WritableValue`, `DisposableWritableValue`, `ComputedValue`, `ConstantValue`, `FromEventValue`
- **Explicit tracking & diffs**: `IReader`, `IReactionReader`, `WithDiff`, `RESET_VALUE`, `UNINITIALIZED`, `EMPTY_ARRAY`, `IEquatable`, `EqualityComparer`, `ComputeDiff`
- **Effects & scheduling**: `AbstractReaction`, `Autorun`, `Reaction`, `IScheduler`, `EventScheduler`

Detailed context-isolation rules, diff-history retention invariants, error-caching behavior, transaction rollback contracts, and examples are documented in the JSDoc comments shipped with the type declarations.

## Example

```ts
import { AbstractDisposable } from '@llvkagami/lifecycle';
import {
  Autorun,
  ComputedValue,
  ConstantValue,
  IncrementalContext,
  WritableValue,
  type IReader,
} from '@llvkagami/incremental-value';

class ViewportModel extends AbstractDisposable {
  public static readonly MIN_ZOOM = new ConstantValue(0.1);

  private readonly _context: IncrementalContext;
  private readonly _x: WritableValue<number>;
  private readonly _zoom: WritableValue<number>;
  private readonly _scaledX: ComputedValue<number>;

  public constructor(context: IncrementalContext) {
    super();
    this._context = context;
    this._x = new WritableValue(context, 0);
    this._zoom = new WritableValue(context, 1);
    this._scaledX = new ComputedValue(
      context,
      (reader) => this._x.read(reader) * Math.max(this._zoom.read(reader), ViewportModel.MIN_ZOOM.read(reader))
    );
  }

  public readScaledX(reader: IReader | undefined): number {
    return this._scaledX.read(reader);
  }

  public updateViewport(x: number, zoom: number): void {
    const tx = this._context.beginTransaction();
    try {
      this._x.set(x);
      if (zoom < ViewportModel.MIN_ZOOM.read(undefined)) {
        throw new RangeError('Zoom below minimum');
      }
      this._zoom.set(zoom);
      tx.commit();
    } finally {
      tx.dispose();
    }
  }
}

const context = new IncrementalContext();
const model = new ViewportModel(context);
const subscription = new Autorun(context, (reader) => {
  console.log(model.readScaledX(reader));
});
subscription.dispose();
model.dispose();
```

## License

[MIT](../../LICENSE)

Derived from [tldraw](https://github.com/tldraw/tldraw) (`packages/state`), Copyright (c) 2024 tldraw Inc., and [Visual Studio Code](https://github.com/microsoft/vscode) (`src/vs/base/common/observableInternal`), Copyright (c) Microsoft Corporation, both licensed under the MIT License.
