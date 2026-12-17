# Changelog

## 0.4.2 — 2026-12-17

- Sync workspace boundary graph for `@niwa-labs/niwa-dev` and update
  dependencies to `@niwa-labs/niwa` `^0.10.6` and `@niwa-labs/niwa-pstack`
  `^0.7.0`.

## 0.4.1 — 2026-12-16

- Update repository metadata to `niwa-labs/niwa-mcode-stack` and update
  workspace lockfile to `@niwa-labs/niwa` `0.10.2`.

## 0.4.0 — 2026-12-16

- Rename the package to `@niwa-labs/niwa-mcode-stack` and migrate imports to
  `@niwa-labs/niwa/*` and `@niwa-labs/niwa-pstack`.
- Switch to an npm-backed lockfile with `dev:link` / `dev:unlink` for sibling
  checkout development, add clean-room tarball packaging and verification
  scripts, and add GitHub Actions OIDC trusted publishing.
- Support typed harness option blocks on review seats and keep the Jiachen
  integration fixture deterministic.

## 0.3.0 — 2026-12-14

- Add `mcode-stack.reviews` surface slice with parallel-lens critical-path
  progress and historical medians for Jiachen pull request reviews.
- Add trusted `@niwa-labs/ui` review and PR context screens and sync workspace
  boundary checks and overrides with recent Niwa and plugin packages.

## 0.2.0 — 2026-12-10

- Migrate the `pr-review` workflow and integration tests to explicit `niwa`
  client arguments and explicit step/branch keys across all four phases.
- Compact and paginate `mcode-stack.review.prepare` and
  `mcode-stack.review.context` with byte-bounded patch and window chunking
  and cursors, deduplicate context reads by `(side, path, line)` to prevent
  duplicate windows and false coverage gaps, install `@niwa-labs/history` in
  the `pstack` integration host, and sync workspace overrides and import
  boundaries across new harnesses and plugins.

## 0.1.0 — 2026-11-22

- Initial release of `@niwa-labs/mcode-stack`: local-only
  `mcode-stack/pr-review` four-phase workflow (`Prepare`, `Review`, `Verify`,
  `Outcome`) adapted from Jiachen's static pull-request review with
  `mcode-stack.roles`, `mcode-stack.review.prepare`, and
  `mcode-stack.review.context` actions, isolated reviewer and verifier
  sessions launched through Niwa session actions, anchor verification, and
  upstream provenance mapping.
