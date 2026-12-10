import { z } from "zod";

import { Lens } from "./roles.ts";

const Repo = z.string().min(1).max(4096);
const Revision = z.string().min(1).max(256).regex(/^[^\u0000-\u0020\u007f]+$/u);
export const Commit = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const Path = z.string().min(1).max(4096);
const Line = z.number().int().min(1);
export const Tier = z.enum(["S", "M", "L", "XL"]);
const Side = z.enum(["base", "head"]);

export const ReviewSubject = z.strictObject({
  repo: Repo.describe("Local Git repository path"),
  base: Revision.describe("Target base branch or commit revision"),
  head: Revision.describe("Source head branch or commit revision"),
});

export const PrepareInput = ReviewSubject.extend({
  includePatches: z.boolean().optional().describe("Include unified diff patches and baseNotes"),
  path: Path.optional().describe("Read patch for one exact changed file path"),
  offsetBytes: z.number().int().nonnegative().optional().describe("UTF-8 byte offset when chunking one large patch"),
  maxBytes: z.number().int().min(1).max(65_536).optional().describe("Max response bytes per page (default 8192, max 65536)"),
  limit: z.number().int().min(1).max(100).optional().describe("Max file entries per page (default 10, max 100)"),
  cursor: z.string().min(1).max(2048).optional().describe("Pagination cursor from previous nextCursor"),
});
export type PrepareInput = z.input<typeof PrepareInput>;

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
  offsetBytes: z.number().int().nonnegative().optional(),
  nextOffsetBytes: z.number().int().nonnegative().optional(),
  truncated: z.literal(true).optional(),
});
export type Patch = z.infer<typeof Patch>;

export const PlanFileStatus = z.enum(["has-patch", "binary-or-excluded", "unavailable"]);
export const PlanFile = z.strictObject({
  path: Path,
  oldPath: Path.optional(),
  bytes: z.number().int().nonnegative(),
  status: PlanFileStatus,
});
export type PlanFile = z.infer<typeof PlanFile>;

export const PlanCounts = z.strictObject({
  total: z.number().int().nonnegative(),
  patches: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  unavailable: z.number().int().nonnegative(),
  diffBytes: z.number().int().nonnegative(),
});
export type PlanCounts = z.infer<typeof PlanCounts>;

const Skipped = z.strictObject({
  path: Path,
  reason: z.enum(["binary", "lockfile", "unchanged-rename"]),
});
const Unavailable = z.strictObject({
  path: Path,
  reason: z.enum(["patch-too-large", "diff-budget", "diff-unavailable"]),
});

/** Assembled complete review plan used internally by the workflow and review policy. */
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

/** Paginated response plan returned by `mcode-stack.review.prepare`. */
export const PreparePlan = z.strictObject({
  revisions: Revisions,
  tier: Tier,
  lenses: z.array(Lens),
  counts: PlanCounts,
  files: z.array(PlanFile),
  patches: z.array(Patch).optional(),
  skipped: z.array(Skipped).optional(),
  unavailable: z.array(Unavailable).optional(),
  baseNotes: z.string().optional(),
  baseNotesOffsetBytes: z.number().int().nonnegative().optional(),
  baseNotesNextOffsetBytes: z.number().int().nonnegative().optional(),
  baseNotesTruncated: z.literal(true).optional(),
  limitations: z.array(z.string()).optional(),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});
export type PreparePlan = z.infer<typeof PreparePlan>;

export const PrepareResult = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), plan: PreparePlan }),
  z.strictObject({ ok: z.literal(false), reason: z.string() }),
]);

export const ReadRequest = z.strictObject({
  side: Side,
  path: Path,
  line: Line,
});
export const ContextRequests = z.array(ReadRequest).max(6);
export const ReadInput = z.strictObject({
  repo: Repo.describe("Local Git repository path"),
  revisions: Revisions.describe("Pinned commits ({ base, mergeBase, head }) from review.prepare"),
  requests: ContextRequests.describe('Up to 6 blob locations ([{side:"base"|"head", path, line}])'),
  maxBytes: z.number().int().min(1).max(36_000).optional().describe("Max total source text bytes returned (default 4096, max 36000)"),
  cursor: z.string().min(1).max(2048).optional().describe("Continuation cursor for remaining requested window lines"),
});
export const ReadWindow = ReadRequest.extend({
  fromLine: Line.optional(),
  toLine: Line.optional(),
  text: z.string().optional(),
  truncated: z.literal(true).optional(),
  nextLine: Line.optional(),
  unavailable: z.literal(true).optional(),
});
export type ReadWindow = z.infer<typeof ReadWindow>;

export const ReadResult = z.strictObject({
  windows: z.array(ReadWindow),
  nextCursor: z.string().min(1).optional(),
  hasMore: z.literal(true).optional(),
});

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
