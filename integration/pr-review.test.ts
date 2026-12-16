import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { actionName } from "@niwa-labs/niwa/core";
import { PR_REVIEW, ReviewResult } from "@niwa-labs/niwa-mcode-stack";
import type { ReviewInput } from "@niwa-labs/niwa-mcode-stack";
import { baseStack, connectAsOwner, eventually, fakeHarness } from "@niwa-labs/niwa/testing";

import { makeHost, pstackRoles } from "./host.ts";

const start = actionName("workflow.start");
const list = actionName("workflow.list");
const waitForPhases = ["Prepare", "Review", "Verify", "Outcome"];

const git = (repo: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Niwa Test", "-c", "user.email=test@niwa.invalid", ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

function commit(repo: string, title: string): string {
  git(repo, "add", "--all");
  git(repo, "commit", "-qm", title);
  return git(repo, "rev-parse", "HEAD");
}

type Answer = Record<string, unknown>;
type Respond = (prompt: string) => Answer | Promise<Answer>;
function scripted(id: string, respond: Respond, niwaOnly = true, requiresFirstTurn = false) {
  const harness = fakeHarness({ id });
  const original = harness.control.ask.bind(harness.control);
  const control = harness.binding.control;
  if (control === undefined) throw new Error("expected a control side");
  const launches: Array<Parameters<typeof control.start>[0]> = [];
  const start = control.start.bind(control);
  control.start = async (opts) => {
    launches.push(opts);
    if (requiresFirstTurn && !opts.prompt.sections.some(({ tier, text }) => tier === "volatile" && text.length > 0)) {
      throw new Error("this binding is named on its first turn");
    }
    const started = await start(opts);
    if (!requiresFirstTurn) return started;
    // The scripted Claude binding accepts its readiness prompt as turn one.
    return { ...started, first: { status: "started", turn: 1, at: Date.now() } };
  };
  harness.control.ask = async (session, opts) => {
    // The underlying test control shares its fixed answer, but each simulated conversation
    // returns its own separately computed value.
    const recorded = await original(session, opts);
    const prompt = opts.prompt.sections.map(({ text }) => text).join("\n");
    return { ...recorded, value: await respond(prompt) as typeof recorded.value };
  };
  const originalSide = harness.instance.sides.control;
  if (originalSide === undefined) throw new Error("missing scripted capabilities");
  const kind = requiresFirstTurn ? "claude-sdk" as typeof harness.instance.kind : harness.instance.kind;
  const instance = { ...harness.instance, kind, sides: { control: { ...originalSide, tools: { niwaOnly, allow: false } } } };
  const binding = { ...harness.binding, instance };
  return { ...harness, binding, launches };
}

function payload<T>(prompt: string): T {
  const json = prompt.split("\n").findLast((line) => line.startsWith("{") || line.startsWith("[{"));
  if (json === undefined) throw new Error(prompt);
  return JSON.parse(json) as T;
}

const change = "export const productName = \"Jiachen\";\n";
const reviewed = (prompt: string) => ({
  reviewed: payload<{ patches: Array<{ path: string }> }>(prompt).patches.map(({ path }) => path),
  findings: [],
  questions: [],
  context: [],
});
const material = {
  path: "app.ts", line: 1, side: "head", severity: "P1",
  introduced: "this_mr", symbol: "productName", evidenceLevel: 3,
  title: "Product name changes the saved settings key",
  evidence: "app.ts:1 renames the exported key used by settings.ts:1. Existing settings become unreachable.",
  suggestion: "Preserve the old key when looking up existing settings.",
};

interface HarnessAnswers {
  reviewer?: Respond;
  verifier?: Respond;
  specialist?: Respond;
  unisolatedReviewer?: boolean;
  firstTurnReviewer?: boolean;
}

async function fixture(answers: HarnessAnswers, count = 1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nia-")));
  const repo = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(repo);
  mkdirSync(home);
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
  git(repo, "init", "-qb", "main");
  writeFileSync(join(repo, "app.ts"), "export const productName = \"Legacy\";\n");
  writeFileSync(join(repo, "settings.ts"), 'import { productName } from "./app";\nexport const readKey = () => productName;\n');
  writeFileSync(join(repo, ".mcode-review.md"), "BASE_REVIEW_NOTES\n");
  const mergeBase = commit(repo, "Seed settings code");
  git(repo, "checkout", "-qb", "topic");
  writeFileSync(join(repo, "app.ts"), change);
  for (let index = 1; index < count; index += 1) writeFileSync(join(repo, `extra-${String(index)}.ts`), `export const value = ${String(index)};\n`);
  const head = commit(repo, "Propose update");
  git(repo, "checkout", "main");
  writeFileSync(join(repo, "trunk.txt"), "belongs to main only\n");
  const base = commit(repo, "Diverge on main");
  writeFileSync(join(repo, "app.ts"), "WORKTREE_DATA_SHOULD_NOT_BE_READ\n");
  writeFileSync(join(repo, ".mcode-review.md"), "WORKTREE_NOTES_SHOULD_NOT_BE_READ\n");
  writeFileSync(join(repo, ".gitattributes"), "*.ts -diff\n");
  writeFileSync(join(repo, ".git", "info", "attributes"), "*.ts -diff\n");
  git(repo, "config", "diff.orderFile", "unavailable-order-file");

  const reviewer = scripted("stack-reviewer", answers.reviewer ?? reviewed, !answers.unisolatedReviewer, answers.firstTurnReviewer);
  const verifier = scripted("stack-verifier", answers.verifier ?? (() => { throw new Error("unexpected verification"); }));
  const specialist = scripted("stack-contracts", answers.specialist ?? reviewed);
  const deliveries = Object.values(pstackRoles).map(({ harness }) => fakeHarness({ id: harness }).binding);
  const harnesses = [reviewer.binding, verifier.binding, specialist.binding, ...deliveries];
  const stack = baseStack({ harnesses });
  const host = makeHost(home, stack.plugins, {
    reviewer: { harness: "stack-reviewer" },
    verifier: { harness: "stack-verifier" },
    lenses: { contracts: { harness: "stack-contracts" } },
  }, harnesses.map(({ instance }) => instance.id));
  let owner: Awaited<ReturnType<typeof connectAsOwner>> | undefined;
  try {
    await host.serve();
    owner = await connectAsOwner(home);
    const client = owner;
    let builtin: { id: string; version: string; builtin: typeof PR_REVIEW } | undefined;
    let items: Array<{ id: string; version: string; builtin?: typeof PR_REVIEW | { plugin: "pstack"; name: string } }> = [];
    await eventually(async () => {
      ({ items } = await client.call(list, { limit: 100 }) as { items: typeof items });
      const found = items.find(({ builtin }) => builtin?.plugin === PR_REVIEW.plugin && builtin.name === PR_REVIEW.name);
      if (found?.builtin?.plugin === PR_REVIEW.plugin) builtin = { ...found, builtin: PR_REVIEW };
      return builtin !== undefined && items.some((item) => item.builtin?.plugin === "pstack");
    }, 12_000, "both built-in stacks were not registered").catch(async (error: unknown) => {
      const file = fileURLToPath(new URL("../packages/mcode-stack/src/workflows/pr-review.ts", import.meta.url));
      const check = await client.call(actionName("workflow.check"), { file }) as { errors?: unknown[] };
      throw new Error(JSON.stringify({ errors: check.errors, builtins: items.map((item) => item.builtin) }), { cause: error });
    });
    if (builtin === undefined) throw new Error("review workflow missing");
    const selected = builtin;
    return {
      home, repo, base, mergeBase, head, client, items, reviewer, specialist, verifier,
      async begin(extra: Partial<ReviewInput> = {}) {
        return await client.call(start, {
          id: selected.id,
          version: selected.version,
          args: { repo, base: "main", head: "topic", ...extra },
        }) as { run: string };
      },
      async finish(run: string) {
        const done = await client.call(actionName("workflow.wait"), { run, timeoutMs: 25_000 }) as {
          state: string;
          outcome?: { status: string; result?: unknown };
        };
        if (done.outcome?.status !== "done") throw new Error(JSON.stringify(done));
        return ReviewResult.parse(done.outcome.result);
      },
      async close() {
        await client.close();
        await host.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await owner?.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

describe("Jiachen local PR review in a Niwa host", () => {
  test("pinned diverged PR passes; both libraries coexist with independent roles", async () => {
    const made = await fixture({ firstTurnReviewer: true });
    try {
      const { run } = await made.begin();
      const result = await made.finish(run);
      expect(result).toMatchObject({
        verdict: "pass", tier: "S", exitCode: 0, revisions: { base: made.base, mergeBase: made.mergeBase, head: made.head },
        coverage: { complete: true, lenses: [{ lens: "general", expected: 1, reviewed: ["app.ts"] }], gaps: [] },
        human: "not_requested", publication: "local_only",
      });
      const prompt = made.reviewer.control.asked[0] ?? "";
      expect(made.reviewer.control.started[0]).toContain("Acknowledge readiness with READY");
      expect(made.reviewer.control.started[0]).not.toContain("BASE_REVIEW_NOTES");
      expect(made.reviewer.control.asked).toHaveLength(1);
      expect(prompt).toContain("BASE_REVIEW_NOTES");
      expect(prompt).toContain("Jiachen");
      expect(prompt).not.toContain("WORKTREE");
      expect(prompt).not.toContain("trunk.txt");
      expect(made.reviewer.launches[0]?.cwd).toBe(join(made.home, "mcode-stack-review"));
      expect(made.reviewer.launches[0]?.tools).toBe("niwa-only");
      expect(made.reviewer.launches[0]?.visible?.actions).toEqual([]);
      expect(made.verifier.control.asked).toHaveLength(0);
      expect(await made.client.call(actionName("pstack.roles"), {})).toEqual(pstackRoles);
      expect(made.items.some((item) => item.builtin?.plugin === "pstack" && item.builtin.name === "suite")).toBe(true);
      const builtin = made.items.find(({ builtin }) => builtin?.plugin === PR_REVIEW.plugin && builtin.name === PR_REVIEW.name);
      const declaration = await made.client.call(actionName("workflow.get"), { id: builtin?.id }) as { versions: Array<{ uses: string[] }> };
      expect(declaration.versions.at(-1)?.uses).toContain("submit-answer");
      const shown = await made.client.call(actionName("workflow.inspect"), { run, limit: 100 }) as {
        phases?: Array<{ title: string; stepKeys?: string[] }>;
      };
      expect(shown.phases?.map(({ title }) => title)).toEqual(waitForPhases);
      expect(shown.phases?.flatMap((phase) => phase.stepKeys ?? [])).toEqual([
        "label:prepare",
        "label:roles",
        "label:harnesses",
        "p1.general.@general-1.label:start",
        "p1.general.@general-1.label:first-pass",
        "p1.general.@general-1.label:close",
      ]);
      expect(git(made.repo, "rev-parse", "HEAD")).toBe(made.base);
    } finally { await made.close(); }
  }, 40_000);

  test("large PR starts all five specialist seats before any lens returns", async () => {
    const lenses = new Set<string>();
    let release: () => void = () => {};
    const running = new Promise<void>((resolve) => { release = resolve; });
    const reviewLens: Respond = async (prompt) => {
      lenses.add(/\[mcode-stack:review:([^\]]+)\]/.exec(prompt)?.[1] ?? "");
      if (lenses.size === 5) release();
      await running;
      return reviewed(prompt);
    };
    const made = await fixture({ reviewer: reviewLens, specialist: reviewLens }, 26);
    try {
      const { run } = await made.begin();
      const result = await made.finish(run);
      expect(result.verdict).toBe("pass");
      expect(result.tier).toBe("L");
      expect(result.coverage.lenses.map(({ lens }) => lens)).toEqual(["behavior", "contracts", "security", "cross-feature", "duplication"]);
      expect(result.coverage.lenses.every(({ expected, reviewed }) => expected === 26 && reviewed.length === 26)).toBe(true);
      expect(made.specialist.control.asked[0]).toContain("[mcode-stack:review:contracts]");
    } finally { release(); await made.close(); }
  }, 40_000);

  test("a material finding is independently confirmed against pinned source", async () => {
    const made = await fixture({
      reviewer: (prompt) => ({ ...reviewed(prompt), findings: [material] }),
      verifier: (prompt) => {
        if (prompt.startsWith("Finish the original task")) {
          expect(prompt).toContain("export const readKey");
          return { results: [{ id: "general-1-1", status: "confirmed", reason: "app.ts:1 renames the key used by settings.ts:2", severity: "P1" }], context: [] };
        }
        expect(payload<{ findings: Array<{ id: string }> }>(prompt).findings[0]?.id).toBe("general-1-1");
        return { results: [], context: [{ side: "head", path: "settings.ts", line: 2 }] };
      },
    });
    try {
      const { run } = await made.begin();
      expect(await made.finish(run)).toMatchObject({
        verdict: "request_changes", exitCode: 10, blocking: ["general-1-1"], coverage: { complete: true },
        findings: [{ verification: { status: "confirmed" } }],
      });
      expect(made.verifier.control.asked).toHaveLength(2);
      const shown = await made.client.call(actionName("workflow.inspect"), { run, limit: 100 }) as {
        steps?: Array<{ label: string; branch?: string }>;
      };
      expect(
        shown.steps?.some(
          (step) => step.branch === "p2.general-1.@verify-general-1-1" && step.label === "source-pass",
        ),
      ).toBe(true);
    } finally { await made.close(); }
  }, 40_000);

  test("coverage and verification gaps require a human outcome", async () => {
    const made = await fixture({
      reviewer: () => ({ reviewed: [], findings: [material], questions: [], context: [] }),
      verifier: () => ({ results: [], context: [] }),
    });
    try {
      const { run } = await made.begin({ askHuman: true });
      let request: { id: string } | undefined;
      await eventually(async () => {
        const open = await made.client.call(actionName("request.open"), {}) as { requests: Array<{ id: string }> };
        request = open.requests[0];
        return request !== undefined;
      }, 15_000, "no human decision requested");
      expect(JSON.stringify(request)).toContain("Product name changes the saved settings key");
      await made.client.call(actionName("request.answer"), { id: request?.id, answer: { ids: ["defer"] } });
      expect(await made.finish(run)).toMatchObject({
        verdict: "needs_human", exitCode: 11, human: "defer", publication: "local_only", blocking: [],
        coverage: { complete: false, gaps: [{ stage: "review", paths: ["app.ts"] }, { stage: "verify", findingIds: ["general-1-1"] }] },
      });
      const shown = await made.client.call(actionName("workflow.inspect"), { run, limit: 100 }) as {
        steps?: Array<{ key: string }>;
      };
      expect(shown.steps?.some((step) => step.key === "label:decision")).toBe(true);
    } finally { await made.close(); }
  }, 40_000);

  test("a rejected candidate is retained as rejected and an invalid ref yields a prepare gap", async () => {
    const made = await fixture({
      reviewer: (prompt) => ({ ...reviewed(prompt), findings: [material] }),
      verifier: () => ({ results: [{ id: "general-1-1", status: "rejected", reason: "Cited consumer is unrelated", severity: "P1" }], context: [] }),
    });
    try {
      const accepted = await made.begin();
      expect(await made.finish(accepted.run)).toMatchObject({ verdict: "pass", findings: [], rejected: [{ id: "general-1-1" }], blocking: [] });
      const missing = await made.begin({ head: "missing-ref" });
      expect(await made.finish(missing.run)).toMatchObject({ verdict: "needs_human", revisions: null, coverage: { complete: false, gaps: [{ stage: "prepare" }] } });
    } finally { await made.close(); }
  }, 40_000);

  test("duplicate context requests are deduplicated without doubling window text or creating false coverage gaps", async () => {
    let seenWindows: Array<{ side: string; path: string; line: number; text?: string }> = [];
    const made = await fixture({
      reviewer: (prompt) => ({ ...reviewed(prompt), findings: [material] }),
      verifier: (prompt) => {
        if (prompt.startsWith("Finish the original task")) {
          seenWindows = payload<typeof seenWindows>(prompt);
          return { results: [{ id: "general-1-1", status: "confirmed", reason: "app.ts:1 renames the key used by settings.ts:2", severity: "P1" }], context: [] };
        }
        return {
          results: [],
          context: [
            { side: "head", path: "settings.ts", line: 2 },
            { side: "head", path: "settings.ts", line: 2 },
          ],
        };
      },
    });
    try {
      const { run } = await made.begin();
      const result = await made.finish(run);
      expect(result).toMatchObject({
        verdict: "request_changes",
        exitCode: 10,
        blocking: ["general-1-1"],
        coverage: { complete: true, gaps: [] },
        findings: [{ verification: { status: "confirmed" } }],
      });
      expect(seenWindows).toHaveLength(1);
      expect(seenWindows[0]?.path).toBe("settings.ts");
      expect(seenWindows[0]?.text?.match(/export const readKey/g)).toHaveLength(1);
    } finally { await made.close(); }
  }, 40_000);

  test("a harness without native tool isolation is refused before a session starts", async () => {
    const made = await fixture({ unisolatedReviewer: true });
    try {
      const { run } = await made.begin();
      const result = await made.finish(run);
      expect(result).toMatchObject({
        verdict: "needs_human", exitCode: 11,
        coverage: { complete: false, gaps: [{ stage: "review", reason: "Harness stack-reviewer does not offer Niwa-only tool isolation.", paths: ["app.ts"] }] },
      });
      expect(made.reviewer.launches).toHaveLength(0);
    } finally { await made.close(); }
  }, 40_000);

});
