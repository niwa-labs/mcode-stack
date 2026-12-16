import { mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { action, actionRef } from "@niwa-labs/niwa/core";
import { BUILTIN_WORKFLOW, plugin } from "@niwa-labs/niwa/plugin";
import type { Plugin } from "@niwa-labs/niwa/plugin";
import { GLANCE_SLICE, SURFACE_SOURCE, UI_MODULE } from "@niwa-labs/niwa/surface/contract";
import { z } from "zod";

import { PrepareInput, PrepareResult, ReadInput, ReadResult } from "./contracts.ts";
import { prepare, readContext } from "./review-git.ts";
import { ReviewEnvironment, ReviewRoles } from "./roles.ts";
import { createMcodeStackSurface } from "./surface.ts";

export { ReviewInput, ReviewResult } from "./contracts.ts";
export { Lens, ReviewRoles, Seat } from "./roles.ts";
export type { SeatInput } from "./roles.ts";
export { createMcodeStackSurface, mcodeStackUiModule } from "./surface.ts";
export type {
  McodeReviewRevisions,
  McodeReviewRow,
  McodeReviewSafeRow,
  McodeStackSurfaces,
  ReviewTier,
  ReviewVerdict,
} from "./surface.ts";

/** Public identity used by Niwa's workflow catalog. */
export const PR_REVIEW = { plugin: "mcode-stack", name: "pr-review" } as const;

export interface McodeStackOptions {
  readonly roles: ReviewRoles;
}

const rolesOf = actionRef("mcode-stack.roles", {
  description: "Read configured PR review role seats and the host's empty neutral launch directory.",
  input: z.strictObject({}),
  output: ReviewEnvironment,
});

const prepareReview = actionRef("mcode-stack.review.prepare", {
  description:
    "Pin local Git base/head commits and compute PR review tier, lenses, and changed file plan. Omits patch text by default (limit 10 paths); pass includePatches or path.",
  input: PrepareInput,
  output: PrepareResult,
  target: (input) => input.repo,
});

const readSource = actionRef("mcode-stack.review.context", {
  description:
    "Read bounded source line windows from pinned Git base/head blobs for up to 6 file locations (default 4 KiB total; max 36000 bytes).",
  input: ReadInput,
  output: ReadResult,
  target: (input) => input.repo,
});

function isEmptyDirectory(path: string): boolean {
  try {
    return realpathSync(path) === path && readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/** Install after the host's sessions and requests, before its workflow plugin. */
export function mcodeStack(options: McodeStackOptions): Plugin {
  const roles = ReviewRoles.parse(options.roles);
  return plugin(PR_REVIEW.plugin, (api) => {
    let neutral: string | null = null;
    api.service(() => {
      try {
        const cwd = join(realpathSync(api.home()), "mcode-stack-review");
        mkdirSync(cwd, { mode: 0o700, recursive: true });
        if (isEmptyDirectory(cwd)) neutral = cwd;
      } catch {
        // A refused launch directory becomes a coverage gap. Other host workflows can run.
      }
      return () => {};
    });
    api.action(action(rolesOf, { effect: "read", recovery: "repeat", world: "niwa", run: () => ({
      roles,
      cwd: neutral !== null && isEmptyDirectory(neutral) ? neutral : null,
    }) }));
    api.action(action(prepareReview, { effect: "read", recovery: "repeat", world: "local", run: prepare }));
    api.action(action(readSource, { effect: "read", recovery: "repeat", world: "local", run: readContext }));
    api.offer(BUILTIN_WORKFLOW, {
      name: PR_REVIEW.name,
      description: "Review a local Git pull request with Jiachen's lenses",
      file: fileURLToPath(new URL("./workflows/pr-review.ts", import.meta.url)),
    });
    const surface = createMcodeStackSurface();
    api.offer(SURFACE_SOURCE, surface.source);
    for (const slice of surface.slices) api.offer(GLANCE_SLICE, slice);
    api.offer(UI_MODULE, surface.uiModule);
  }, { summary: "Local Git PR review patches and context" });
}
