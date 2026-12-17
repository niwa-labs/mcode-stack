# MCode Stack for Niwa

`@niwa-labs/niwa-mcode-stack` provides Jiachen's static pull-request review workflow (`mcode-stack/pr-review`) on commits that are already present in a local Git checkout.

Version 0.4.2 is the current release. The [changelog](CHANGELOG.md) lists every version from the first.

## Install from npm

```sh
bun add @niwa-labs/niwa @niwa-labs/niwa-mcode-stack
```

The public entry exports `mcodeStack(options)`, the `PR_REVIEW` catalog identity, the `ReviewRoles`, `ReviewInput` and `ReviewResult` schemas and their TypeScript types, and the `Lens` names. Install the plugin before `workflow`, with the host's sessions and requests available. Include the configured harness ids in the host's session registry. For example, in a host that also loads pstack:

```ts
import { defaultComposition } from "@niwa-labs/niwa";
import { addressingOf, pstack } from "@niwa-labs/niwa-pstack";
import { mcodeStack } from "@niwa-labs/niwa-mcode-stack";

// Use the home, forge options, pstack roles and harness bindings of your host.
// The example uses configured Pi installations named pi-review, pi-contracts and pi-verify.
const base = defaultComposition({
  home,
  harnesses,
  workflow: { harnesses: harnesses.ids() },
});

export default [
  ...base.filter(({ name }) => name !== "workflow"),
  ...pstack({ bind: addressingOf(base), forge, roles: pstackRoles }),
  mcodeStack({
    roles: {
      reviewer: { harness: "pi-review" },
      verifier: { harness: "pi-verify" },
      lenses: { contracts: { harness: "pi-contracts" } },
    },
  }),
  ...base.filter(({ name }) => name === "workflow"),
];
```

Each seat can set a supported `model` and `effort`. Specialist overrides select a harness independently of the default reviewer and the verifier. The verifier always works in a fresh session. The review uses Niwa's Niwa-only tool policy for every seat. Choose harness installations that advertise `control.tools.niwaOnly`, such as Pi or Claude SDK. An unsupported role contributes a coverage gap before its session can start. Claude SDK receives one short readiness turn to name the session before the review payload is sent once as a structured question.

Find the workflow with `workflow.list` using `builtin.plugin === "mcode-stack"` and `builtin.name === "pr-review"`. Start it with `workflow.start` using the returned `id` and `args`:

```json
{
  "repo": "/absolute/canonical/path/to/checkout",
  "base": "main",
  "head": "topic",
  "title": "Preserve the saved settings key",
  "description": "Optional change description",
  "askHuman": false
}
```

`base` and `head` accept local Git commit refs or commit ids. The workflow pins both to commit ids, finds their unique merge base, and compares that commit to head. Query `workflow.inspect` for phase progress, or `workflow.wait` for the typed result.

## Review phases

1. **Prepare** reads Git objects from the target checkout without checking out a revision or fetching refs. It keeps the base, merge base and head ids. Merge-base `.mcode-review.md` supplies review notes. S/M uses the general lens. L/XL runs behavior, contracts, security, cross-feature impact and duplication concurrently.
2. **Review** provides each lens with bounded, file-by-file patches as data. Reviewers can request one additional round of bounded source windows from the exact Git objects. The workflow matches finding anchors against changed lines on the correct side of the patch. Coverage records which paths each lens acknowledged.
3. **Verify** asks a separate session to confirm, reject or mark each P0/P1 candidate uncertain. The verifier can request pinned source windows and supplies its own severity. Rejected candidates remain visible in the result under `rejected`.
4. **Outcome** computes `pass` (0), `request_changes` (10), or `needs_human` (11). A blocker needs a P0/P1 finding introduced by the PR, a static failure trace and independent confirmation at P0/P1. A confirmed blocker requests changes. Coverage gaps, unresolved material evidence or human questions require a human outcome when there is no confirmed blocker. `askHuman: true` requests a typed disposition and records it with the original verdict. Every outcome is local to the Niwa run.

Each review session starts in the empty `mcode-stack-review` directory under the Niwa home, outside the checkout. Niwa-only mode disables built-in harness tools, and the session receives no repository actions through Niwa. The empty project box adds no project writes or extra network destinations. Niwa keeps the harness's installation profile for its own process and model connectivity. The workflow gets Git data through repository-scoped, read-only Niwa actions. It leaves the checkout, refs and remotes as they were. The configured harness sends the review payload to its model provider.

Patches containing NUL bytes or non-UTF-8 content, lock files and identical-content renames are listed separately as mechanically skipped. A file patch above 64 KiB, input inventory above 1,000 changed paths, patches beyond the 1 MiB preparation budget, missing source, failed model sessions and missing reviewer or verifier answers are visible gaps. They cannot yield a pass. Small and medium classification follows the upstream default file/byte cutoffs for reviewable text. Oversized files use conservative XL classification since the full patch size is unavailable. The workflow keeps its evidence claims at levels 1–3 because a local static review does not execute the PR.

## Upstream scope

This release adapts the local PR review procedure and the prepare, lens, verifier and deterministic verdict parts of Jiachen's CI workflow. It includes the six lens checklists, merge-base review notes, path evidence, coverage and human handoff. The map links the precise upstream ranges shipped in this snapshot to their adaptations.

Later Jiachen procedures include forge PR lookup and fetch, project profiles and custom thresholds, stack-specific references, patch fingerprints and reuse across pushes, comment and thread reconciliation, three-round escalation, quiz and grading, repository-level tuning, language packs, CI adapters, and publication. Jiachen's other day-to-day practices and the other MCode Stack collections are outside this release.

Adapted from [MiniMax-AI/mcode-stack](https://github.com/MiniMax-AI/mcode-stack/tree/0db1b4fb3b6270e173080d87b72c28516b299ddd), copyright 2026 MiniMax Code, under the MIT license. The original license and source metadata are under [upstream](packages/mcode-stack/upstream/). New Niwa library code is MIT-licensed by Niwa Labs contributors.

## Releases

Tagging `v<version>` on `main` triggers [`.github/workflows/release.yml`](.github/workflows/release.yml), which validates package boundaries, types, tests, upstream provenance mapping, secret scanning, clean-room tarball installation, publishes `@niwa-labs/niwa-mcode-stack` to npmjs.org via GitHub Actions OIDC trusted publishing, and creates the GitHub Release from `CHANGELOG.md`.

## Local checks

To develop against sibling `../niwa`, `../plugins`, and `../pstack` checkouts before publishing, run `bun run dev:link` (and `bun run dev:unlink` before committing).

```sh
bun install
bun run typecheck
bun test
bun run check:boundaries
bun packages/mcode-stack/scripts/upstream-map.ts check
```

The integration tests start a Niwa host containing both libraries and use real local Git commits with scripted harnesses. They record the diff and merge base passed to review, concurrent specialist starts, verifier source inspection, and the local operator outcome.
