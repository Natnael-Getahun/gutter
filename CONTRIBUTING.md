# Contributing to Gutter

Gutter is a small, dependency-free, local-first EPUB reader. Contributions
that keep it quiet, readable and dependable are welcome.

## Before you start

- Open an issue for a bug or a proposed change first, especially for anything
  that touches the reader, library storage, notes or sync.
- Read `docs/architecture.md` and `docs/development.md` to understand the
  module layout and the no-dependencies rule.
- Follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Working locally

```sh
npm run build
npm run test
```

The build uses only Node's standard library (Node 20 or newer). The test
runner needs Node 22 or newer and Chrome (see `tests/README.md`). Do not add
runtime npm dependencies, and do not commit `dist/`, `node_modules/` or a
built `android/Gutter.apk`.

## Pull requests

- Keep changes focused and explain the reason in the pull request.
- Run `npm run build` and `npm test` before opening a pull request.
- Update `docs/` and `CHANGELOG.md` when behaviour, commands or file formats
  change.
- Do not include third-party reference screenshots, brand art or test books
  without a clear redistribution licence.
- By contributing, you agree your contribution is licensed under the MIT
  Licence in `LICENSE`.
