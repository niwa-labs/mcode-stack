/**
 * Surface source, glance slice, and UI module manifest for `@niwa-labs/niwa-mcode-stack`.
 *
 * Pure server module (zero React or browser UI imports):
 * - `mcode-stack.reviews`: projects Jiachen `pr-review` workflow runs (`workflow.run.*`
 *   for `mcode-stack` / `pr-review`), keyed by run id, invalidating on `workflow.run.*`.
 * - Projects tier (S/M/L/XL), verdict (`pass`/`request_changes`/`needs_human`), blocking
 *   findings count, lens progress, `decisionKey: "run:<runId>"` when `needs_human`,
 *   and `open: target.screen("mcode-stack.reviews", { run: runId })`.
 * - Enforces `auth.isOwner || auth.canCall("mcode-stack.roles") || auth.canCall("workflow.runs")`
 *   and redacts repo paths and PR titles for `publicLine`.
 */

import { fileURLToPath } from "node:url";
import { z } from "zod";

import type { JournalReader, RecordTypeName, Seq, StoredRecord } from "@niwa-labs/niwa/core";
import {
  boundProgressTree,
  computeKimiCpm,
  defineSlice,
  defineSource,
  defineUiModule,
  medianPositiveInt,
  redactProgressForAudience,
  target,
  type Change,
  type Commit,
  type Item,
  type KimiSegmentCoverage,
  type KimiSegmentInput,
  type Measure,
  type ProgressBottleneck,
  type ProgressNode,
  type ProgressNodeState,
  type ProgressSummary,
  type ReadContext,
  type ReadSnapshot,
  type ResolvedScope,
  type Severity,
  type SliceSpec,
  type Source,
  type UiModule,
} from "@niwa-labs/niwa/surface/contract";

import { ReviewResult } from "./contracts.ts";
import { Lens } from "./roles.ts";

// ---------------------------------------------------------------------------
// Constants & Record Types
// ---------------------------------------------------------------------------

const KNOWN_LENSES = new Set<string>(Lens.options);

const REVIEW_QUERY_TYPES = [
  "workflow.registered",
  "workflow.run.requested",
  "workflow.run.started",
  "workflow.run.paused",
  "workflow.run.pause-requested",
  "workflow.run.continued",
  "workflow.run.finished",
  "workflow.run.superseded",
  "workflow.phase.entered",
  "workflow.phase.left",
  "workflow.step.phase",
  "workflow.step.started",
  "workflow.step.settled",
  "session.started",
  "session.turn-started",
  "session.turn-ended",
  "session.tool.delta",
] as readonly string[];

// ---------------------------------------------------------------------------
// Public Row & SafeRow Types
// ---------------------------------------------------------------------------

export type ReviewTier = "S" | "M" | "L" | "XL";
export type ReviewVerdict = "pass" | "request_changes" | "needs_human";

export interface McodeReviewRevisions {
  readonly base: string;
  readonly mergeBase: string;
  readonly head: string;
}

export interface McodeReviewRow {
  readonly run: string;
  readonly workflow?: string;
  readonly label: string;
  readonly title?: string;
  readonly repo?: string;
  readonly directory?: string;
  readonly base?: string;
  readonly head?: string;
  readonly revisions?: McodeReviewRevisions;
  readonly state: "running" | "paused" | "finished";
  readonly outcomeStatus?: "done" | "failed" | "cancelled" | "superseded";
  readonly pauseReason?: string;
  readonly currentPhase?: string;
  readonly phaseIndex?: number;
  readonly phaseTotal?: number;
  readonly tier?: ReviewTier;
  readonly verdict?: ReviewVerdict;
  readonly blockingCount: number;
  readonly findingsCount: number;
  readonly questionsCount: number;
  readonly gapsCount: number;
  readonly lenses: readonly Lens[];
  readonly lensesCompleted: number;
  readonly lensesTotal: number;
  readonly coverageComplete?: boolean;
  readonly human?: "not_requested" | "proceed" | "request_changes" | "defer" | "unanswered";
  readonly progress: ProgressSummary;
  readonly requestedAt: number;
  readonly updatedAt: number;
}

export interface McodeReviewSafeRow extends McodeReviewRow {
  readonly redacted: boolean;
}

export interface McodeStackSurfaces {
  readonly source: Source<string, McodeReviewRow, McodeReviewSafeRow>;
  readonly slices: readonly SliceSpec<McodeReviewSafeRow>[];
  readonly uiModule: UiModule;
}

// ---------------------------------------------------------------------------
// Defensive Journal Parsers
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asTier(value: unknown): ReviewTier | undefined {
  return value === "S" || value === "M" || value === "L" || value === "XL" ? value : undefined;
}

function parseLenses(value: unknown): Lens[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Lens => typeof item === "string" && KNOWN_LENSES.has(item));
}

function parseRevisions(value: unknown): McodeReviewRevisions | undefined {
  const obj = asRecord(value);
  if (!obj) return undefined;
  const base = asString(obj.base);
  const mergeBase = asString(obj.mergeBase);
  const head = asString(obj.head);
  if (!base || !mergeBase || !head) return undefined;
  return { base, mergeBase, head };
}

function readRecordsAt(
  journal: JournalReader | undefined,
  types: readonly string[],
  maxSeq: number,
): StoredRecord[] {
  if (!journal || maxSeq <= 0) return [];
  const all = journal.since(0 as Seq, types as unknown as RecordTypeName[]);
  return all.filter((rec) => Number(rec.seq) <= maxSeq);
}

function isMcodeReviewFile(file: string | undefined): boolean {
  if (!file) return false;
  const norm = file.replaceAll("\\", "/");
  return norm.includes("mcode-stack") && norm.endsWith("/pr-review.ts");
}

function repoBasename(path: string | undefined): string | undefined {
  if (!path) return undefined;
  const cleaned = path.replace(/[\\/]+$/, "");
  return cleaned.split(/[\\/]/).at(-1) || undefined;
}

function matchesProjectRoot(rootPath: string | undefined, candidate: string | undefined): boolean {
  if (!rootPath) return true;
  if (!candidate) return true;
  const normRoot = rootPath.replace(/\/+$/, "");
  const normCand = candidate.replace(/\/+$/, "");
  return normCand === normRoot || normCand.startsWith(`${normRoot}/`);
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function sessionRefFromStep(wait: unknown, resource: unknown): string | undefined {
  const r = asRecord(resource);
  if (r?.kind === "session") {
    const id = asString(r.id) ?? asString(r.session);
    if (id) return id;
  }
  const w = asRecord(wait);
  if (w) {
    if (w.kind === "session") {
      const id = asString(w.session) ?? asString(w.id);
      if (id) return id;
    }
    if (w.kind === "any" && Array.isArray(w.sources)) {
      for (const src of w.sources) {
        const s = asRecord(src);
        if (s?.kind === "session") {
          const id = asString(s.session) ?? asString(s.id);
          if (id) return id;
        }
      }
    }
  }
  return undefined;
}

function lensFromStepKey(key: string | undefined, branch: string | undefined): Lens | undefined {
  if (branch) {
    for (const lens of KNOWN_LENSES) {
      if (branch === lens || branch.includes(lens)) return lens as Lens;
    }
  }
  if (key) {
    for (const lens of KNOWN_LENSES) {
      if (key === lens || key.startsWith(`${lens}-`) || key.startsWith(`${lens}.`) || key.includes(lens)) {
        return lens as Lens;
      }
    }
  }
  return undefined;
}

function phaseSlug(phase: string): string {
  const slug = phase
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "phase";
}

// ---------------------------------------------------------------------------
// `mcode-stack.reviews` Folding
// ---------------------------------------------------------------------------

interface MutableReviewSessionTelemetry {
  id: string;
  lens?: Lens;
  phase?: string;
  rounds: Set<string>;
  turns: Set<number>;
  calls: Map<string, { tool: string; status: string; started: number; ended?: number }>;
  hasExact: boolean;
  hasTurnFallback: boolean;
  hasLowerBound: boolean;
}

interface MutableReviewRun {
  run: string;
  workflow?: string;
  file?: string;
  label?: string;
  title?: string;
  repo?: string;
  directory?: string;
  base?: string;
  head?: string;
  revisions?: McodeReviewRevisions;
  state: "running" | "paused" | "finished";
  outcomeStatus?: "done" | "failed" | "cancelled" | "superseded";
  pauseReason?: string;
  declaredPhases: string[];
  enteredPhases: string[];
  completedPhases: Set<string>;
  activePhases: Map<string, string>;
  lastPhase?: string;
  tier?: ReviewTier;
  verdict?: ReviewVerdict;
  blockingCount: number;
  findingsCount: number;
  questionsCount: number;
  gapsCount: number;
  lenses: Lens[];
  startedLenses: Set<Lens>;
  completedLenses: Set<Lens>;
  failedLenses: Set<Lens>;
  lensesCompletedOverride?: number;
  lensesTotalOverride?: number;
  coverageComplete?: boolean;
  human?: McodeReviewRow["human"];
  stepKeyToLens: Map<string, Lens>;
  lensBySession: Map<string, Lens>;
  prepareDone: boolean;
  sessions: Map<string, MutableReviewSessionTelemetry>;
  requestedAt: number;
  updatedAt: number;
}

function ensureReviewTelemetry(
  entry: MutableReviewRun,
  sessionKey: string,
  meta: { readonly lens?: Lens; readonly phase?: string } = {},
): MutableReviewSessionTelemetry {
  let tel = entry.sessions.get(sessionKey);
  if (!tel) {
    tel = {
      id: sessionKey,
      ...(meta.lens === undefined ? {} : { lens: meta.lens }),
      ...(meta.phase === undefined ? {} : { phase: meta.phase }),
      rounds: new Set(),
      turns: new Set(),
      calls: new Map(),
      hasExact: false,
      hasTurnFallback: false,
      hasLowerBound: false,
    };
    entry.sessions.set(sessionKey, tel);
  } else {
    if (meta.lens !== undefined && tel.lens === undefined) tel.lens = meta.lens;
    if (meta.phase !== undefined && tel.phase === undefined) tel.phase = meta.phase;
  }
  return tel;
}

function aggregateReviewTelemetry(tels: readonly MutableReviewSessionTelemetry[]): {
  readonly rounds: number;
  readonly turns: number;
  readonly calls: number;
  readonly hasTelemetry: boolean;
  readonly coverage: KimiSegmentCoverage;
  readonly activeTool?: string;
} {
  let rounds = 0;
  let turns = 0;
  let calls = 0;
  let hasLowerBound = false;
  let hasTurnFallback = false;
  let hasExact = false;
  let activeTool: string | undefined;
  let latestPendingStarted = -1;

  for (const tel of tels) {
    rounds += tel.rounds.size;
    turns += tel.turns.size;
    calls += tel.calls.size;
    if (tel.hasLowerBound) hasLowerBound = true;
    else if (tel.hasTurnFallback || (tel.rounds.size === 0 && tel.turns.size > 0)) hasTurnFallback = true;
    else if (tel.hasExact || tel.rounds.size > 0) hasExact = true;

    for (const c of tel.calls.values()) {
      if (c.status === "pending" && c.started >= latestPendingStarted) {
        latestPendingStarted = c.started;
        activeTool = c.tool;
      }
    }
  }

  const hasTelemetry = rounds > 0 || turns > 0 || calls > 0 || hasLowerBound || hasTurnFallback || hasExact;
  const coverage: KimiSegmentCoverage = hasLowerBound
    ? "lower-bound"
    : hasTurnFallback
      ? "turn-fallback"
      : "exact";
  return {
    rounds,
    turns,
    calls,
    hasTelemetry,
    coverage,
    ...(activeTool === undefined ? {} : { activeTool }),
  };
}

interface ReviewHistoricalSample {
  readonly runCalls?: number;
  readonly runRounds?: number;
  readonly reviewCalls?: number;
  readonly reviewRounds?: number;
  readonly lensCalls: ReadonlyMap<Lens, number>;
  readonly lensRounds: ReadonlyMap<Lens, number>;
}

interface ReviewHistoricalMedians {
  readonly runCalls?: number;
  readonly runRounds?: number;
  readonly reviewCalls?: number;
  readonly reviewRounds?: number;
  readonly lensCalls: ReadonlyMap<Lens, number>;
  readonly lensRounds: ReadonlyMap<Lens, number>;
}

function collectReviewHistory(
  runs: ReadonlyMap<string, MutableReviewRun>,
  mcodeWorkflows: ReadonlySet<string>,
): Map<string, ReviewHistoricalSample> {
  const out = new Map<string, ReviewHistoricalSample>();
  for (const entry of runs.values()) {
    const isMcode =
      (entry.workflow !== undefined &&
        (mcodeWorkflows.has(entry.workflow) ||
          entry.workflow === "mcode-stack-pr-review" ||
          entry.workflow === "pr-review")) ||
      isMcodeReviewFile(entry.file);
    if (!isMcode || entry.state !== "finished" || entry.outcomeStatus !== "done") continue;

    const allTels = [...entry.sessions.values()];
    const overall = aggregateReviewTelemetry(allTels);
    if (!overall.hasTelemetry) continue;

    const telsByLens = new Map<Lens, MutableReviewSessionTelemetry[]>();
    for (const tel of allTels) {
      if (tel.lens !== undefined) {
        const list = telsByLens.get(tel.lens) ?? [];
        list.push(tel);
        telsByLens.set(tel.lens, list);
      }
    }

    const lensCalls = new Map<Lens, number>();
    const lensRounds = new Map<Lens, number>();
    let maxLensRounds = 0;
    let sumLensCalls = 0;
    for (const [lens, tels] of telsByLens) {
      const agg = aggregateReviewTelemetry(tels);
      if (agg.calls > 0) {
        lensCalls.set(lens, agg.calls);
        sumLensCalls += agg.calls;
      }
      if (agg.rounds > 0) {
        lensRounds.set(lens, agg.rounds);
        if (agg.rounds > maxLensRounds) maxLensRounds = agg.rounds;
      }
    }

    const critRounds = maxLensRounds > 0 ? maxLensRounds : overall.rounds;
    out.set(entry.run, {
      ...(overall.calls > 0 ? { runCalls: overall.calls } : {}),
      ...(critRounds > 0 ? { runRounds: critRounds } : {}),
      ...(sumLensCalls > 0 ? { reviewCalls: sumLensCalls } : {}),
      ...(maxLensRounds > 0 ? { reviewRounds: maxLensRounds } : {}),
      lensCalls,
      lensRounds,
    });
  }
  return out;
}

function computeReviewHistoricalMedians(
  samples: ReadonlyMap<string, ReviewHistoricalSample>,
  excludeRunId: string,
): ReviewHistoricalMedians | undefined {
  if (samples.size === 0) return undefined;
  const runCallsArr: number[] = [];
  const runRoundsArr: number[] = [];
  const reviewCallsArr: number[] = [];
  const reviewRoundsArr: number[] = [];
  const lensCallsMap = new Map<Lens, number[]>();
  const lensRoundsMap = new Map<Lens, number[]>();

  for (const [runId, s] of samples) {
    if (runId === excludeRunId) continue;
    if (s.runCalls !== undefined) runCallsArr.push(s.runCalls);
    if (s.runRounds !== undefined) runRoundsArr.push(s.runRounds);
    if (s.reviewCalls !== undefined) reviewCallsArr.push(s.reviewCalls);
    if (s.reviewRounds !== undefined) reviewRoundsArr.push(s.reviewRounds);
    for (const [lens, v] of s.lensCalls) {
      const list = lensCallsMap.get(lens) ?? [];
      list.push(v);
      lensCallsMap.set(lens, list);
    }
    for (const [lens, v] of s.lensRounds) {
      const list = lensRoundsMap.get(lens) ?? [];
      list.push(v);
      lensRoundsMap.set(lens, list);
    }
  }

  const runCalls = medianPositiveInt(runCallsArr);
  const runRounds = medianPositiveInt(runRoundsArr);
  const reviewCalls = medianPositiveInt(reviewCallsArr);
  const reviewRounds = medianPositiveInt(reviewRoundsArr);
  const lensCalls = new Map<Lens, number>();
  for (const [lens, vals] of lensCallsMap) {
    const med = medianPositiveInt(vals);
    if (med !== undefined) lensCalls.set(lens, med);
  }
  const lensRounds = new Map<Lens, number>();
  for (const [lens, vals] of lensRoundsMap) {
    const med = medianPositiveInt(vals);
    if (med !== undefined) lensRounds.set(lens, med);
  }

  if (
    runCalls === undefined &&
    runRounds === undefined &&
    reviewCalls === undefined &&
    reviewRounds === undefined &&
    lensCalls.size === 0 &&
    lensRounds.size === 0
  ) {
    return undefined;
  }

  return {
    ...(runCalls === undefined ? {} : { runCalls }),
    ...(runRounds === undefined ? {} : { runRounds }),
    ...(reviewCalls === undefined ? {} : { reviewCalls }),
    ...(reviewRounds === undefined ? {} : { reviewRounds }),
    lensCalls,
    lensRounds,
  };
}

function buildReviewProgress(
  entry: MutableReviewRun,
  currentPhase: string | undefined,
  lensesCompleted: number,
  lensesTotal: number,
  history?: ReviewHistoricalMedians,
): ProgressSummary {
  const allLenses: Lens[] = [...entry.lenses];
  for (const l of entry.startedLenses) {
    if (!allLenses.includes(l)) allLenses.push(l);
  }
  for (const l of entry.completedLenses) {
    if (!allLenses.includes(l)) allLenses.push(l);
  }

  const allTels = [...entry.sessions.values()];
  const overallTel = aggregateReviewTelemetry(allTels);
  const useRealized = overallTel.hasTelemetry;

  const telsByLens = new Map<Lens, MutableReviewSessionTelemetry[]>();
  const prepareTels: MutableReviewSessionTelemetry[] = [];
  for (const tel of allTels) {
    if (tel.lens !== undefined) {
      const list = telsByLens.get(tel.lens) ?? [];
      list.push(tel);
      telsByLens.set(tel.lens, list);
    } else if (tel.phase?.toLowerCase() === "prepare") {
      prepareTels.push(tel);
    }
  }

  const lensState = (lens: Lens): ProgressNodeState => {
    if (entry.failedLenses.has(lens)) return "failed";
    if (entry.completedLenses.has(lens)) return "done";
    if (entry.state === "finished") {
      if (entry.outcomeStatus === "failed") return "failed";
      if (entry.outcomeStatus === "cancelled" || entry.outcomeStatus === "superseded") return "skipped";
      if (entry.lensesCompletedOverride !== undefined && entry.lensesTotalOverride !== undefined) {
        // Finished review with coverage gaps on remaining lenses.
        return entry.verdict === "needs_human" ? "waiting" : "done";
      }
      return "done";
    }
    if (entry.state === "paused") return entry.startedLenses.has(lens) ? "blocked" : "waiting";
    if (entry.startedLenses.has(lens) || (telsByLens.get(lens)?.length ?? 0) > 0) return "active";
    if (currentPhase?.toLowerCase() === "review") return "active";
    return "waiting";
  };

  if (allLenses.length > 0) {
    const segments: KimiSegmentInput[] = [];
    const prepState: ProgressNodeState =
      entry.prepareDone || entry.state === "finished" || allLenses.length > 0 ? "done" : "active";
    const prepAgg = aggregateReviewTelemetry(prepareTels);
    const hasPrepWeight = !useRealized || prepAgg.hasTelemetry;
    if (hasPrepWeight) {
      segments.push({
        id: "prepare",
        title: "Prepare",
        state: prepState,
        ...(useRealized
          ? {
              rounds: prepAgg.rounds,
              turns: prepAgg.turns,
              toolCalls: prepAgg.calls,
              coverage: prepAgg.coverage,
            }
          : { steps: 1 }),
      });
    }

    const lensPreds = hasPrepWeight ? ["prepare"] : [];
    const lensSegIds: string[] = [];
    for (const lens of allLenses) {
      const sId = `lens:${lens}`;
      lensSegIds.push(sId);
      const lTels = telsByLens.get(lens) ?? [];
      const lAgg = aggregateReviewTelemetry(lTels);
      segments.push({
        id: sId,
        title: lens,
        owner: lens,
        state: lensState(lens),
        predecessors: lensPreds,
        ...(useRealized
          ? {
              rounds: lAgg.rounds,
              turns: lAgg.turns,
              toolCalls: lAgg.calls,
              coverage: lAgg.hasTelemetry ? lAgg.coverage : "exact",
            }
          : { steps: 1 }),
      });
    }

    if (entry.verdict === "needs_human") {
      segments.push({
        id: "human",
        title: "Human decision",
        state: "waiting",
        predecessors: lensSegIds,
        ...(useRealized ? { rounds: 0, turns: 0, coverage: "exact" } : { steps: 1 }),
      });
    }

    const cpm = computeKimiCpm(segments, useRealized ? {} : { preferredUnit: "steps" });

    const lensNodes: ProgressNode[] = allLenses.map((lens) => {
      const sId = `lens:${lens}`;
      const st = lensState(lens);
      const lTels = telsByLens.get(lens) ?? [];
      const lAgg = aggregateReviewTelemetry(lTels);
      const lRounds = cpm.unit === "turns" ? lAgg.turns : lAgg.rounds;
      const estCalls = history?.lensCalls.get(lens);
      const estRounds = history?.lensRounds.get(lens);
      return {
        id: lens,
        title: lens,
        state: st,
        owner: lens,
        ...(cpm.criticalSet.has(sId) ? { critical: true } : {}),
        ...(lRounds > 0 ? { rounds: lRounds } : {}),
        ...(lAgg.calls > 0 ? { toolCalls: lAgg.calls } : {}),
        ...(estCalls !== undefined ? { estimatedCalls: estCalls } : {}),
        ...(estRounds !== undefined ? { estimatedRounds: estRounds } : {}),
        ...(estCalls !== undefined || estRounds !== undefined
          ? { estimateSource: "history" as const }
          : {}),
        ...(st === "active" && lAgg.activeTool !== undefined ? { activeTool: lAgg.activeTool } : {}),
      };
    });

    const reviewAgg = aggregateReviewTelemetry(allLenses.flatMap((l) => telsByLens.get(l) ?? []));
    const reviewRounds = cpm.unit === "turns" ? reviewAgg.turns : reviewAgg.rounds;

    let rawTree: ProgressNode[];
    if (entry.declaredPhases.length > 0) {
      const activePhaseSet = new Set(entry.activePhases.values());
      const curIdx = currentPhase !== undefined ? entry.declaredPhases.indexOf(currentPhase) : -1;
      rawTree = entry.declaredPhases.map<ProgressNode>((phase, idx) => {
        const lower = phase.toLowerCase();
        const isReviewPhase = lower === "review" || lower.includes("lens");
        if (isReviewPhase) {
          const revState: ProgressNodeState = lensNodes.some((n) => n.state === "failed")
            ? "failed"
            : lensNodes.some((n) => n.state === "blocked")
              ? "blocked"
              : lensNodes.every((n) => n.state === "done")
                ? "done"
                : lensNodes.some((n) => n.state === "active")
                  ? "active"
                  : "waiting";
          return {
            id: `phase:${phaseSlug(phase)}`,
            title: phase,
            state: revState,
            ...(lensesTotal > 0 ? { done: lensesCompleted, total: lensesTotal } : {}),
            ...(lensNodes.some((n) => n.critical) ? { critical: true } : {}),
            ...(reviewRounds > 0 ? { rounds: reviewRounds } : {}),
            ...(reviewAgg.calls > 0 ? { toolCalls: reviewAgg.calls } : {}),
            ...(history?.reviewCalls !== undefined ? { estimatedCalls: history.reviewCalls } : {}),
            ...(history?.reviewRounds !== undefined ? { estimatedRounds: history.reviewRounds } : {}),
            ...(history?.reviewCalls !== undefined || history?.reviewRounds !== undefined
              ? { estimateSource: "history" as const }
              : {}),
            children: lensNodes,
          };
        }

        let pState: ProgressNodeState;
        if (lower === "prepare" && prepState === "done") {
          pState = "done";
        } else if (entry.state === "finished") {
          if (entry.outcomeStatus === "failed") {
            pState = phase === currentPhase ? "failed" : curIdx >= 0 && idx < curIdx ? "done" : "skipped";
          } else if (entry.outcomeStatus === "done") {
            pState = lower === "outcome" && entry.verdict === "needs_human" ? "waiting" : "done";
          } else {
            pState = "skipped";
          }
        } else if (activePhaseSet.has(phase) || phase === currentPhase) {
          pState = entry.state === "paused" ? "blocked" : "active";
        } else if (entry.completedPhases.has(phase) || (curIdx >= 0 && idx < curIdx)) {
          pState = "done";
        } else {
          pState = "waiting";
        }

        return {
          id: `phase:${phaseSlug(phase)}`,
          title: phase,
          state: pState,
          ...(lower === "prepare" && cpm.criticalSet.has("prepare") ? { critical: true } : {}),
        };
      });
    } else {
      rawTree = lensNodes;
    }

    const bottleneck: ProgressBottleneck | undefined =
      cpm.bottlenecks[0] ??
      (entry.verdict === "needs_human" ? { id: "human", title: "Human decision" } : undefined);

    return {
      unit: cpm.unit,
      criticalSteps: cpm.criticalSteps,
      totalWork: cpm.totalWork,
      parallelism: cpm.parallelism,
      ...(overallTel.calls > 0 ? { toolCalls: overallTel.calls } : {}),
      ...(history?.runCalls !== undefined ? { estimatedCalls: history.runCalls } : {}),
      ...(history?.runRounds !== undefined ? { estimatedRounds: history.runRounds } : {}),
      ...(history?.runCalls !== undefined || history?.runRounds !== undefined
        ? { estimateSource: "history" as const }
        : {}),
      ...(lensesTotal > 0 ? { done: lensesCompleted, total: lensesTotal } : {}),
      ...(bottleneck !== undefined ? { bottleneck } : {}),
      tree: boundProgressTree(rawTree, { mode: "owner" }),
    };
  }

  // Fallback before prepare declares lenses: project declared phases or single prepare step.
  const phases = entry.declaredPhases.length > 0 ? entry.declaredPhases : ["Prepare"];
  const curIdx = currentPhase !== undefined ? Math.max(0, phases.indexOf(currentPhase)) : 0;
  const futureIds = new Set<string>();
  const phaseSegs: KimiSegmentInput[] = phases.map((phase, idx) => {
    const pId = `phase:${phaseSlug(phase)}`;
    const st: ProgressNodeState =
      entry.state === "finished"
        ? entry.outcomeStatus === "failed"
          ? idx === curIdx
            ? "failed"
            : idx < curIdx
              ? "done"
              : "skipped"
          : entry.outcomeStatus === "done"
            ? "done"
            : "skipped"
        : idx === curIdx
          ? entry.state === "paused"
            ? "blocked"
            : "active"
          : idx < curIdx
            ? "done"
            : "waiting";
    if (entry.state !== "finished" && idx > curIdx && st === "waiting") {
      futureIds.add(pId);
    }
    return {
      id: pId,
      title: phase,
      state: st,
      predecessors: idx > 0 ? [`phase:${phaseSlug(phases[idx - 1]!)}`] : [],
      ...(useRealized && idx === curIdx
        ? {
            rounds: overallTel.rounds,
            turns: overallTel.turns,
            toolCalls: overallTel.calls,
            coverage: overallTel.coverage,
          }
        : useRealized
          ? { rounds: 0, turns: 0, coverage: "exact" }
          : { steps: 1 }),
    };
  });

  const cpm = computeKimiCpm(phaseSegs, useRealized ? {} : { preferredUnit: "steps" });
  const donePhases = phaseSegs.filter((s) => s.state === "done").length;
  const rawTree: ProgressNode[] = phaseSegs.map((seg, idx) => {
    const isCur = idx === curIdx;
    const segRounds = cpm.unit === "turns" ? overallTel.turns : overallTel.rounds;
    return {
      id: seg.id,
      title: seg.title ?? seg.id,
      state: seg.state ?? "waiting",
      ...(cpm.criticalSet.has(seg.id) && !futureIds.has(seg.id) ? { critical: true } : {}),
      ...(isCur && segRounds > 0 ? { rounds: segRounds } : {}),
      ...(isCur && overallTel.calls > 0 ? { toolCalls: overallTel.calls } : {}),
      ...(isCur && seg.state === "active" && overallTel.activeTool !== undefined
        ? { activeTool: overallTel.activeTool }
        : {}),
    };
  });

  const fallbackBn = cpm.bottlenecks.find((b) => !futureIds.has(b.id));
  return {
    unit: cpm.unit,
    criticalSteps: cpm.criticalSteps,
    totalWork: cpm.totalWork,
    parallelism: cpm.parallelism,
    ...(overallTel.calls > 0 ? { toolCalls: overallTel.calls } : {}),
    ...(history?.runCalls !== undefined ? { estimatedCalls: history.runCalls } : {}),
    ...(history?.runRounds !== undefined ? { estimatedRounds: history.runRounds } : {}),
    ...(history?.runCalls !== undefined || history?.runRounds !== undefined
      ? { estimateSource: "history" as const }
      : {}),
    ...(entry.declaredPhases.length > 0 ? { done: donePhases, total: entry.declaredPhases.length } : {}),
    ...(fallbackBn !== undefined ? { bottleneck: fallbackBn } : {}),
    tree: boundProgressTree(rawTree, { mode: "owner" }),
  };
}

function foldReviewRuns(
  at: ReadSnapshot,
  sessionToRunIndex: Map<string, string>,
  filterKeys?: ReadonlySet<string>,
): McodeReviewRow[] {
  const records = readRecordsAt(at.journal, REVIEW_QUERY_TYPES, at.seq);
  if (records.length === 0) return [];

  const mcodeWorkflows = new Set<string>();
  const runs = new Map<string, MutableReviewRun>();
  const sessionKeyToRun = new Map<string, { runId: string; canonicalKey: string }>();

  const ensureRun = (runId: string, timestamp: number): MutableReviewRun => {
    let entry = runs.get(runId);
    if (!entry) {
      entry = {
        run: runId,
        state: "running",
        declaredPhases: [],
        enteredPhases: [],
        completedPhases: new Set(),
        activePhases: new Map(),
        blockingCount: 0,
        findingsCount: 0,
        questionsCount: 0,
        gapsCount: 0,
        lenses: [],
        startedLenses: new Set(),
        completedLenses: new Set(),
        failedLenses: new Set(),
        stepKeyToLens: new Map(),
        lensBySession: new Map(),
        prepareDone: false,
        sessions: new Map(),
        requestedAt: timestamp,
        updatedAt: timestamp,
      };
      runs.set(runId, entry);
    }
    if (timestamp > entry.updatedAt) entry.updatedAt = timestamp;
    return entry;
  };

  for (const rec of records) {
    const data = asRecord(rec.data);
    if (!data) continue;
    const recAt = Number(rec.at);

    if (rec.type === "workflow.registered") {
      const wfId = asString(data.workflow);
      const builtin = asRecord(data.builtin);
      const name = asString(data.name);
      if (
        wfId &&
        ((builtin?.plugin === "mcode-stack" && builtin.name === "pr-review") ||
          name === "mcode-stack-pr-review")
      ) {
        mcodeWorkflows.add(wfId);
      }
      continue;
    }

    if (rec.type === "session.started") {
      const sRef = asString(data.session);
      const sId = asString(data.id);
      const runId = asString(data.run);
      const canonicalKey = sId ?? sRef;
      if (runId && canonicalKey) {
        const entry = runs.get(runId);
        if (entry) {
          const activePhase =
            entry.activePhases.size > 0 ? [...entry.activePhases.values()].at(-1) : entry.lastPhase;
          const mappedLens =
            (sId ? entry.lensBySession.get(sId) : undefined) ??
            (sRef ? entry.lensBySession.get(sRef) : undefined) ??
            lensFromStepKey(asString(data.label) ?? asString(data.lens), asString(data.role));
          ensureReviewTelemetry(entry, canonicalKey, {
            ...(mappedLens === undefined ? {} : { lens: mappedLens }),
            ...(activePhase === undefined ? {} : { phase: activePhase }),
          });
          if (sRef) {
            sessionKeyToRun.set(sRef, { runId, canonicalKey });
            sessionToRunIndex.set(sRef, runId);
          }
          if (sId) {
            sessionKeyToRun.set(sId, { runId, canonicalKey });
            sessionToRunIndex.set(sId, runId);
          }
          if (recAt > entry.updatedAt) entry.updatedAt = recAt;
        }
      }
      continue;
    }

    if (rec.type === "session.turn-started" || rec.type === "session.turn-ended") {
      const sRef = asString(data.session);
      const mapped = sRef ? sessionKeyToRun.get(sRef) : undefined;
      if (mapped) {
        const entry = runs.get(mapped.runId);
        if (entry) {
          const tel = ensureReviewTelemetry(entry, mapped.canonicalKey);
          const turnNum = asPositiveInt(data.turn);
          if (turnNum !== undefined) tel.turns.add(turnNum);
          if (recAt > entry.updatedAt) entry.updatedAt = recAt;
        }
      }
      continue;
    }

    if (rec.type === "session.tool.delta") {
      const sRef = asString(data.session);
      const mapped = sRef ? sessionKeyToRun.get(sRef) : undefined;
      if (mapped) {
        const entry = runs.get(mapped.runId);
        if (entry) {
          const tel = ensureReviewTelemetry(entry, mapped.canonicalKey);
          const turnNum = asPositiveInt(data.turn);
          if (turnNum !== undefined) tel.turns.add(turnNum);
          const cov = asString(data.coverage);
          if (cov === "full") tel.hasExact = true;
          else if (cov === "turn-only" || cov === "partial") tel.hasTurnFallback = true;
          else if (cov === "none") tel.hasLowerBound = true;

          if (Array.isArray(data.rounds)) {
            for (const r of data.rounds) {
              const rId = asString(asRecord(r)?.roundId);
              if (rId) tel.rounds.add(rId);
            }
          }
          if (Array.isArray(data.entries)) {
            for (const e of data.entries) {
              const recObj = asRecord(e);
              const callId = asString(recObj?.callId);
              const tool = asString(recObj?.tool);
              const status = asString(recObj?.status) ?? "done";
              const started = typeof recObj?.started === "number" ? recObj.started : recAt;
              const ended = typeof recObj?.ended === "number" ? recObj.ended : undefined;
              if (callId && tool) {
                tel.calls.set(callId, {
                  tool,
                  status,
                  started,
                  ...(ended === undefined ? {} : { ended }),
                });
              }
            }
          }
          if (recAt > entry.updatedAt) entry.updatedAt = recAt;
        }
      }
      continue;
    }

    const runId = asString(data.run);
    if (!runId) continue;

    switch (rec.type) {
      case "workflow.run.requested":
      case "workflow.run.started": {
        const entry = ensureRun(runId, recAt);
        if (rec.type === "workflow.run.requested" || entry.requestedAt === 0) {
          entry.requestedAt = recAt;
        }
        const wfId = asString(data.workflow);
        if (wfId) entry.workflow = wfId;
        const file = asString(data.file);
        if (file) entry.file = file;
        const label = asString(data.label);
        if (label) entry.label = label;
        const directory = asString(data.directory);
        if (directory) entry.directory = directory;
        const args = asRecord(data.args);
        if (args) {
          const repo = asString(args.repo);
          if (repo) entry.repo = repo;
          const base = asString(args.base);
          if (base) entry.base = base;
          const head = asString(args.head);
          if (head) entry.head = head;
          const title = asString(args.title);
          if (title) entry.title = title;
        }
        if (Array.isArray(data.phases)) {
          const titles = data.phases
            .map((p) => asString(asRecord(p)?.title))
            .filter((t): t is string => t !== undefined);
          if (titles.length > 0) entry.declaredPhases = titles;
        }
        if (entry.state !== "finished") entry.state = "running";
        break;
      }
      case "workflow.phase.entered": {
        const entry = runs.get(runId);
        const branch = typeof data.branch === "string" ? data.branch : "";
        const phase = asString(data.phase);
        if (entry && phase) {
          const prevOnBranch = entry.activePhases.get(branch);
          if (prevOnBranch && prevOnBranch !== phase) entry.completedPhases.add(prevOnBranch);
          entry.activePhases.set(branch, phase);
          if (!entry.enteredPhases.includes(phase)) entry.enteredPhases.push(phase);
          entry.lastPhase = phase;
          if (recAt > entry.updatedAt) entry.updatedAt = recAt;
        }
        break;
      }
      case "workflow.phase.left": {
        const entry = runs.get(runId);
        const branch = typeof data.branch === "string" ? data.branch : "";
        if (entry) {
          const leftPhase = entry.activePhases.get(branch);
          if (leftPhase) entry.completedPhases.add(leftPhase);
          entry.activePhases.delete(branch);
          if (recAt > entry.updatedAt) entry.updatedAt = recAt;
        }
        break;
      }
      case "workflow.step.started": {
        const entry = runs.get(runId);
        const key = asString(data.key);
        const branch = asString(data.branch);
        if (entry && key) {
          const lens = lensFromStepKey(key, branch);
          if (lens) {
            entry.stepKeyToLens.set(key, lens);
            entry.startedLenses.add(lens);
            if (!entry.lenses.includes(lens)) entry.lenses.push(lens);
          }
          const sessId = sessionRefFromStep(data.wait, data.resource);
          if (sessId) {
            const canonicalKey = sessionKeyToRun.get(sessId)?.canonicalKey ?? sessId;
            if (lens) entry.lensBySession.set(sessId, lens);
            const activePhase =
              (branch !== undefined ? entry.activePhases.get(branch) : undefined) ??
              (entry.activePhases.size > 0 ? [...entry.activePhases.values()].at(-1) : entry.lastPhase);
            ensureReviewTelemetry(entry, canonicalKey, {
              ...(lens === undefined ? {} : { lens }),
              ...(activePhase === undefined ? {} : { phase: activePhase }),
            });
            sessionKeyToRun.set(sessId, { runId, canonicalKey });
            sessionToRunIndex.set(sessId, runId);
          }
          if (recAt > entry.updatedAt) entry.updatedAt = recAt;
        }
        break;
      }
      case "workflow.step.settled": {
        const entry = runs.get(runId);
        const key = asString(data.key);
        const outcome = asRecord(data.outcome);
        if (entry && outcome?.status === "completed") {
          if (key === "prepare") {
            entry.prepareDone = true;
            const val = asRecord(outcome.value);
            const plan = val?.ok === true ? asRecord(val.plan) : undefined;
            if (plan) {
              const tier = asTier(plan.tier);
              if (tier) entry.tier = tier;
              const lenses = parseLenses(plan.lenses);
              if (lenses.length > 0) entry.lenses = lenses;
              const revs = parseRevisions(plan.revisions);
              if (revs) entry.revisions = revs;
            }
          }
          if (key) {
            const lens = entry.stepKeyToLens.get(key) ?? lensFromStepKey(key, undefined);
            if (lens) entry.completedLenses.add(lens);
          }
          if (recAt > entry.updatedAt) entry.updatedAt = recAt;
        } else if (entry && outcome?.status === "failed" && key) {
          const lens = entry.stepKeyToLens.get(key) ?? lensFromStepKey(key, undefined);
          if (lens) entry.failedLenses.add(lens);
          if (recAt > entry.updatedAt) entry.updatedAt = recAt;
        }
        break;
      }
      case "workflow.run.paused": {
        const entry = ensureRun(runId, recAt);
        entry.state = "paused";
        const reason = asString(data.reason);
        if (reason) entry.pauseReason = reason;
        break;
      }
      case "workflow.run.pause-requested": {
        const entry = ensureRun(runId, recAt);
        if (entry.state === "running") entry.state = "paused";
        break;
      }
      case "workflow.run.continued": {
        const entry = runs.get(runId);
        if (entry && entry.state !== "finished") {
          entry.state = "running";
          delete entry.pauseReason;
          if (recAt > entry.updatedAt) entry.updatedAt = recAt;
        }
        break;
      }
      case "workflow.run.finished": {
        const entry = ensureRun(runId, recAt);
        entry.state = "finished";
        entry.activePhases.clear();
        const outcome = asRecord(data.outcome);
        const status = asString(outcome?.status);
        if (
          status === "done" ||
          status === "failed" ||
          status === "cancelled" ||
          status === "superseded"
        ) {
          entry.outcomeStatus = status;
        }
        if (status === "done") {
          const parsed = ReviewResult.safeParse(outcome?.result);
          if (parsed.success) {
            const res = parsed.data;
            if (res.tier !== null) entry.tier = res.tier;
            entry.verdict = res.verdict;
            if (res.revisions !== null) entry.revisions = res.revisions;
            entry.blockingCount = res.blocking.length;
            entry.findingsCount = res.findings.length;
            entry.questionsCount = res.questions.length;
            entry.gapsCount = res.coverage.gaps.length;
            entry.coverageComplete = res.coverage.complete;
            entry.human = res.human;
            entry.lenses = res.coverage.lenses.map((l) => l.lens);
            entry.lensesTotalOverride = res.coverage.lenses.length;
            const doneLenses = res.coverage.lenses.filter(
              (l) => l.expected === 0 || l.reviewed.length >= l.expected,
            );
            for (const l of doneLenses) entry.completedLenses.add(l.lens);
            entry.lensesCompletedOverride = doneLenses.length;
          }
        } else if (status === "failed") {
          const errMsg = asString(asRecord(outcome?.error)?.message);
          if (errMsg) entry.pauseReason = errMsg;
        }
        break;
      }
      case "workflow.run.superseded": {
        const entry = ensureRun(runId, recAt);
        entry.state = "finished";
        entry.outcomeStatus = "superseded";
        entry.activePhases.clear();
        break;
      }
    }
  }

  const reviewHistory = collectReviewHistory(runs, mcodeWorkflows);

  const out: McodeReviewRow[] = [];
  for (const entry of runs.values()) {
    if (filterKeys && !filterKeys.has(entry.run)) continue;

    const isMcode =
      (entry.workflow !== undefined &&
        (mcodeWorkflows.has(entry.workflow) ||
          entry.workflow === "mcode-stack-pr-review" ||
          entry.workflow === "pr-review")) ||
      isMcodeReviewFile(entry.file);
    if (!isMcode) continue;

    const currentPhase =
      entry.activePhases.size > 0
        ? [...entry.activePhases.values()].at(-1)
        : entry.lastPhase;
    const phaseIdx =
      currentPhase && entry.declaredPhases.length > 0
        ? entry.declaredPhases.indexOf(currentPhase)
        : -1;
    const lensesTotal = entry.lensesTotalOverride ?? entry.lenses.length;
    const lensesCompleted = entry.lensesCompletedOverride ?? entry.completedLenses.size;

    const baseName = repoBasename(entry.repo ?? entry.directory);
    const fallbackLabel =
      entry.title ??
      (baseName && entry.head ? `${baseName} (${entry.head.slice(0, 12)})` : baseName ?? entry.run);
    const history = computeReviewHistoricalMedians(reviewHistory, entry.run);
    const progress = buildReviewProgress(entry, currentPhase, lensesCompleted, lensesTotal, history);

    out.push({
      run: entry.run,
      ...(entry.workflow === undefined ? {} : { workflow: entry.workflow }),
      label: entry.label ?? fallbackLabel,
      ...(entry.title === undefined ? {} : { title: entry.title }),
      ...(entry.repo === undefined ? {} : { repo: entry.repo }),
      ...(entry.directory === undefined ? {} : { directory: entry.directory }),
      ...(entry.base === undefined ? {} : { base: entry.base }),
      ...(entry.head === undefined ? {} : { head: entry.head }),
      ...(entry.revisions === undefined ? {} : { revisions: entry.revisions }),
      state: entry.state,
      ...(entry.outcomeStatus === undefined ? {} : { outcomeStatus: entry.outcomeStatus }),
      ...(entry.pauseReason === undefined ? {} : { pauseReason: entry.pauseReason }),
      ...(currentPhase === undefined ? {} : { currentPhase }),
      ...(phaseIdx >= 0 ? { phaseIndex: phaseIdx + 1 } : {}),
      ...(entry.declaredPhases.length > 0 ? { phaseTotal: entry.declaredPhases.length } : {}),
      ...(entry.tier === undefined ? {} : { tier: entry.tier }),
      ...(entry.verdict === undefined ? {} : { verdict: entry.verdict }),
      blockingCount: entry.blockingCount,
      findingsCount: entry.findingsCount,
      questionsCount: entry.questionsCount,
      gapsCount: entry.gapsCount,
      lenses: entry.lenses,
      lensesCompleted,
      lensesTotal,
      ...(entry.coverageComplete === undefined ? {} : { coverageComplete: entry.coverageComplete }),
      ...(entry.human === undefined ? {} : { human: entry.human }),
      progress,
      requestedAt: entry.requestedAt,
      updatedAt: entry.updatedAt,
    });
  }

  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

// ---------------------------------------------------------------------------
// Surface Factory & UI Module Manifest
// ---------------------------------------------------------------------------

/** Build the `mcode-stack.reviews` source, slice, and UI module manifest. */
export function createMcodeStackSurface(): McodeStackSurfaces {
  const sessionToRun = new Map<string, string>();

  const source = defineSource<string, McodeReviewRow, McodeReviewSafeRow>({
    id: "mcode-stack.reviews",
    warmPartitions: ["default"],
    key: (row) => row.run,
    affected(commit: Commit): readonly Change<string>[] {
      const keys = new Set<string>();
      let needsReset = false;

      for (const rec of commit.records) {
        const data = asRecord(rec.data);
        if (rec.type === "workflow.registered") {
          const builtin = asRecord(data?.builtin);
          if (builtin?.plugin === "mcode-stack" || asString(data?.name) === "mcode-stack-pr-review") {
            needsReset = true;
          }
          continue;
        }
        if (
          rec.type.startsWith("workflow.run.") ||
          rec.type.startsWith("workflow.phase.") ||
          rec.type.startsWith("workflow.step.")
        ) {
          const runId = asString(data?.run);
          if (runId) {
            keys.add(runId);
          } else {
            needsReset = true;
          }
          continue;
        }
        if (rec.type === "session.started") {
          const runId = asString(data?.run);
          if (runId) {
            const sRef = asString(data?.session);
            const sId = asString(data?.id);
            if (sRef) sessionToRun.set(sRef, runId);
            if (sId) sessionToRun.set(sId, runId);
            keys.add(runId);
          }
          continue;
        }
        if (
          rec.type === "session.turn-started" ||
          rec.type === "session.turn-ended" ||
          rec.type === "session.tool.delta"
        ) {
          const sRef = asString(data?.session);
          const runId = sRef ? sessionToRun.get(sRef) : undefined;
          if (runId) keys.add(runId);
        }
      }

      if (needsReset) return [{ kind: "reset", partition: "default" }];
      return keys.size > 0 ? [{ kind: "keys", keys: [...keys] }] : [];
    },
    snapshot(_partition, at) {
      const rows = foldReviewRuns(at, sessionToRun);
      return {
        rows,
        rev: `mcode-stack.reviews:${String(at.seq)}:${String(rows.length)}`,
        observedAt: at.at,
      };
    },
    lookup(keys, at) {
      const rows = keys.length > 0 ? foldReviewRuns(at, sessionToRun, new Set(keys)) : [];
      return { rows, rev: `mcode-stack.reviews:${String(at.seq)}`, observedAt: at.at };
    },
    visible(auth: ReadContext, row: McodeReviewRow): McodeReviewSafeRow | null {
      if (
        !auth.isOwner &&
        !auth.canCall("mcode-stack.roles") &&
        !auth.canCall("workflow.runs")
      ) {
        return null;
      }
      if (auth.audience === "publicLine") {
        // Redact repository paths, branch/ref names, and PR titles on public statuslines.
        return {
          run: row.run,
          ...(row.workflow === undefined ? {} : { workflow: row.workflow }),
          label: row.tier ? `Jiachen ${row.tier} review` : "Jiachen review",
          state: row.state,
          ...(row.outcomeStatus === undefined ? {} : { outcomeStatus: row.outcomeStatus }),
          ...(row.currentPhase === undefined ? {} : { currentPhase: row.currentPhase }),
          ...(row.phaseIndex === undefined ? {} : { phaseIndex: row.phaseIndex }),
          ...(row.phaseTotal === undefined ? {} : { phaseTotal: row.phaseTotal }),
          ...(row.tier === undefined ? {} : { tier: row.tier }),
          ...(row.verdict === undefined ? {} : { verdict: row.verdict }),
          blockingCount: row.blockingCount,
          findingsCount: row.findingsCount,
          questionsCount: row.questionsCount,
          gapsCount: row.gapsCount,
          lenses: row.lenses,
          lensesCompleted: row.lensesCompleted,
          lensesTotal: row.lensesTotal,
          ...(row.coverageComplete === undefined ? {} : { coverageComplete: row.coverageComplete }),
          ...(row.human === undefined ? {} : { human: row.human }),
          progress: redactProgressForAudience(row.progress, "publicLine"),
          requestedAt: row.requestedAt,
          updatedAt: row.updatedAt,
          redacted: true,
        };
      }
      if (auth.audience === "model") {
        return {
          ...row,
          progress: redactProgressForAudience(row.progress, "model"),
          redacted: false,
        };
      }
      return { ...row, redacted: false };
    },
    inScope(scope: ResolvedScope, row: McodeReviewSafeRow): boolean {
      if (scope.kind === "run" && scope.run !== undefined) {
        return row.run === scope.run;
      }
      if (scope.kind === "project" && scope.rootPath !== undefined) {
        return matchesProjectRoot(scope.rootPath, row.repo ?? row.directory);
      }
      return true;
    },
  });

  const reviewsSlice = defineSlice<McodeReviewSafeRow>({
    id: "mcode-stack.reviews",
    source,
    title: "Jiachen Reviews",
    more: target.screen("mcode-stack.reviews"),
    scopeMode: "any",
    select: (row) => row.outcomeStatus !== "superseded",
    project(row): Item {
      const needsHuman = row.verdict === "needs_human";
      const severity: Severity =
        needsHuman || row.state === "paused" || row.outcomeStatus === "failed"
          ? "act"
          : row.verdict === "request_changes" || row.blockingCount > 0
            ? "notice"
            : row.state === "running"
              ? "info"
              : "quiet";

      const measures: Measure[] = [];
      if (row.state !== "finished" && row.currentPhase !== undefined) {
        measures.push({
          kind: "phase",
          name: row.currentPhase,
          ...(row.phaseIndex === undefined ? {} : { step: row.phaseIndex }),
          ...(row.phaseTotal === undefined ? {} : { total: row.phaseTotal }),
        });
      } else if (row.verdict !== undefined) {
        measures.push({ kind: "phase", name: row.verdict });
      }
      if (row.lensesTotal > 0) {
        measures.push({
          kind: "count",
          value: row.lensesCompleted,
          total: row.lensesTotal,
          label: "lenses",
        });
      }
      if (row.blockingCount > 0) {
        measures.push({ kind: "count", value: row.blockingCount, label: "blocking" });
      }
      measures.push({ kind: "time", at: row.updatedAt, meaning: "since" });

      const tierTag = row.tier ? `[${row.tier}]` : undefined;
      const short = row.redacted
        ? [
            "Jiachen",
            row.tier,
            row.verdict ?? row.currentPhase ?? row.state,
            row.blockingCount > 0 ? `${String(row.blockingCount)} blocking` : undefined,
          ]
            .filter(Boolean)
            .join(" · ")
        : [
            tierTag,
            row.verdict ?? row.currentPhase ?? row.state,
            row.blockingCount > 0 ? `${String(row.blockingCount)} blocking` : undefined,
            row.lensesTotal > 0 ? `${String(row.lensesCompleted)}/${String(row.lensesTotal)} lenses` : undefined,
          ]
            .filter(Boolean)
            .join(" · ");

      const subtitle = row.redacted
        ? undefined
        : [
            repoBasename(row.repo ?? row.directory),
            row.base && row.head ? `${row.base}..${row.head.slice(0, 12)}` : undefined,
            row.findingsCount > 0 ? `${String(row.findingsCount)} findings` : undefined,
            row.gapsCount > 0 ? `${String(row.gapsCount)} gaps` : undefined,
            row.questionsCount > 0 ? `${String(row.questionsCount)} questions` : undefined,
          ]
            .filter(Boolean)
            .join(" · ") || undefined;

      return {
        id: `mcode-stack.review/${row.run}`,
        subject: { kind: "run", id: row.run },
        ...(needsHuman ? { decisionKey: `run:${row.run}` } : {}),
        severity,
        short,
        title: row.redacted ? row.label : row.title ?? row.label,
        ...(subtitle === undefined ? {} : { subtitle }),
        origin: "system",
        measures,
        progress: row.progress,
        open: target.screen("mcode-stack.reviews", { run: row.run }),
        commands:
          row.state === "finished"
            ? ["workflow.inspect", "mcode-stack.review.prepare"]
            : ["workflow.inspect", "workflow.stop"],
        run: row.run,
        sortAt: row.updatedAt,
      };
    },
  });

  return {
    source,
    slices: [reviewsSlice],
    uiModule: mcodeStackUiModule(),
  };
}

/** Static `UiModule` manifest for `@niwa-labs/niwa-mcode-stack`. */
export function mcodeStackUiModule(): UiModule {
  return defineUiModule({
    id: "mcode-stack",
    entry: fileURLToPath(new URL("./ui/index.tsx", import.meta.url)),
    screens: [
      {
        id: "mcode-stack.reviews",
        title: "Jiachen Review",
        params: z.object({
          run: z.string().optional(),
          tab: z.enum(["reviews", "prepare", "roles"]).optional(),
          repo: z.string().optional(),
          number: z.union([z.number().int().positive(), z.string()]).optional(),
          head: z.string().optional(),
        }),
        layouts: ["full", "pane", "card"],
        commands: ["mcode-stack.review.prepare", "mcode-stack.roles", "workflow.start", "request.answer"],
        description:
          "Jiachen multi-lens PR reviews: tier and lens progress, P0–P3 verified findings, coverage gaps, human questions, and local review.prepare runner.",
      },
      {
        id: "mcode-stack.pr",
        title: "Jiachen Review",
        params: z.object({
          repo: z.string().optional(),
          number: z.union([z.number().int().positive(), z.string()]).optional(),
          head: z.string().optional(),
        }),
        layouts: ["pane", "card", "full"],
        commands: ["mcode-stack.review.prepare", "workflow.inspect"],
        description: "Jiachen PR review runs matching a pull request head commit or repository.",
      },
    ],
    related: [
      {
        kind: "pr",
        section: "jiachen",
        title: "Jiachen Review",
        screen: "mcode-stack.reviews",
      },
    ],
  });
}
