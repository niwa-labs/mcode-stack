/**
 * Browser-safe data loaders and types for Jiachen PR review screens (`@niwa-labs/mcode-stack`).
 */

import type { NiwaClient, ViewerSummary } from "@niwa-labs/niwa/ui";
import type { WorkState } from "@niwa-labs/niwa/ui-kit";

import {
  PrepareResult,
  ReviewResult,
  type CoverageGap,
  type Finding,
  type PreparePlan,
  type ReviewResult as ReviewResultType,
} from "../contracts.ts";
import type { Lens } from "../roles.ts";

export type Dict = Record<string, any>;

export interface ReviewRunSummary {
  readonly run: string;
  readonly name?: string;
  readonly label?: string;
  readonly state: string;
  readonly workflow?: string;
  readonly directory?: string;
  readonly requestedAt?: string;
  readonly updatedAt?: string;
  readonly about?: string;
  readonly phases?: readonly { readonly title: string; readonly state: string; readonly detail?: string }[];
}

export interface ReviewRolesInfo {
  readonly roles: {
    readonly reviewer: { readonly harness: string; readonly model?: string; readonly effort?: string };
    readonly verifier: { readonly harness: string; readonly model?: string; readonly effort?: string };
    readonly lenses?: Partial<Record<Lens, { readonly harness: string; readonly model?: string; readonly effort?: string }>>;
  };
  readonly cwd: string | null;
}

export interface ReviewWorkflowMeta {
  readonly id: string;
  readonly version: string;
  readonly description?: string;
}

export interface InspectedReviewRun {
  readonly run: string;
  readonly state: string;
  readonly args: {
    readonly repo?: string;
    readonly base?: string;
    readonly head?: string;
    readonly title?: string;
    readonly description?: string;
    readonly askHuman?: boolean;
  };
  readonly phases: readonly { readonly title: string; readonly state: string; readonly detail?: string }[];
  readonly preparedPlan?: PreparePlan;
  readonly result?: ReviewResultType;
  readonly openRequest?: Dict;
  readonly errorMessage?: string;
}

export interface McodeWorkspaceData {
  readonly viewer: ViewerSummary | null;
  readonly workflow?: ReviewWorkflowMeta;
  readonly runs: readonly ReviewRunSummary[];
  readonly roles: ReviewRolesInfo | null;
  readonly selected?: InspectedReviewRun;
  readonly warnings: readonly string[];
  can(action: string): boolean;
}

export const SEVERITY_ORDER: Readonly<Record<string, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err && typeof (err as Dict).message === "string") {
    return (err as Dict).message;
  }
  return String(err);
}

export function reviewWorkState(state: string | undefined, verdict?: string): WorkState {
  if (verdict === "needs_human") return "waiting";
  if (verdict === "request_changes") return "failed";
  if (verdict === "pass") return "done";
  switch (state) {
    case "running":
    case "current":
      return "running";
    case "paused":
    case "waiting":
      return "waiting";
    case "finished":
    case "done":
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
    case "stopped":
    case "superseded":
      return "stopped";
    default:
      return "pending";
  }
}

export function verdictBadgeVariant(
  verdict: string | undefined,
): "default" | "secondary" | "destructive" | "outline" {
  switch (verdict) {
    case "pass":
      return "secondary";
    case "request_changes":
      return "destructive";
    case "needs_human":
      return "default";
    default:
      return "outline";
  }
}

export function severityBadgeVariant(
  severity: string,
): "default" | "secondary" | "destructive" | "outline" {
  switch (severity) {
    case "P0":
    case "P1":
      return "destructive";
    case "P2":
      return "default";
    default:
      return "secondary";
  }
}

export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const rankDiff = (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
    if (rankDiff !== 0) return rankDiff;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    return a.line - b.line;
  });
}

async function paginate(
  client: NiwaClient,
  action: string,
  baseInput: Dict,
  listKey = "items",
  maxPages = 20,
): Promise<Dict[]> {
  const out: Dict[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const res: Dict = await client.call<Dict>(action, cursor ? { ...baseInput, cursor } : baseInput);
    const items = Array.isArray(res?.[listKey])
      ? (res[listKey] as Dict[])
      : Array.isArray(res?.entries)
        ? (res.entries as Dict[])
        : [];
    out.push(...items);
    const next = typeof res?.nextCursor === "string" && res.nextCursor.length > 0 ? res.nextCursor : undefined;
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  return out;
}

export async function findReviewWorkflow(client: NiwaClient): Promise<{
  readonly workflow?: ReviewWorkflowMeta;
  readonly ids: ReadonlySet<string>;
}> {
  const items = await paginate(client, "workflow.list", { plugin: "mcode-stack", detail: "full", limit: 100 });
  const matched = items.filter(
    (w) =>
      typeof w.id === "string" &&
      ((w.builtin?.plugin === "mcode-stack" && w.builtin?.name === "pr-review") ||
        w.name === "mcode-stack-pr-review"),
  );
  const ids = new Set(matched.map((w) => String(w.id)));
  const primary = matched.find((w) => !w.broken && typeof w.version === "string" && w.version.length > 0) ?? matched[0];
  return {
    ids,
    ...(primary
      ? {
          workflow: {
            id: String(primary.id),
            version: String(primary.version ?? ""),
            ...(typeof primary.description === "string" ? { description: primary.description } : {}),
          },
        }
      : {}),
  };
}

export async function listReviewRuns(
  client: NiwaClient,
  workflowIds: ReadonlySet<string>,
  targetRunId?: string,
): Promise<ReviewRunSummary[]> {
  const fetchState = async (state: string): Promise<ReviewRunSummary[]> => {
    const rows: ReviewRunSummary[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 12; page += 1) {
      const res: Dict = await client.call<Dict>("workflow.runs", {
        state,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      const entries = Array.isArray(res?.entries) ? (res.entries as ReviewRunSummary[]) : [];
      rows.push(
        ...entries.filter(
          (e) =>
            (e.workflow !== undefined && workflowIds.has(e.workflow)) ||
            e.name === "mcode-stack-pr-review",
        ),
      );
      if (targetRunId && rows.some((r) => r.run === targetRunId)) break;
      if (state === "finished" && rows.length >= 40) break;
      const next = typeof res?.nextCursor === "string" && res.nextCursor.length > 0 ? res.nextCursor : undefined;
      if (!next || seen.has(next)) break;
      seen.add(next);
      cursor = next;
    }
    return rows;
  };
  const combined = (await Promise.all(["running", "paused", "finished"].map(fetchState))).flat();
  return Array.from(new Map(combined.map((r) => [r.run, r])).values()).sort(
    (a, b) => Date.parse(b.requestedAt ?? "") - Date.parse(a.requestedAt ?? ""),
  );
}

export async function inspectReviewRun(client: NiwaClient, run: string): Promise<InspectedReviewRun> {
  const [view, openReqs] = await Promise.all([
    client.call<Dict>("workflow.inspect", { run, includeResult: true, limit: 100 }),
    paginate(client, "request.open", { to: { kind: "owner" }, includeInput: true, limit: 50 }, "requests", 2).catch(
      () => [] as Dict[],
    ),
  ]);

  const statusObj = (view.status ?? {}) as Dict;
  const invocationArgs = (view.invocation?.args ?? statusObj.invocation?.args ?? {}) as Dict;
  const phases = Array.isArray(view.phases)
    ? (view.phases as { title: string; state: string; detail?: string }[])
    : [];

  let preparedPlan: PreparePlan | undefined;
  if (Array.isArray(view.steps)) {
    const prepStep = view.steps.find(
      (s: Dict) => s.key === "prepare" || s.action === "mcode-stack.review.prepare",
    );
    if (prepStep?.result) {
      const parsedPrep = PrepareResult.safeParse(prepStep.result);
      if (parsedPrep.success && parsedPrep.data.ok) {
        preparedPlan = parsedPrep.data.plan;
      }
    }
  }

  let parsedResult: ReviewResultType | undefined;
  if (statusObj.outcome?.status === "done") {
    const parsed = ReviewResult.safeParse(statusObj.outcome.result);
    if (parsed.success) parsedResult = parsed.data;
  }

  const openRequest = openReqs.find((req) => {
    const from = req.from;
    if (from?.kind === "run" && from.id === run) return true;
    if (from?.kind === "client" && from.id === `run:${run}`) return true;
    return Array.isArray(statusObj.requests) && statusObj.requests.some((r: any) => (r.id ?? r) === req.id);
  });

  const errMsg =
    typeof statusObj.outcome?.error?.message === "string"
      ? statusObj.outcome.error.message
      : typeof statusObj.reason === "string"
        ? statusObj.reason
        : undefined;

  return {
    run,
    state: String(statusObj.state ?? "unknown"),
    args: {
      ...(typeof invocationArgs.repo === "string" ? { repo: invocationArgs.repo } : {}),
      ...(typeof invocationArgs.base === "string" ? { base: invocationArgs.base } : {}),
      ...(typeof invocationArgs.head === "string" ? { head: invocationArgs.head } : {}),
      ...(typeof invocationArgs.title === "string" ? { title: invocationArgs.title } : {}),
      ...(typeof invocationArgs.description === "string" ? { description: invocationArgs.description } : {}),
      ...(typeof invocationArgs.askHuman === "boolean" ? { askHuman: invocationArgs.askHuman } : {}),
    },
    phases,
    ...(preparedPlan ? { preparedPlan } : {}),
    ...(parsedResult ? { result: parsedResult } : {}),
    ...(openRequest ? { openRequest } : {}),
    ...(errMsg ? { errorMessage: errMsg } : {}),
  };
}

export async function loadMcodeWorkspace(
  client: NiwaClient,
  selectedRunId?: string,
): Promise<McodeWorkspaceData> {
  const warnings: string[] = [];
  let viewer: ViewerSummary | null = null;
  try {
    viewer = await client.viewer();
  } catch (err) {
    warnings.push(errorText(err));
  }

  const can = (action: string): boolean => {
    if (!viewer) return true;
    if (viewer.isOwner) return true;
    if (!viewer.allowedActions) return false;
    return viewer.allowedActions.includes(action) || viewer.allowedActions.includes("*");
  };

  let workflowMeta: ReviewWorkflowMeta | undefined;
  let workflowIds: ReadonlySet<string> = new Set();
  try {
    const found = await findReviewWorkflow(client);
    workflowMeta = found.workflow;
    workflowIds = found.ids;
  } catch (err) {
    warnings.push(errorText(err));
  }

  const [runs, roles] = await Promise.all([
    listReviewRuns(client, workflowIds, selectedRunId).catch((err) => {
      warnings.push(errorText(err));
      return [] as ReviewRunSummary[];
    }),
    can("mcode-stack.roles")
      ? client.call<ReviewRolesInfo>("mcode-stack.roles", {}).catch(() => null)
      : Promise.resolve(null),
  ]);

  const effectiveRun = selectedRunId ?? runs[0]?.run;
  let selected: InspectedReviewRun | undefined;
  if (effectiveRun) {
    try {
      selected = await inspectReviewRun(client, effectiveRun);
    } catch (err) {
      warnings.push(errorText(err));
    }
  }

  return {
    viewer,
    ...(workflowMeta ? { workflow: workflowMeta } : {}),
    runs,
    roles,
    ...(selected ? { selected } : {}),
    warnings,
    can,
  };
}

export async function runLocalPrepare(
  client: NiwaClient,
  input: { readonly repo: string; readonly base: string; readonly head: string; readonly cursor?: string },
): Promise<{ readonly ok: true; readonly plan: PreparePlan } | { readonly ok: false; readonly reason: string }> {
  const raw = await client.call<unknown>("mcode-stack.review.prepare", {
    repo: input.repo,
    base: input.base,
    head: input.head,
    ...(input.cursor ? { cursor: input.cursor } : {}),
  });
  return PrepareResult.parse(raw);
}

export function matchesPrReview(
  inspected: InspectedReviewRun,
  pr: { readonly repo: string; readonly head?: string },
): boolean {
  const head = pr.head?.trim().toLowerCase();
  if (head) {
    const runHead = (inspected.result?.revisions?.head ?? inspected.preparedPlan?.revisions.head ?? inspected.args.head ?? "")
      .trim()
      .toLowerCase();
    if (runHead && (runHead === head || runHead.startsWith(head) || head.startsWith(runHead))) {
      return true;
    }
  }
  const prRepoTail = pr.repo.split("/").at(-1)?.toLowerCase();
  const runRepoTail = inspected.args.repo?.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1)?.toLowerCase();
  if (!head && prRepoTail && runRepoTail && prRepoTail === runRepoTail) {
    return true;
  }
  return false;
}

export type { CoverageGap, Finding, PreparePlan };
