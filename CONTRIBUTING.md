# Contributing to Kuriko

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

## Reporting

- **Bugs and ideas:** open an issue. Say what you did, what you expected and what happened, with the version (`kuriko --version`).
- **Security problems:** never in a public issue. See [SECURITY.md](SECURITY.md).

## Pull requests

1. For anything bigger than a small fix, open an issue first, so we can agree the approach before you spend time on it.
2. Read the [rules that don't bend](README.md#rules-that-dont-bend) before changing `apps/gateway`, `packages/access` or `packages/adapters`. They're the product's security claim: a change that weakens one is a bug, even if the tests pass.
3. Run the checks (see [docs/development.md](docs/development.md)): `npm run typecheck`, `npm test`, and `npm run test:integration` with `npm run dev:up` running. If you changed `infra/terraform`, run `infra/terraform/check.sh` too. CI runs those, the end-to-end tests and the newcomer quickstart on every pull request.
4. Open an issue for any gaps you leave.

**Sign off every commit** (`git commit -s`). It adds a `Signed-off-by` line certifying the [Developer Certificate of Origin](https://developercertificate.org): that you wrote the change, or otherwise have the right to submit it under the project's licence.

By contributing, you agree your contribution is licensed under the [Apache License 2.0](LICENSE), like the rest of Kuriko.

## Adding a cloud, sign-in provider or data source

New cloud behaviour goes behind the interfaces in `packages/adapters/core`, and every adapter must pass `runAdapterContract` from `@kuriko/adapter-core`: that suite is how you know an adapter is done. The adapter's package exports `fromEnv`, which reads its own settings, and the gateway picks it by `KURIKO_CLOUD` from the list in `apps/gateway/src/clouds.ts`. Source runs on Node's type stripping, so use erasable TypeScript only (no enums, namespaces or parameter properties), end relative imports with `.ts`, and use `import type` for types.
