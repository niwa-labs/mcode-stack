import { expect, test } from "bun:test";

import { actionName } from "@niwa-labs/niwa/core";
import { createNiwa, plugin, tempHome } from "@niwa-labs/niwa/testing";

import { mcodeStack } from "../src/index.ts";
import { ReviewEnvironment, ReviewRoles, Seat } from "../src/roles.ts";

test("Seat and ReviewRoles accept typed harness option blocks and reject non-object extras", () => {
  const configured: ReviewRoles = {
    reviewer: { harness: "rev", model: "m-rev", effort: "high", ncode: { preset: "pr", ptc: false } },
    verifier: { harness: "ver", pi: { codemode: true } },
    lenses: {
      security: { harness: "sec", claude: { advisor: false } },
      contracts: { harness: "con", agy: { agent: "audit" } },
    },
  };

  const parsed = ReviewRoles.parse(configured);
  expect(parsed).toEqual(configured);
  expect(ReviewEnvironment.parse({ roles: configured, cwd: null })).toEqual({ roles: configured, cwd: null });

  // Custom object blocks are permitted; non-object unknown keys are strictly rejected.
  expect(Seat.safeParse({ harness: "custom", acme: { speed: "fast" } }).success).toBe(true);
  for (const bad of [{ modle: "x" }, { ptc: false }, { count: 1 }, { items: ["a"] }, { empty: null }]) {
    expect(Seat.safeParse({ harness: "rev", ...bad }).success, JSON.stringify(bad)).toBe(false);
    expect(
      ReviewRoles.safeParse({ reviewer: { harness: "rev", ...bad }, verifier: { harness: "ver" } }).success,
      JSON.stringify(bad),
    ).toBe(false);
    expect(
      ReviewRoles.safeParse({
        reviewer: { harness: "rev" },
        verifier: { harness: "ver" },
        lenses: { security: { harness: "sec", ...bad } },
      }).success,
      JSON.stringify(bad),
    ).toBe(false);
  }
});

test("mcode-stack.roles serves configured harness option blocks verbatim", async () => {
  const home = await tempHome();
  const niwa = createNiwa({ home: home.path });
  const roles: ReviewRoles = {
    reviewer: { harness: "rev", ncode: { preset: "pr", ptc: false } },
    verifier: { harness: "ver", pi: { codemode: true } },
    lenses: {
      behavior: { harness: "beh", claude: { advisor: false } },
    },
  };
  niwa.use(mcodeStack({ roles }), plugin("workflow", () => {}));
  await niwa.serve();
  try {
    const env = ReviewEnvironment.parse(await niwa.call(actionName("mcode-stack.roles"), {}));
    expect(env.roles).toEqual(roles);
  } finally {
    await niwa.close();
    await home.cleanup();
  }
});
