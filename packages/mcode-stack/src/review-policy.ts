import type { z } from "zod";

import type { Candidate, CoverageGap, Finding, LensAnswer, Patch, ReviewPlan, ReviewResult, Tier, Verification } from "./contracts.ts";
import { Lens } from "./roles.ts";

type LensName = z.infer<typeof Lens>;
export const planLenses = (count: number, diffBytes: number): { tier: z.infer<typeof Tier>; lenses: LensName[] } => {
  const tier = count > 60 || diffBytes > 1024 * 1024 ? "XL"
    : count > 25 || diffBytes > 400 * 1024 ? "L"
    : count <= 8 && diffBytes <= 120 * 1024 ? "S" : "M";
  return { tier, lenses: tier === "S" || tier === "M" ? ["general"] : Lens.options.filter((one) => one !== "general") };
};

export interface Reviewed {
  lens: LensName;
  reviewed: string[];
  findings: Finding[];
  questions: ReviewResult["questions"];
  gaps: CoverageGap[];
}

export function uncovered(stage: CoverageGap["stage"], reason: string, details: Omit<CoverageGap, "stage" | "reason"> = {}): CoverageGap {
  return { stage, reason, ...details };
}

function isChangedLine(patch: Patch, target: z.infer<typeof Candidate>): boolean {
  let base = 0;
  let head = 0;
  for (const line of patch.text.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk !== null) {
      base = Number(hunk[1]);
      head = Number(hunk[2]);
      continue;
    }
    if (base === 0 && head === 0) continue;
    if (line.startsWith("-")) {
      const oldPath = patch.oldPath ?? patch.path;
      if (target.side === "base" && target.path === oldPath && target.line === base) return true;
      base += 1;
    } else if (line.startsWith("+")) {
      if (target.side === "head" && target.path === patch.path && target.line === head) return true;
      head += 1;
    } else if (line.startsWith(" ")) {
      base += 1;
      head += 1;
    }
  }
  return false;
}

export function reviewAnswer(lens: LensName, batch: Patch[], answer: z.infer<typeof LensAnswer>, prefix: string): Reviewed {
  const reviewed = batch.map(({ path }) => path).filter((path) => answer.reviewed.includes(path));
  const missing = batch.map(({ path }) => path).filter((path) => !reviewed.includes(path));
  const findings: Finding[] = [];
  const questions = answer.questions.map((question) => ({ lens, ...question }));
  const gaps = missing.length === 0 ? [] : [uncovered("review", "Reviewer did not report reading every assigned patch.", { lens, paths: missing })];
  for (const [index, candidate] of answer.findings.entries()) {
    if (candidate.severity === "P3" || candidate.evidenceLevel < 2) continue;
    if (!batch.some((patch) => isChangedLine(patch, candidate))) {
      if (needsVerification(candidate)) gaps.push(uncovered("review", "A material finding did not cite a changed line.", { lens, paths: [candidate.path] }));
      continue;
    }
    findings.push({ ...candidate, lens, id: `${prefix}-${String(index + 1)}` });
  }
  return { lens, reviewed, findings, questions, gaps };
}

export const needsVerification = (finding: Pick<Finding, "severity">): boolean => finding.severity === "P0" || finding.severity === "P1";
type VerdictRow = z.infer<typeof Verification>;

export function verificationOf(findings: Finding[], rows: VerdictRow[]): { findings: Finding[]; gaps: CoverageGap[] } {
  const pending: string[] = [];
  const verified = findings.map((finding) => {
    if (!needsVerification(finding)) return finding;
    const matches = rows.filter((row) => row.id === finding.id);
    const row = matches.length === 1 ? matches[0] : undefined;
    if (row === undefined || row.status === "uncertain") pending.push(finding.id);
    if (row === undefined) return finding;
    const { id: _id, ...verification } = row;
    return { ...finding, verification };
  });
  return { findings: verified, gaps: pending.length === 0 ? [] : [uncovered("verify", "Material findings lack a conclusive independent answer.", { findingIds: pending })] };
}

function isBlocking(finding: Finding): boolean {
  return needsVerification(finding) && finding.introduced === "this_mr" && finding.evidenceLevel >= 3 &&
    finding.verification?.status === "confirmed" && needsVerification(finding.verification);
}

function sortedFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) =>
    a.severity.localeCompare(b.severity, "en") || a.path.localeCompare(b.path, "en") || a.line - b.line || a.id.localeCompare(b.id, "en"));
}

function dedupeSpots(findings: Finding[]): Finding[] {
  const blockingFirst = [...findings].sort((a, b) =>
    Number(isBlocking(b)) - Number(isBlocking(a)) ||
    a.severity.localeCompare(b.severity, "en") ||
    b.evidenceLevel - a.evidenceLevel);
  const spots = new Map<string, LensName>();
  return sortedFindings(blockingFirst.filter((finding) => {
    if (!finding.symbol) return true;
    const spot = JSON.stringify([finding.path, finding.side, finding.line, finding.symbol]);
    const lens = spots.get(spot);
    if (lens === undefined) spots.set(spot, finding.lens);
    return lens === undefined || lens === finding.lens;
  }));
}

export function outcome(
  plan: ReviewPlan | null,
  lanes: Reviewed[],
  allFindings: Finding[],
  gaps: CoverageGap[],
): ReviewResult {
  const rejected = sortedFindings(allFindings.filter((finding) => finding.verification?.status === "rejected"));
  const accepted = allFindings.filter((finding) => finding.verification?.status !== "rejected");
  const findings = dedupeSpots(accepted);
  const blocking = findings.filter(isBlocking).map((finding) => finding.id);
  const questions = lanes.flatMap((lane) => lane.questions);
  const openMaterial = accepted.some((finding) => needsVerification(finding) && finding.introduced !== "pre_existing" && !isBlocking(finding));
  const coverage = {
    complete: gaps.length === 0,
    lenses: (plan?.lenses ?? []).map((lens) => ({
      lens, expected: (plan?.patches.length ?? 0) + (plan?.unavailable.length ?? 0),
      reviewed: lanes.filter((lane) => lane.lens === lens).flatMap((lane) => lane.reviewed),
    })),
    skipped: plan?.skipped ?? [],
    gaps,
  };
  const verdict = blocking.length > 0 ? "request_changes" : !coverage.complete || questions.length > 0 || openMaterial ? "needs_human" : "pass";
  return {
    revisions: plan?.revisions ?? null, tier: plan?.tier ?? null, verdict,
    exitCode: verdict === "pass" ? 0 : verdict === "request_changes" ? 10 : 11,
    findings, rejected, blocking, questions, coverage, human: "not_requested", publication: "local_only",
  };
}
