# Llvkagami Incremental Value

Epoch-tracked incremental value primitives with explicit dependency readers, bounded diff history buffers, reactions, and rollbackable transactions for TypeScript.

## Install

```bash
npm install @llvkagami/incremental-value
```

## Overview

- **Values**: `IIncrementalValue`, `IIncrementalValueWithDiff`, `IWritableIncrementalValue`, `AbstractIncrementalValue`, `WritableValue`, `DisposableWritableValue`, `ComputedValue`, `ConstantValue`, `FromEventValue`
- **Explicit tracking & diffs**: `IReader`, `IReactionReader`, `WithDiff`, `RESET_VALUE`, `UNINITIALIZED`, `EMPTY_ARRAY`, `IEquatable`, `EqualityComparer`, `ComputeDiff`
- **Reactions & scheduling**: `Reaction`, `IScheduler`, `EventScheduler`
- **Transactions**: `Transaction`, `ITransactionScope`

Detailed epoch invariants, diff-history retention rules, error-caching behavior, transaction rollback contracts, and examples are documented in the JSDoc comments shipped with the type declarations.

## Example

```ts
import { AbstractDisposable } from '@llvkagami/lifecycle';
import {
  ComputedValue,
  Reaction,
  Transaction,
  WritableValue,
  type IReader,
} from '@llvkagami/incremental-value';

class ViewportModel extends AbstractDisposable {
  private readonly _x: WritableValue<number>;
  private readonly _zoom: WritableValue<number>;
  private readonly _scaledX: ComputedValue<number>;

  public constructor() {
    super();
    this._x = new WritableValue(0, { owner: this });
    this._zoom = new WritableValue(1, { owner: this });
    this._scaledX = new ComputedValue(
      (reader) => this._x.read(reader) * this._zoom.read(reader),
      { owner: this }
    );
  }

  public getScaledX(reader?: IReader): number {
    return this._scaledX.read(reader);
  }

  public updateViewport(x: number, zoom: number): void {
    const tx = new Transaction();
    try {
      this._x.set(x);
      if (zoom <= 0) {
        throw new RangeError('Zoom must be positive');
      }
      this._zoom.set(zoom);
      tx.commit();
    } finally {
      tx.dispose();
    }
  }
}

const model = new ViewportModel();
const subscription = Reaction.autorun((reader) => {
  console.log(model.getScaledX(reader));
});
subscription.dispose();
model.dispose();
```

## License

[MIT](../../LICENSE)

Derived from [tldraw](https://github.com/tldraw/tldraw) (`packages/state`), Copyright (c) 2024 tldraw Inc., and [Visual Studio Code](https://github.com/microsoft/vscode) (`src/vs/base/common/observableInternal`), Copyright (c) Microsoft Corporation, both licensed under the MIT License.
