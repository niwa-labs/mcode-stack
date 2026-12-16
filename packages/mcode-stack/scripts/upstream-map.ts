import { join } from "node:path";

import { pathsIn } from "@niwa-labs/niwa/upstream-map";
import { runUpstreamMapCli } from "@niwa-labs/niwa/upstream-map/cli";

const STACK = "stacks/jiachen";
const REVIEW = "skills/pr-review";
const CI_FILES = [
  "review.mjs",
  "core/triage.mjs",
  "core/git.mjs",
  "core/verdict.mjs",
  "prompts/lens.md",
  "prompts/verify.md",
] as const;
const REVIEW_FILES = ["SKILL.md", "references/severity.md", "references/evidence-ladder.md"] as const;

process.exitCode = runUpstreamMapCli({
  paths: pathsIn(join(import.meta.dir, "..")),
  snapshot: {
    name: "MCode Stack",
    repository: "https://github.com/MiniMax-AI/mcode-stack",
    path: STACK,
    paths: [
      { snapshot: "LICENSE", from: "LICENSE" },
      { snapshot: "WORKFLOW.md", from: `${STACK}/WORKFLOW.md` },
      { snapshot: "ci", from: `${STACK}/ci`, keep: CI_FILES },
      { snapshot: REVIEW, from: `${STACK}/${REVIEW}`, keep: [...REVIEW_FILES, "references/lenses/"] },
    ],
    requiredFiles: ["LICENSE", "WORKFLOW.md", ...CI_FILES.map((file) => `ci/${file}`), ...REVIEW_FILES.map((file) => `${REVIEW}/${file}`)],
    requiredDirectories: [`${REVIEW}/references/lenses`],
  },
});
