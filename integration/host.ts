import { history } from "@niwa-labs/history";
import { createNiwa, git, workflow } from "@niwa-labs/testing";
import { addressingOf, pstack } from "@niwa-labs/pstack";
import { boxRules, proc } from "@niwa-labs/proc";

import { mcodeStack } from "@niwa-labs/mcode-stack";
import type { ReviewRoles } from "@niwa-labs/mcode-stack";

export const pstackRoles = {
  lead: { harness: "pstack-lead" },
  author: { harness: "pstack-author", box: true },
  reviewer: { harness: "pstack-reviewer" },
  verifier: { harness: "pstack-verifier" },
} as const;

/** Both libraries are installed before the same workflow plugin. */
export function makeHost(home: string, stack: readonly Parameters<ReturnType<typeof createNiwa>["use"]>[number][], roles: ReviewRoles, harnesses: string[]) {
  const host = createNiwa({ home });
  host.use(
    ...stack,
    git({ cleanup: false }),
    proc(),
    boxRules(),
    history({ harnesses: [] }),
    ...pstack({ bind: addressingOf(stack), forge: { servers: [] }, roles: pstackRoles }),
    mcodeStack({ roles }),
    workflow({ harnesses }),
  );
  return host;
}
