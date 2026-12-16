import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type {
  JournalReader,
  Principal,
  PrincipalId,
  RecordId,
  RecordTypeName,
  Seq,
  StoredRecord,
  StreamId,
  Timestamp,
} from "@niwa-labs/niwa/core";
import { plugin } from "@niwa-labs/niwa/plugin";
import {
  GLANCE_SLICE,
  ItemSchema,
  SURFACE_SOURCE,
  UI_MODULE,
  formatTarget,
  target,
  type Audience,
  type ReadContext,
  type ReadSnapshot,
  type ResolvedScope,
  type SliceContext,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";
import { surfaces } from "@niwa-labs/niwa/surface";
import { createNiwa, tempDir } from "@niwa-labs/niwa/testing";

import { mcodeStack } from "../src/index.ts";
import {
  createMcodeStackSurface,
  mcodeStackUiModule,
  type McodeReviewRow,
} from "../src/surface.ts";

class FakeJournal implements JournalReader {
  private readonly records: StoredRecord[] = [];
  private seqCounter = 0;

  append(type: string, data: unknown, opts: { readonly id?: string; readonly at?: number } = {}): StoredRecord {
    this.seqCounter += 1;
    const id = (opts.id ?? `rec-${String(this.seqCounter)}`) as RecordId;
    const rec: StoredRecord = {
      id,
      seq: this.seqCounter as Seq,
      stream: "default" as StreamId,
      type: type as RecordTypeName,
      schema: 1,
      data,
      actor: { kind: "host" },
      cause: null,
      root: id,
      at: (opts.at ?? 1_700_000_000_000 + this.seqCounter * 1000) as Timestamp,
    };
    this.records.push(rec);
    return rec;
  }

  get(id: RecordId): StoredRecord | undefined {
    return this.records.find((r) => r.id === id);
  }

  since(from: Seq, types?: RecordTypeName[], limit?: number): StoredRecord[] {
    const typeSet = types ? new Set<string>(types) : null;
    const out = this.records.filter(
      (r) => Number(r.seq) > Number(from) && (typeSet === null || typeSet.has(r.type)),
    );
    return limit === undefined ? out : out.slice(0, limit);
  }

  find(): StoredRecord[] {
    return [];
  }

  query(): StoredRecord[] {
    return [];
  }

  tail(): StoredRecord[] {
    return [];
  }

  last(): Seq {
    return this.seqCounter as Seq;
  }

  snapshot(seq = this.seqCounter, at = 1_700_000_999_000): ReadSnapshot {
    return { seq, at, journal: this };
  }
}

function makeAuth(opts: {
  readonly isOwner?: boolean;
  readonly audience?: Audience;
  readonly actions?: readonly string[];
  readonly scope?: ResolvedScope;
} = {}): ReadContext {
  const isOwner = opts.isOwner ?? true;
  const actions = new Set(opts.actions ?? []);
  const principal: Principal = isOwner
    ? { kind: "owner", id: "owner" as PrincipalId }
    : { kind: "client", id: "cli-1" as PrincipalId };
  return {
    caller: { kind: "host" },
    principal,
    grant: isOwner ? "unlimited" : ({ rules: [] } as never),
    policy: "pol-1",
    audience: opts.audience ?? "owner",
    scope: opts.scope ?? { kind: "global" },
    isOwner,
    canCall: (action: string) => isOwner || actions.has(action),
    canEmit: () => isOwner,
  };
}

function makeSliceCtx(auth: ReadContext, now = 1_700_000_999_000): SliceContext {
  return { auth, scope: auth.scope, audience: auth.audience, now };
}

describe("mcode-stack surface", () => {
  test("mcode-stack.reviews folds finished and in-progress pr-review runs, projecting tier, verdict, blocking count, lens progress, decisionKey, and open", async () => {
    const journal = new FakeJournal();
    const baseSha = "1".repeat(40);
    const mergeBaseSha = "2".repeat(40);
    const headSha = "3".repeat(40);

    journal.append("workflow.registered", {
      workflow: "wf-jiachen",
      version: "a".repeat(64),
      file: "/srv/mcode-stack/src/workflows/pr-review.ts",
      builtin: { plugin: "mcode-stack", name: "pr-review" },
    });
    journal.append("workflow.registered", {
      workflow: "wf-other",
      version: "b".repeat(64),
      file: "/srv/other/workflows/task.ts",
      builtin: { plugin: "other", name: "task" },
    });

    // Unrelated workflow run (must be ignored)
    journal.append("workflow.run.started", {
      run: "run-unrelated",
      workflow: "wf-other",
      file: "/srv/other/workflows/task.ts",
      args: {},
    });

    // Finished review with needs_human verdict + blocking finding
    journal.append("workflow.run.requested", {
      run: "run-rev1",
      workflow: "wf-jiachen",
      file: "/srv/mcode-stack/src/workflows/pr-review.ts",
      args: { repo: "/work/acme/payments", base: "main", head: "feat/retry", title: "Add idempotency keys" },
      directory: "/work/acme/payments",
      phases: [{ title: "Prepare" }, { title: "Review" }, { title: "Verify" }, { title: "Outcome" }],
    });
    journal.append("workflow.run.finished", {
      run: "run-rev1",
      outcome: {
        status: "done",
        result: {
          revisions: { base: baseSha, mergeBase: mergeBaseSha, head: headSha },
          tier: "L",
          verdict: "needs_human",
          exitCode: 11,
          findings: [
            {
              id: "f-1",
              lens: "security",
              path: "src/pay.ts",
              side: "head",
              line: 42,
              severity: "P1",
              evidenceLevel: 2,
              introduced: "this_mr",
              symbol: "charge",
              title: "Missing replay guard",
              evidence: "Idempotency key is not checked before debit.",
              suggestion: "Check key atomically in DB transaction.",
              verification: { status: "confirmed", severity: "P1", reason: "Verified in handler." },
            },
          ],
          rejected: [],
          blocking: ["f-1"],
          questions: [{ lens: "behavior", paths: ["src/pay.ts"], question: "Should expired keys re-run?" }],
          coverage: {
            complete: false,
            lenses: [
              { lens: "general", expected: 2, reviewed: ["src/pay.ts", "src/db.ts"] },
              { lens: "security", expected: 2, reviewed: ["src/pay.ts", "src/db.ts"] },
              { lens: "behavior", expected: 2, reviewed: ["src/pay.ts"] },
            ],
            skipped: [],
            gaps: [{ stage: "review", lens: "behavior", reason: "Context incomplete", paths: ["src/db.ts"] }],
          },
          human: "not_requested",
          publication: "local_only",
        },
      },
    });

    // In-progress review with prepare settled and 1 of 2 lenses completed
    journal.append("workflow.run.started", {
      run: "run-rev2",
      workflow: "wf-jiachen",
      file: "/srv/mcode-stack/src/workflows/pr-review.ts",
      args: { repo: "/work/acme/ui", base: "main", head: "fix/scroll", title: "Fix scroll jump" },
      directory: "/work/acme/ui",
      phases: [{ title: "Prepare" }, { title: "Review" }, { title: "Verify" }, { title: "Outcome" }],
    });
    journal.append("workflow.phase.entered", { run: "run-rev2", branch: "", phase: "Review" });
    journal.append("workflow.step.settled", {
      run: "run-rev2",
      key: "prepare",
      attempt: 1,
      settledSeq: 1,
      outcome: {
        status: "completed",
        value: {
          ok: true,
          plan: {
            revisions: { base: baseSha, mergeBase: mergeBaseSha, head: headSha },
            tier: "M",
            lenses: ["general", "behavior"],
          },
        },
      },
    });
    journal.append("workflow.step.settled", {
      run: "run-rev2",
      key: "general-1",
      attempt: 1,
      settledSeq: 2,
      outcome: { status: "completed", value: {} },
    });

    const surface = createMcodeStackSurface();
    const snap = await surface.source.snapshot("default", journal.snapshot());
    expect(snap.rows.map((r) => r.run).sort()).toEqual(["run-rev1", "run-rev2"]);

    const rev1 = snap.rows.find((r) => r.run === "run-rev1")!;
    expect(rev1.tier).toBe("L");
    expect(rev1.verdict).toBe("needs_human");
    expect(rev1.blockingCount).toBe(1);
    expect(rev1.lensesCompleted).toBe(2);
    expect(rev1.lensesTotal).toBe(3);
    expect(rev1.gapsCount).toBe(1);
    expect(rev1.questionsCount).toBe(1);

    const rev2 = snap.rows.find((r) => r.run === "run-rev2")!;
    expect(rev2.state).toBe("running");
    expect(rev2.tier).toBe("M");
    expect(rev2.currentPhase).toBe("Review");
    expect(rev2.phaseIndex).toBe(2);
    expect(rev2.phaseTotal).toBe(4);
    expect(rev2.lensesCompleted).toBe(1);
    expect(rev2.lensesTotal).toBe(2);

    // Keyed lookup
    const looked = await surface.source.lookup(["run-rev1", "run-absent"], journal.snapshot());
    expect(looked.rows.map((r) => r.run)).toEqual(["run-rev1"]);

    // Slice projection checks
    const slice = surface.slices[0]!;
    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const item1 = slice.project(surface.source.visible(ownerAuth, rev1)!, makeSliceCtx(ownerAuth))!;
    expect(item1.decisionKey).toBe("run:run-rev1");
    expect(item1.severity).toBe("act");
    expect(formatTarget(item1.open)).toBe(formatTarget(target.screen("mcode-stack.reviews", { run: "run-rev1" })));
    expect(item1.measures).toContainEqual({ kind: "count", value: 2, total: 3, label: "lenses" });
    expect(item1.measures).toContainEqual({ kind: "count", value: 1, label: "blocking" });

    // Non-needs_human run omits decisionKey
    const item2 = slice.project(surface.source.visible(ownerAuth, rev2)!, makeSliceCtx(ownerAuth))!;
    expect(item2.decisionKey).toBeUndefined();
    expect(item2.severity).toBe("info");
    expect(item2.measures).toContainEqual({ kind: "phase", name: "Review", step: 2, total: 4 });
  });

  test("mcode-stack.reviews enforces auth and redacts paths and titles for publicLine", () => {
    const surface = createMcodeStackSurface();
    const slice = surface.slices[0]!;
    const row: McodeReviewRow = {
      run: "run-sec",
      label: "Private payroll migration PR",
      title: "Migrate secret payroll vault",
      repo: "/work/secret-org/payroll-core",
      directory: "/work/secret-org/payroll-core",
      base: "main",
      head: "secret/payroll-branch",
      revisions: { base: "1".repeat(40), mergeBase: "2".repeat(40), head: "3".repeat(40) },
      state: "finished",
      outcomeStatus: "done",
      tier: "XL",
      verdict: "request_changes",
      blockingCount: 2,
      findingsCount: 5,
      questionsCount: 1,
      gapsCount: 0,
      lenses: ["general", "security"],
      lensesCompleted: 2,
      lensesTotal: 2,
      progress: {
        unit: "steps",
        criticalSteps: 2,
        totalWork: 3,
        parallelism: 1.5,
        done: 2,
        total: 2,
        tree: [
          { id: "general", title: "general", state: "done", owner: "general", critical: true },
          { id: "security", title: "security", state: "done", owner: "security", critical: true },
        ],
      },
      requestedAt: 1000,
      updatedAt: 2000,
    };

    expect(surface.source.visible(makeAuth({ isOwner: false, actions: [] }), row)).toBeNull();
    expect(surface.source.visible(makeAuth({ isOwner: false, actions: ["mcode-stack.roles"] }), row)).not.toBeNull();
    expect(surface.source.visible(makeAuth({ isOwner: false, actions: ["workflow.runs"] }), row)).not.toBeNull();

    const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });
    const safe = surface.source.visible(publicAuth, row)!;
    expect(safe.redacted).toBe(true);
    expect(safe.repo).toBeUndefined();
    expect(safe.directory).toBeUndefined();
    expect(safe.title).toBeUndefined();
    expect(safe.base).toBeUndefined();
    expect(safe.head).toBeUndefined();
    expect(safe.revisions).toBeUndefined();
    expect(safe.tier).toBe("XL");
    expect(safe.verdict).toBe("request_changes");
    expect(safe.blockingCount).toBe(2);

    const item = slice.project(safe, makeSliceCtx(publicAuth))!;
    const serialized = JSON.stringify(item);
    expect(serialized).not.toContain("payroll");
    expect(serialized).not.toContain("secret-org");
    expect(item.subtitle).toBeUndefined();
  });

  test("mcode-stack.reviews invalidates keyed by run id on workflow.run.*", () => {
    const surface = createMcodeStackSurface();
    const journal = new FakeJournal();
    const r1 = journal.append("workflow.run.started", { run: "run-10" });
    const r2 = journal.append("workflow.run.finished", { run: "run-11", outcome: { status: "cancelled" } });
    const unrelated = journal.append("memory.written", { id: "m-1" });

    expect(surface.source.affected({ records: [r1, r2], seq: 2 })).toEqual([
      { kind: "keys", keys: ["run-10", "run-11"] },
    ]);
    expect(surface.source.affected({ records: [unrelated], seq: 3 })).toEqual([]);
  });

  test("UI_MODULE manifest, plugin offers, server purity, and UI bundle build cleanly", async () => {
    const uiMod = mcodeStackUiModule();
    expect(uiMod.id).toBe("mcode-stack");
    expect(existsSync(uiMod.entry)).toBe(true);
    expect(uiMod.screens.map((s) => s.id)).toEqual(["mcode-stack.reviews", "mcode-stack.pr"]);
    expect(uiMod.related).toEqual([
      { kind: "pr", section: "jiachen", title: "Jiachen Review", screen: "mcode-stack.reviews" },
    ]);

    const collectedSources: Source<any, any, any>[] = [];
    const collectedSlices: SliceSpec<any>[] = [];
    const collectedUiModules: UiModule[] = [];
    const surfaceCollector = plugin("surface", (api) => {
      for (const offer of api.offers(SURFACE_SOURCE)) collectedSources.push(offer.value);
      for (const offer of api.offers(GLANCE_SLICE)) collectedSlices.push(offer.value);
      for (const offer of api.offers(UI_MODULE)) collectedUiModules.push(offer.value);
    });

    const home = await tempDir("mcode-stack-surface");
    const host = createNiwa({ home });
    host.use(
      mcodeStack({
        roles: {
          reviewer: { harness: "rev" },
          verifier: { harness: "ver" },
        },
      }),
    );
    host.use(plugin("workflow", () => {}));
    host.use(surfaceCollector);
    await host.serve();
    try {
      expect(collectedSources.map((s) => s.id)).toEqual(["mcode-stack.reviews"]);
      expect(collectedSlices.map((s) => s.id)).toEqual(["mcode-stack.reviews"]);
      expect(collectedUiModules.map((m) => m.id)).toEqual(["mcode-stack"]);
      expect(collectedUiModules[0]?.related).toEqual([
        { kind: "pr", section: "jiachen", title: "Jiachen Review", screen: "mcode-stack.reviews" },
      ]);
    } finally {
      await host.close();
    }

    // Also verify integration with the real `@niwa-labs/niwa/surface` engine (catalog & resolve)
    const engineHome = await tempDir("mcode-stack-surface-engine");
    const engineHost = createNiwa({ home: engineHome });
    engineHost.use(
      mcodeStack({
        roles: {
          reviewer: { harness: "rev" },
          verifier: { harness: "ver" },
        },
      }),
    );
    engineHost.use(plugin("workflow", () => {}));
    engineHost.use(surfaces());
    await engineHost.serve();
    try {
      const catalog = (await engineHost.call("surface.catalog" as never, {} as never)) as {
        modules: { id: string }[];
      };
      expect(catalog.modules.some((m) => m.id === "mcode-stack")).toBe(true);
      const resolved = (await engineHost.call(
        "surface.resolve" as never,
        { target: target.screen("mcode-stack.reviews", { run: "run-rev1" }) } as never,
      )) as { found: boolean; screen?: { moduleId: string; screenId: string } };
      expect(resolved.found).toBe(true);
      expect(resolved.screen?.moduleId).toBe("mcode-stack");
      expect(resolved.screen?.screenId).toBe("mcode-stack.reviews");
    } finally {
      await engineHost.close();
    }

    // Pure server files must never import React, @niwa-labs/ui, @niwa-labs/ui-kit, or ./ui/*
    for (const file of ["surface.ts", "index.ts"]) {
      const code = readFileSync(join(import.meta.dir, "../src", file), "utf8");
      expect(code).not.toMatch(/from\s+["'](?:react|react-dom|@niwa-labs\/ui|@niwa-labs\/ui-kit|\.\/ui)/);
    }

    // Verify browser UI module compiles cleanly with Bun.build using shared externals
    const built = await Bun.build({
      entrypoints: [uiMod.entry],
      format: "esm",
      target: "browser",
      jsx: { runtime: "automatic" },
      external: ["react", "react-dom", "react/jsx-runtime", "@niwa-labs/niwa/ui", "@niwa-labs/niwa/ui-kit", "@niwa-labs/niwa/surface/contract"],
    });
    expect(built.success).toBe(true);
    expect(built.logs.filter((l) => l.level === "error")).toEqual([]);
  });

  test("mcode-stack.reviews populates Kimi CPM item.progress across parallel lenses and tool-call rounds", async () => {
    const journal = new FakeJournal();
    const baseSha = "1".repeat(40);
    const mergeBaseSha = "2".repeat(40);
    const headSha = "3".repeat(40);

    journal.append("workflow.registered", {
      workflow: "wf-jiachen",
      version: "a".repeat(64),
      file: "/srv/mcode-stack/src/workflows/pr-review.ts",
      builtin: { plugin: "mcode-stack", name: "pr-review" },
    });
    journal.append("workflow.run.started", {
      run: "run-lens-cpm",
      workflow: "wf-jiachen",
      file: "/srv/mcode-stack/src/workflows/pr-review.ts",
      args: { repo: "/work/acme/core", base: "main", head: "feat/cache", title: "Cache invalidation" },
      directory: "/work/acme/core",
      phases: [{ title: "Prepare" }, { title: "Review" }, { title: "Verify" }, { title: "Outcome" }],
    });
    journal.append("workflow.phase.entered", { run: "run-lens-cpm", branch: "", phase: "Prepare" });
    journal.append("workflow.step.settled", {
      run: "run-lens-cpm",
      key: "prepare",
      attempt: 1,
      outcome: {
        status: "completed",
        value: {
          ok: true,
          plan: {
            revisions: { base: baseSha, mergeBase: mergeBaseSha, head: headSha },
            tier: "L",
            lenses: ["general", "security", "behavior"],
          },
        },
      },
    });
    journal.append("workflow.phase.entered", { run: "run-lens-cpm", branch: "", phase: "Review" });

    // Start parallel lens sessions
    journal.append("workflow.step.started", {
      run: "run-lens-cpm",
      key: "general-1",
      branch: "general",
      resource: { kind: "session", id: "s-gen" },
    });
    journal.append("workflow.step.started", {
      run: "run-lens-cpm",
      key: "security-1",
      branch: "security",
      resource: { kind: "session", id: "s-sec" },
    });
    journal.append("workflow.step.started", {
      run: "run-lens-cpm",
      key: "behavior-1",
      branch: "behavior",
      resource: { kind: "session", id: "s-beh" },
    });
    journal.append("session.started", { id: "s-gen", session: "claude nat-gen", run: "run-lens-cpm" });
    journal.append("session.started", { id: "s-sec", session: "claude nat-sec", run: "run-lens-cpm" });
    journal.append("session.started", { id: "s-beh", session: "claude nat-beh", run: "run-lens-cpm" });

    // general: 2 rounds, settled
    journal.append("session.tool.delta", {
      session: "claude nat-gen",
      op: "op-gen",
      attempt: 1,
      turn: 1,
      coverage: "full",
      rounds: [
        { roundId: "rg-1", at: 1000, ordinal: 1, final: false },
        { roundId: "rg-2", at: 2000, ordinal: 2, final: true },
      ],
      entries: [
        { callId: "cg-1", roundId: "rg-1", tool: "read_file", started: 1000, ended: 1100, status: "done" },
      ],
    });
    journal.append("workflow.step.settled", {
      run: "run-lens-cpm",
      key: "general-1",
      attempt: 1,
      outcome: { status: "completed", value: {} },
    });

    // security: 5 rounds, still running with live activeTool (critical path + bottleneck!)
    const secDelta = journal.append("session.tool.delta", {
      session: "claude nat-sec",
      op: "op-sec",
      attempt: 1,
      turn: 1,
      coverage: "full",
      rounds: [
        { roundId: "rs-1", at: 1000, ordinal: 1, final: false },
        { roundId: "rs-2", at: 2000, ordinal: 2, final: false },
        { roundId: "rs-3", at: 3000, ordinal: 3, final: false },
        { roundId: "rs-4", at: 4000, ordinal: 4, final: false },
        { roundId: "rs-5", at: 5000, ordinal: 5, final: false },
      ],
      entries: [
        { callId: "cs-1", roundId: "rs-1", tool: "grep", started: 1000, ended: 1200, status: "done" },
        { callId: "cs-2", roundId: "rs-5", tool: "read_file", started: 5000, status: "pending" },
      ],
    });

    // behavior: 3 rounds, active
    journal.append("session.tool.delta", {
      session: "claude nat-beh",
      op: "op-beh",
      attempt: 1,
      turn: 1,
      coverage: "full",
      rounds: [
        { roundId: "rb-1", at: 1000, ordinal: 1, final: false },
        { roundId: "rb-2", at: 2000, ordinal: 2, final: false },
        { roundId: "rb-3", at: 3000, ordinal: 3, final: false },
      ],
      entries: [
        { callId: "cb-1", roundId: "rb-1", tool: "read_file", started: 1000, ended: 1100, status: "done" },
      ],
    });

    const surface = createMcodeStackSurface();
    const snap = await surface.source.snapshot("default", journal.snapshot());
    const row = snap.rows.find((r) => r.run === "run-lens-cpm")!;
    expect(row).toBeDefined();

    // Keyed invalidation on session.tool.delta targets only run-lens-cpm
    expect(surface.source.affected({ seq: Number(secDelta.seq), records: [secDelta] })).toEqual([
      { kind: "keys", keys: ["run-lens-cpm"] },
    ]);

    const slice = surface.slices[0]!;
    const ownerAuth = makeAuth({ isOwner: true, audience: "owner" });
    const publicAuth = makeAuth({ isOwner: true, audience: "publicLine" });
    const item = slice.project(surface.source.visible(ownerAuth, row)!, makeSliceCtx(ownerAuth))!;
    expect(() => ItemSchema.parse(item)).not.toThrow();

    // Parallel lenses: max(2, 5, 3) = C=5, W=10, P=2.0x, 4 tool calls, 1/3 lenses done
    expect(item.progress).toBeDefined();
    expect(item.progress!.unit).toBe("rounds");
    expect(item.progress!.criticalSteps).toBe(5);
    expect(item.progress!.totalWork).toBe(10);
    expect(item.progress!.parallelism).toBe(2);
    expect(item.progress!.toolCalls).toBe(4);
    expect(item.progress!.done).toBe(1);
    expect(item.progress!.total).toBe(3);
    expect(item.progress!.bottleneck).toEqual({
      id: "lens:security",
      title: "security",
      owner: "security",
    });

    const reviewPhase = item.progress!.tree.find((n) => n.title === "Review")!;
    expect(reviewPhase.done).toBe(1);
    expect(reviewPhase.total).toBe(3);
    expect(reviewPhase.critical).toBe(true);
    const secNode = reviewPhase.children?.find((c) => c.id === "security")!;
    expect(secNode.state).toBe("active");
    expect(secNode.critical).toBe(true);
    expect(secNode.rounds).toBe(5);
    expect(secNode.toolCalls).toBe(2);
    expect(secNode.activeTool).toBe("read_file");

    // No completed historical reviews yet -> omit estimate fields completely
    expect(item.progress!.estimatedCalls).toBeUndefined();
    expect(item.progress!.estimatedRounds).toBeUndefined();
    expect(item.progress!.estimateSource).toBeUndefined();

    // publicLine strips tree & bottleneck while keeping numeric Kimi aggregates
    const pubItem = slice.project(surface.source.visible(publicAuth, row)!, makeSliceCtx(publicAuth))!;
    expect(pubItem.progress!.tree).toEqual([]);
    expect(pubItem.progress!.bottleneck).toBeUndefined();
    expect(pubItem.progress!.criticalSteps).toBe(5);
    expect(pubItem.progress!.parallelism).toBe(2);

    // Append 3 completed historical reviews and verify median history estimates on lenses & summary
    const addHistReview = (runId: string, secRounds: number, secCalls: number) => {
      journal.append("workflow.run.started", {
        run: runId,
        workflow: "wf-jiachen",
        file: "/srv/mcode-stack/src/workflows/pr-review.ts",
        args: { repo: "/work/acme/core", base: "main", head: "main" },
        phases: [{ title: "Prepare" }, { title: "Review" }, { title: "Verify" }, { title: "Outcome" }],
      });
      journal.append("workflow.phase.entered", { run: runId, branch: "", phase: "Review" });
      journal.append("workflow.step.started", {
        run: runId,
        key: "security-1",
        branch: "security",
        resource: { kind: "session", id: `s-${runId}-sec` },
      });
      journal.append("session.started", {
        id: `s-${runId}-sec`,
        session: `claude nat-${runId}-sec`,
        run: runId,
      });
      journal.append("session.tool.delta", {
        session: `claude nat-${runId}-sec`,
        op: `op-${runId}-sec`,
        attempt: 1,
        turn: 1,
        coverage: "full",
        rounds: Array.from({ length: secRounds }, (_, idx) => ({
          roundId: `${runId}-r${idx + 1}`,
          at: 1000 + idx * 100,
          ordinal: idx + 1,
          final: idx === secRounds - 1,
        })),
        entries: Array.from({ length: secCalls }, (_, idx) => ({
          callId: `${runId}-c${idx + 1}`,
          tool: "read_file",
          started: 1000 + idx * 50,
          ended: 1010 + idx * 50,
          status: "done",
        })),
      });
      journal.append("workflow.run.finished", { run: runId, outcome: { status: "done", result: {} } });
    };
    addHistReview("run-hist-rev-1", 3, 6);
    addHistReview("run-hist-rev-2", 5, 10);
    addHistReview("run-hist-rev-3", 9, 24);

    const snapHist = await surface.source.snapshot("default", journal.snapshot());
    const rowHist = snapHist.rows.find((r) => r.run === "run-lens-cpm")!;
    const itemHist = slice.project(surface.source.visible(ownerAuth, rowHist)!, makeSliceCtx(ownerAuth))!;
    expect(() => ItemSchema.parse(itemHist)).not.toThrow();
    // Median of [3, 5, 9] = 5 rounds; median of [6, 10, 24] = 10 calls
    expect(itemHist.progress!.estimatedRounds).toBe(5);
    expect(itemHist.progress!.estimatedCalls).toBe(10);
    expect(itemHist.progress!.estimateSource).toBe("history");
    const revHistPhase = itemHist.progress!.tree.find((n) => n.title === "Review")!;
    expect(revHistPhase.estimatedRounds).toBe(5);
    expect(revHistPhase.estimatedCalls).toBe(10);
    expect(revHistPhase.estimateSource).toBe("history");
    const secHistNode = revHistPhase.children?.find((c) => c.id === "security")!;
    expect(secHistNode.estimatedRounds).toBe(5);
    expect(secHistNode.estimatedCalls).toBe(10);
    expect(secHistNode.estimateSource).toBe("history");
  });
});
