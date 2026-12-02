# AGENTS.md

## Language

Everything in this repository—source code, comments, JSDoc, documentation, tests, and commit messages—must be written in English.

## Repository layout

- Package manager: `pnpm` workspace with TypeScript packages under `packages/*`, scoped as `@llvkagami/*`.
- Initial package versions start at `0.0.0-alpha.1` (`0.0.0-alpha.N` prerelease series).
- Pure ESM packages built directly with `tsc` (`tsconfig.build.json`) and tested with `vitest`.
- Future Rust packages may live alongside TypeScript packages; keep root tooling clean and language-agnostic.

## License and file headers

- The repository is licensed under the MIT License (`LICENSE` at root).
- Do not add per-file copyright or license headers to source files.
- State the license and any upstream copyright/origin attribution in each package's `README.md` under `## License`, and mirror derived package attributions under `## License` in the root `README.md`.

## Code and API style

Follow Visual Studio Code and Java conventions:

- **Visibility and naming**: use explicit TypeScript access modifiers (`public`, `protected`, `private`), and prefix `private` and `protected` members with `_`. Do not use ES `#private` fields.
- **Interfaces**: use the `I` prefix where idiomatic in VS Code (e.g. `IDisposable`).
- **Abstract base classes**: use the `Abstract*` prefix (e.g. `AbstractDisposable`) so base classes are explicit and avoid colliding with standard globals such as TC39 `Disposable`.
- **Constructors**: use standard public constructors (`new Foo(...)`) normally. Do not artificially hide `new` behind static `create()` wrappers. Introduce static factory methods (`from*`, `of`, `create`, etc.) only when they carry distinct semantics (such as conversion from another type, returning shared/cached instances, or disambiguating multiple construction shapes).
- **Formatting**: 2-space indentation, single quotes, semicolons, LF line endings.
- **Layering direction**:
  - Low-level imperative/host interactions use VS Code-style `Event<T>` / `Emitter<T>` (`onDid*` / `onWill*`).
  - Upper-layer reactive and store libraries use explicit reader style and immutable values (without restricting values to plain objects).

## Documentation

- Put thorough API explanations, ownership rules, edge-case caveats, and concrete `@example` blocks directly in source JSDoc comments so they are emitted into `.d.ts` files.
- Keep `README.md` files concise, and always use `npm` (e.g. `npm install`) for install examples in public package documentation rather than assuming readers use `pnpm`.

## Verification

Before finishing any change, run from the repository root:

```bash
pnpm typecheck
pnpm build
pnpm test
```
