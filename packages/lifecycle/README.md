# Llvkagami Lifecycle

Disposable lifecycle primitives for TypeScript.

## Install

```bash
npm install @llvkagami/lifecycle
```

## Overview

- **Core**: `IDisposable`, `AbstractDisposable`, `DisposableStore`, `disposeOnReturn`, `toDisposable`, `combinedDisposable`, `dispose`, `disposeIfDisposable`, `isDisposable`
- **Owned containers**: `MutableDisposable`, `DisposableMap`, `DisposableSet`
- **Reference counting**: `RefCountedDisposable`, `IReference`, `AbstractReferenceCollection`, `AsyncReferenceCollection`, `ImmortalReference`
- **Async helpers**: `thenIfNotDisposed`, `thenRegisterOrDispose`

Detailed usage notes, ownership rules, caveats, and examples are documented in the JSDoc comments shipped with the type declarations.

## Example

```ts
import {
  AbstractDisposable,
  MutableDisposable,
  toDisposable,
  type IDisposable,
} from '@llvkagami/lifecycle';

class Panel extends AbstractDisposable {
  private readonly _activeListener = this._register(new MutableDisposable());

  public constructor() {
    super();
    this._register(toDisposable(() => console.log('panel disposed')));
  }

  public setListener(subscription: IDisposable | undefined): void {
    this._activeListener.value = subscription;
  }
}
```

## License

[MIT](../../LICENSE)

Derived from [Visual Studio Code](https://github.com/microsoft/vscode) (`src/vs/base/common/lifecycle.ts`), Copyright (c) Microsoft Corporation, licensed under the MIT License.
