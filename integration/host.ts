import { history } from "@niwa-labs/niwa/history";
import { BUILTIN_WORKFLOW } from "@niwa-labs/niwa/plugin";
import type { BuiltinWorkflow } from "@niwa-labs/niwa/plugin";
import { createNiwa, git, workflow } from "@niwa-labs/niwa/testing";
import { addressingOf, pstack, SUITE_BUILTIN } from "@niwa-labs/niwa-pstack";
import { boxRules, proc } from "@niwa-labs/niwa/proc";

import { mcodeStack } from "@niwa-labs/niwa-mcode-stack";
import type { ReviewRoles } from "@niwa-labs/niwa-mcode-stack";

export const pstackRoles = {
  lead: { harness: "pstack-lead" },
  author: { harness: "pstack-author", box: true },
  reviewer: { harness: "pstack-reviewer" },
  verifier: { harness: "pstack-verifier" },
} as const;

/** Both libraries are installed before the same workflow plugin. */
export function makeHost(home: string, stack: readonly Parameters<ReturnType<typeof createNiwa>["use"]>[number][], roles: ReviewRoles, harnesses: string[]) {
  const host = createNiwa({ home });
  const pstackPlugins = pstack({ bind: addressingOf(stack), forge: { servers: [] }, roles: pstackRoles });
  const pstackPlugin = pstackPlugins.find(({ name }) => name === "pstack");
  if (pstackPlugin === undefined) throw new Error("expected the Pstack plugin");
  // The coexistence check uses the real suite and roles. The other playbooks
  // would each run through registration and TypeScript checking on every host.
  const setup = pstackPlugin.setup;
  pstackPlugin.setup = (api) => setup({
    ...api,
    offer(key, value) {
      if (key.name === BUILTIN_WORKFLOW.name && (value as BuiltinWorkflow).name !== SUITE_BUILTIN.name) return;
      return api.offer(key, value);
    },
  });
  host.use(
    ...stack,
    git({ cleanup: false }),
    proc(),
    boxRules(),
    history({ harnesses: [] }),
    ...pstackPlugins,
    mcodeStack({ roles }),
    workflow({ harnesses }),
  );
  return host;
}
