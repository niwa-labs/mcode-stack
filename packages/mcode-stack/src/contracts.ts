import { z } from "zod";

import { Lens } from "./roles.ts";

const Repo = z.string().min(1).max(4096);
const Revision = z.string().min(1).max(256).regex(/^[^\u0000-\u0020\u007f]+$/u);
export const Commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const Path = z.string().min(1).max(4096);
const Line = z.number().int().min(1);
export const Tier = z.enum(["S", "M", "L", "XL"]);
const Side = z.enum(["base", "head"]);
export const ReviewSubject = z.strictObject({ repo: Repo, base: Revision, head: Revision });
export const ReviewInput = ReviewSubject.extend({
  title: z.string().max(400).optional(),
  description: z.string().max(12_000).optional(),
  askHuman: z.boolean().default(false),
});
export type ReviewInput = z.input<typeof ReviewInput>;

export const Revisions = z.strictObject({ base: Commit, mergeBase: Commit, head: Commit });
export const Patch = z.strictObject({
  path: Path,
  oldPath: Path.optional(),
  text: z.string(),
  bytes: z.number().int().nonnegative(),
});
export type Patch = z.infer<typeof Patch>;

const Skipped = z.strictObject({
  path: Path,
  reason: z.enum(["binary", "lockfile", "unchanged-rename"]),
});
const Unavailable = z.strictObject({
  path: Path,
  reason: z.enum(["patch-too-large", "diff-budget", "diff-unavailable"]),
});
export const ReviewPlan = z.strictObject({
  revisions: Revisions,
  tier: Tier,
  lenses: z.array(Lens),
  patches: z.array(Patch),
  skipped: z.array(Skipped),
  unavailable: z.array(Unavailable),
  baseNotes: z.string(),
  limitations: z.array(z.string()),
});
export type ReviewPlan = z.infer<typeof ReviewPlan>;

export const PrepareResult = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), plan: ReviewPlan }),
  z.strictObject({ ok: z.literal(false), reason: z.string() }),
]);

export const ReadRequest = z.strictObject({
  side: Side,
  path: Path,
  line: Line,
});
export const ContextRequests = z.array(ReadRequest).max(6);
export const ReadInput = z.strictObject({
  repo: Repo,
  revisions: Revisions,
  requests: ContextRequests,
});
export const ReadResult = z.array(ReadRequest.extend({
  fromLine: Line.optional(),
  text: z.string().optional(),
  unavailable: z.literal(true).optional(),
}));

const Severity = z.enum(["P0", "P1", "P2", "P3"]);
const Anchor = z.strictObject({ path: Path, side: Side, line: Line });
export const Candidate = Anchor.extend({
  severity: Severity,
  evidenceLevel: z.number().int().min(1).max(3),
  introduced: z.enum(["this_mr", "pre_existing", "unknown"]),
  symbol: z.string().max(120),
  title: z.string().min(1).max(300),
  evidence: z.string().min(1).max(4000),
  suggestion: z.string().max(1500),
});
const HumanQuestion = z.strictObject({
  paths: z.array(Path).max(20),
  question: z.string().min(1).max(800),
});
export const LensAnswer = z.strictObject({
  reviewed: z.array(Path).max(100),
  findings: z.array(Candidate).max(40),
  questions: z.array(HumanQuestion).max(8),
  context: ContextRequests,
});
export const Verification = z.strictObject({
  id: z.string().min(1).max(90),
  status: z.enum(["confirmed", "rejected", "uncertain"]),
  severity: Severity,
  reason: z.string().min(1).max(800),
});
export const VerifierAnswer = z.strictObject({
  results: z.array(Verification).max(40),
  context: ContextRequests,
});
export const Finding = Candidate.extend({
  id: z.string(),
  lens: Lens,
  verification: Verification.omit({ id: true }).optional(),
});
export type Finding = z.infer<typeof Finding>;

export const CoverageGap = z.strictObject({
  stage: z.enum(["prepare", "review", "verify"]),
  reason: z.string().min(1),
  lens: Lens.optional(),
  paths: z.array(Path).optional(),
  findingIds: z.array(z.string()).optional(),
});
export type CoverageGap = z.infer<typeof CoverageGap>;

export const ReviewResult = z.strictObject({
  revisions: Revisions.nullable(),
  tier: Tier.nullable(),
  verdict: z.enum(["pass", "request_changes", "needs_human"]),
  exitCode: z.union([z.literal(0), z.literal(10), z.literal(11)]),
  findings: z.array(Finding),
  rejected: z.array(Finding),
  blocking: z.array(z.string()),
  questions: z.array(HumanQuestion.extend({ lens: Lens })),
  coverage: z.strictObject({
    complete: z.boolean(),
    lenses: z.array(z.strictObject({ lens: Lens, expected: z.number().int(), reviewed: z.array(Path) })),
    skipped: z.array(Skipped),
    gaps: z.array(CoverageGap),
  }),
  human: z.enum(["not_requested", "proceed", "request_changes", "defer", "unanswered"]),
  publication: z.literal("local_only"),
});
export type ReviewResult = z.infer<typeof ReviewResult>;
