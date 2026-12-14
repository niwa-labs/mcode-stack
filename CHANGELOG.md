# Changelog

## Unreleased

- Export `@niwa-labs/mcode-stack/surface` and `@niwa-labs/mcode-stack/ui`,
  offering the `mcode-stack.reviews` `SURFACE_SOURCE` and `GLANCE_SLICE`
  with parallel-lens critical-path progress (prepare, parallel lenses, and
  optional human disposition under homogeneous `rounds`, `turns`, `steps`,
  or `lower-bound` units), historical medians computed from other completed
  `pr-review` runs at run, review-phase, and per-lens levels, and audience
  redaction.
- Add trusted `@niwa-labs/ui` screens `mcode-stack.reviews` (Reviews detail
  with P0–P3 verified findings, coverage gaps, and inline human disposition
  controls, Prepare & Launch, and Roles tabs, plus PR context panel) and
  `mcode-stack.pr`, and sync `scripts/check-boundaries.ts` and workspace
  overrides with `@niwa-labs/surface`, `@niwa-labs/ui`,
  `@niwa-labs/adapters`, `@niwa-labs/tui`, `@niwa-labs/client/lite`, and
  recent plugin packages, replacing `@niwa-labs/cockpit-sdk`.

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
