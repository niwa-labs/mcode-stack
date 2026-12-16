import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

import {
  ValidationError,
  decodeCursor,
  encodeCursor,
  hashCursorFilter,
  packPageWithinBytes,
  sliceFieldUtf8,
} from "@niwa-labs/niwa/core";

import {
  Commit,
  type Patch,
  type PlanCounts,
  type PlanFile,
  type PrepareInput,
  type PreparePlan,
  type PrepareResult,
  type ReadInput,
  type ReadResult,
  type ReadWindow,
  type ReviewPlan,
} from "./contracts.ts";
import { planLenses } from "./review-policy.ts";

const exec = promisify(execFile);
const MAX_PATCH_BYTES = 64 * 1024;
const MAX_PLAN_BYTES = 1024 * 1024;
const MAX_PATHS = 1000;
const DEFAULT_PREPARE_LIMIT = 10;
const DEFAULT_PREPARE_MAX_BYTES = 8 * 1024;
const DEFAULT_CONTEXT_MAX_BYTES = 4 * 1024;
const MAX_WINDOW_BYTES = 6000;
const POLICY_VERSION = 1;
const MAX_CACHE_ENTRIES = 32;
const CURSOR_HEADROOM_BYTES = 280;

const LOCKFILES = new Set(["bun.lock", "bun.lockb", "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "go.sum", "Cargo.lock", "poetry.lock", "uv.lock"]);

const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none", "--submodule=short", "--diff-algorithm=myers", "-O/dev/null", "-M", "-l1000"];
const env = {
  PATH: process.env.PATH,
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_TERMINAL_PROMPT: "0",
};

const git = (repo: string, args: string[], maxBuffer = MAX_PATCH_BYTES) => exec("git", [
  "-C", repo, "--no-pager", "--no-replace-objects", "--literal-pathspecs",
  "-c", "core.fsmonitor=false", "-c", "core.quotePath=true", "-c", "diff.suppressBlankEmpty=false", ...args,
], { env, encoding: "buffer", maxBuffer, timeout: 15_000 });

async function repoRoot(repo: string): Promise<string> {
  if (!isAbsolute(repo) || resolve(repo) !== repo || await realpath(repo) !== repo) {
    throw new Error("Use the repository's absolute, canonical checkout path.");
  }
  const { stdout } = await git(repo, ["rev-parse", "--show-toplevel"]);
  if (stdout.toString().replace(/\r?\n$/, "") !== repo) {
    throw new Error("Use the root of a local Git checkout.");
  }
  return repo;
}

async function revision(repo: string, ref: string): Promise<string> {
  const { stdout } = await git(repo, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"]);
  return Commit.parse(stdout.toString().trim());
}

interface Change {
  path: string;
  oldPath?: string;
  metadata: string;
}

/** Raw NUL-separated Git status preserves filenames, including tabs and newlines. */
function parseChanges(raw: Buffer): Change[] {
  const parts = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw).split("\0");
  const changes: Change[] = [];
  for (let index = 0; index < parts.length - 1;) {
    const metadata = parts[index++];
    const first = parts[index++];
    if (!metadata?.startsWith(":") || !first) throw new Error("Invalid Git raw diff.");
    if (/ [RC]\d+$/.test(metadata)) {
      const path = parts[index++];
      if (!path) throw new Error("Git omitted a rename destination.");
      changes.push({ metadata, path, oldPath: first });
    } else {
      changes.push({ metadata, path: first });
    }
  }
  return changes;
}

const boundedOut = (error: unknown) =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

async function readNotes(repo: string, mergeBase: string): Promise<{ notes: string; limitation?: string }> {
  const name = ".mcode-review.md";
  try {
    const { stdout } = await git(repo, ["ls-tree", "--name-only", mergeBase, "--", name]);
    if (stdout.length === 0) return { notes: "" };
    const note = await git(repo, ["cat-file", "blob", mergeBase + ":" + name], 16 * 1024);
    return { notes: note.stdout.toString() };
  } catch {
    return { notes: "", limitation: "Merge-base review notes were unreadable or larger than 16 KiB." };
  }
}

interface FullPreparedPlan {
  readonly revisions: ReviewPlan["revisions"];
  readonly tier: ReviewPlan["tier"];
  readonly lenses: ReviewPlan["lenses"];
  readonly counts: PlanCounts;
  readonly files: readonly PlanFile[];
  readonly patchByPath: ReadonlyMap<string, Patch>;
  readonly skippedByPath: ReadonlyMap<string, ReviewPlan["skipped"][number]>;
  readonly unavailableByPath: ReadonlyMap<string, ReviewPlan["unavailable"][number]>;
  readonly baseNotes: string;
  readonly limitations: readonly string[];
}

const planCache = new Map<string, FullPreparedPlan>();

function cacheGet(key: string): FullPreparedPlan | undefined {
  const hit = planCache.get(key);
  if (hit === undefined) return undefined;
  planCache.delete(key);
  planCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, value: FullPreparedPlan): void {
  if (planCache.has(key)) planCache.delete(key);
  planCache.set(key, value);
  if (planCache.size > MAX_CACHE_ENTRIES) {
    const oldest = planCache.keys().next().value;
    if (oldest !== undefined) planCache.delete(oldest);
  }
}

async function computeFullPlan(
  repo: string,
  revisions: ReviewPlan["revisions"],
): Promise<{ ok: true; full: FullPreparedPlan } | { ok: false; reason: string }> {
  const cacheKey = JSON.stringify([repo, revisions.base, revisions.mergeBase, revisions.head, POLICY_VERSION]);
  const cached = cacheGet(cacheKey);
  if (cached !== undefined) return { ok: true, full: cached };

  let changes: Change[];
  try {
    const raw = await git(repo, ["diff", ...diffFlags, "--raw", "-z", revisions.mergeBase, revisions.head, "--"], 1024 * 1024);
    changes = parseChanges(raw.stdout).sort((left, right) => left.path < right.path ? -1 : Number(left.path > right.path));
  } catch {
    return { ok: false, reason: "Could not resolve the repository, both commits, and a unique merge base or read the Git inventory." };
  }
  if (changes.length > MAX_PATHS) {
    return { ok: false, reason: `The Git inventory has ${String(changes.length)} changed paths; the local review limit is ${String(MAX_PATHS)}.` };
  }

  const files: PlanFile[] = [];
  const patchByPath = new Map<string, Patch>();
  const skippedByPath = new Map<string, ReviewPlan["skipped"][number]>();
  const unavailableByPath = new Map<string, ReviewPlan["unavailable"][number]>();
  let diffBytes = 0;
  let storedBytes = 0;
  const notes = await readNotes(repo, revisions.mergeBase);

  for (const { path, oldPath, metadata } of changes) {
    const [oldMode, newMode] = metadata.split(" ");
    if (metadata.endsWith(" R100") && oldMode?.slice(1) === newMode) {
      skippedByPath.set(path, { path, reason: "unchanged-rename" });
      files.push({ path, ...(oldPath === undefined ? {} : { oldPath }), bytes: 0, status: "binary-or-excluded" });
      continue;
    }
    if (LOCKFILES.has(basename(path))) {
      skippedByPath.set(path, { path, reason: "lockfile" });
      files.push({ path, ...(oldPath === undefined ? {} : { oldPath }), bytes: 0, status: "binary-or-excluded" });
      continue;
    }
    let patch: Buffer;
    try {
      const result = await git(repo, [
        "diff", ...diffFlags, "--patch", "--text", "--unified=6", "--inter-hunk-context=0", "--no-indent-heuristic", "--full-index",
        "--output-indicator-new=+", "--output-indicator-old=-", "--output-indicator-context= ",
        "--src-prefix=a/", "--dst-prefix=b/", revisions.mergeBase, revisions.head, "--", ...(oldPath ? [oldPath, path] : [path]),
      ], MAX_PATCH_BYTES);
      patch = result.stdout;
    } catch (error) {
      unavailableByPath.set(path, { path, reason: boundedOut(error) ? "patch-too-large" : "diff-unavailable" });
      files.push({ path, ...(oldPath === undefined ? {} : { oldPath }), bytes: 0, status: "unavailable" });
      if (boundedOut(error)) diffBytes = Math.max(diffBytes, 1024 * 1024 + 1);
      continue;
    }
    // Force Git to render text so working-tree or local info/attributes cannot hide a patch.
    // Classify binary from patch bytes rather than the checkout's diff driver.
    let text: string;
    try {
      if (patch.includes(0)) throw new Error("NUL in patch");
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(patch);
    } catch {
      skippedByPath.set(path, { path, reason: "binary" });
      files.push({ path, ...(oldPath === undefined ? {} : { oldPath }), bytes: 0, status: "binary-or-excluded" });
      continue;
    }
    if (text === "" || (text.match(/^diff --git /gm)?.length ?? 0) !== 1) {
      unavailableByPath.set(path, { path, reason: "diff-unavailable" });
      files.push({ path, ...(oldPath === undefined ? {} : { oldPath }), bytes: 0, status: "unavailable" });
      continue;
    }
    // A local diff driver's xfuncname can change the optional hunk heading.
    const normalized = text.replace(/^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@).*$/gm, "$1");
    const bytes = Buffer.byteLength(normalized);
    diffBytes += bytes;
    if (storedBytes + bytes > MAX_PLAN_BYTES) {
      unavailableByPath.set(path, { path, reason: "diff-budget" });
      files.push({ path, ...(oldPath === undefined ? {} : { oldPath }), bytes: 0, status: "unavailable" });
      continue;
    }
    storedBytes += bytes;
    const entry: Patch = { path, ...(oldPath === undefined ? {} : { oldPath }), text: normalized, bytes };
    patchByPath.set(path, entry);
    files.push({ path, ...(oldPath === undefined ? {} : { oldPath }), bytes, status: "has-patch" });
  }

  const { tier, lenses } = planLenses(patchByPath.size + unavailableByPath.size, diffBytes);
  const full: FullPreparedPlan = {
    revisions,
    tier,
    lenses,
    counts: {
      total: files.length,
      patches: patchByPath.size,
      skipped: skippedByPath.size,
      unavailable: unavailableByPath.size,
      diffBytes,
    },
    files,
    patchByPath,
    skippedByPath,
    unavailableByPath,
    baseNotes: notes.notes,
    limitations: notes.limitation === undefined ? [] : [notes.limitation],
  };
  cacheSet(cacheKey, full);
  return { ok: true, full };
}

const ExploratoryCursorKey = z.strictObject({
  index: z.number().int().nonnegative(),
});

const PatchesCursorKey = z.strictObject({
  index: z.number().int().nonnegative(),
  patchOffset: z.number().int().nonnegative().optional(),
  notesOffset: z.number().int().nonnegative().optional(),
});

const ContextCursorKey = z.strictObject({
  index: z.number().int().nonnegative(),
  lineOffset: z.number().int().nonnegative(),
});

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function buildPlanEnvelope(
  full: FullPreparedPlan,
  parts: {
    files: readonly PlanFile[];
    patches?: readonly Patch[];
    baseNotes?: string;
    baseNotesOffsetBytes?: number;
    baseNotesNextOffsetBytes?: number;
    baseNotesTruncated?: true;
    nextCursor?: string;
  },
): { ok: true; plan: PreparePlan } {
  const skipped: ReviewPlan["skipped"] = [];
  const unavailable: ReviewPlan["unavailable"] = [];
  for (const file of parts.files) {
    const s = full.skippedByPath.get(file.path);
    if (s !== undefined) skipped.push(s);
    const u = full.unavailableByPath.get(file.path);
    if (u !== undefined) unavailable.push(u);
  }
  const plan: PreparePlan = {
    revisions: full.revisions,
    tier: full.tier,
    lenses: [...full.lenses],
    counts: full.counts,
    files: [...parts.files],
    ...(parts.patches !== undefined ? { patches: [...parts.patches] } : {}),
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(unavailable.length > 0 ? { unavailable } : {}),
    ...(parts.baseNotes !== undefined ? { baseNotes: parts.baseNotes } : {}),
    ...(parts.baseNotesOffsetBytes !== undefined ? { baseNotesOffsetBytes: parts.baseNotesOffsetBytes } : {}),
    ...(parts.baseNotesNextOffsetBytes !== undefined ? { baseNotesNextOffsetBytes: parts.baseNotesNextOffsetBytes } : {}),
    ...(parts.baseNotesTruncated !== undefined ? { baseNotesTruncated: parts.baseNotesTruncated } : {}),
    ...(full.limitations.length > 0 ? { limitations: [...full.limitations] } : {}),
    ...(parts.nextCursor !== undefined ? { nextCursor: parts.nextCursor, hasMore: true as const } : {}),
  };
  return { ok: true, plan };
}

export async function prepare(input: z.output<typeof PrepareInput>): Promise<z.output<typeof PrepareResult>> {
  if (input.offsetBytes !== undefined && input.path === undefined) {
    throw new ValidationError("offsetBytes requires path");
  }
  if (input.path !== undefined && input.cursor !== undefined) {
    throw new ValidationError("path and cursor cannot be combined");
  }

  let repo: string;
  let revisions: ReviewPlan["revisions"];
  try {
    repo = await repoRoot(input.repo);
    const [base, head] = await Promise.all([revision(repo, input.base), revision(repo, input.head)]);
    const common = await git(repo, ["merge-base", "--all", base, head]);
    const mergeBase = Commit.parse(common.stdout.toString().trim());
    revisions = { base, mergeBase, head };
  } catch {
    return { ok: false, reason: "Could not resolve the repository, both commits, and a unique merge base or read the Git inventory." };
  }

  const computed = await computeFullPlan(repo, revisions);
  if (!computed.ok) return computed;
  const full = computed.full;
  const limit = input.limit ?? DEFAULT_PREPARE_LIMIT;
  const maxBytes = input.maxBytes ?? DEFAULT_PREPARE_MAX_BYTES;
  const snapshot = `${revisions.mergeBase}:${revisions.head}`;

  // Exact single-path read (supports chunked reading via offsetBytes/maxBytes without changing status).
  if (input.path !== undefined) {
    const file = full.files.find((one) => one.path === input.path);
    if (file === undefined) {
      return { ok: false, reason: `Path "${input.path}" is not in the prepared diff.` };
    }
    if (file.status !== "has-patch") {
      if (input.offsetBytes !== undefined) {
        throw new ValidationError(`offsetBytes is not valid for "${input.path}" because it has status "${file.status}"`);
      }
      return buildPlanEnvelope(full, { files: [file] });
    }
    const patch = full.patchByPath.get(file.path)!;
    if (input.offsetBytes === undefined) {
      const whole = buildPlanEnvelope(full, { files: [file], patches: [patch] });
      if (utf8Bytes(whole) <= maxBytes) return whole;
    }
    const overhead = utf8Bytes(buildPlanEnvelope(full, {
      files: [file],
      patches: [{ path: patch.path, ...(patch.oldPath === undefined ? {} : { oldPath: patch.oldPath }), text: "", bytes: patch.bytes, offsetBytes: 0, nextOffsetBytes: patch.bytes, truncated: true }],
    }));
    const chunk = sliceFieldUtf8({
      field: "patch",
      content: patch.text,
      offsetBytes: input.offsetBytes ?? 0,
      maxBytes,
      envelopeOverheadBytes: overhead,
    });
    const sliced: Patch = {
      path: patch.path,
      ...(patch.oldPath === undefined ? {} : { oldPath: patch.oldPath }),
      text: chunk.text,
      bytes: patch.bytes,
      offsetBytes: chunk.offsetBytes,
      ...(chunk.nextOffsetBytes === undefined ? {} : { nextOffsetBytes: chunk.nextOffsetBytes, truncated: true as const }),
    };
    return buildPlanEnvelope(full, { files: [file], patches: [sliced] });
  }

  const includePatches = input.includePatches === true;
  const filterHash = hashCursorFilter({
    repo,
    base: revisions.base,
    mergeBase: revisions.mergeBase,
    head: revisions.head,
    includePatches,
  });

  // Exploratory listing mode (default: omits patch text and baseNotes).
  if (!includePatches) {
    let startIndex = 0;
    if (input.cursor !== undefined) {
      const decoded = decodeCursor(input.cursor, {
        action: "mcode-stack.review.prepare",
        filterHash,
        keySchema: ExploratoryCursorKey,
      });
      if (decoded.snapshot !== snapshot || decoded.key.index > full.files.length) {
        throw new ValidationError('the cursor is not valid for "mcode-stack.review.prepare": pass nextCursor from the previous page with the same filters');
      }
      startIndex = decoded.key.index;
    }
    const window = full.files.slice(startIndex, startIndex + limit);
    const hasMoreAfterWindow = startIndex + window.length < full.files.length;
    const placeholderCursor = "c".repeat(CURSOR_HEADROOM_BYTES);
    const packed = packPageWithinBytes(
      window,
      maxBytes,
      (items, hasMore) => buildPlanEnvelope(full, { files: items, ...(hasMore ? { nextCursor: placeholderCursor } : {}) }),
      hasMoreAfterWindow,
    );
    const nextIndex = startIndex + packed.items.length;
    const hasMore = nextIndex < full.files.length;
    const nextCursor = hasMore
      ? encodeCursor({ a: "mcode-stack.review.prepare", f: filterHash, s: snapshot, k: { index: nextIndex } })
      : undefined;
    return buildPlanEnvelope(full, { files: packed.items, ...(nextCursor === undefined ? {} : { nextCursor }) });
  }

  // Patch-streaming mode (`includePatches: true`): delivers baseNotes + files + patches within maxBytes.
  let startIndex = 0;
  let patchOffset: number | undefined;
  let notesOffset: number | undefined;
  if (input.cursor !== undefined) {
    const decoded = decodeCursor(input.cursor, {
      action: "mcode-stack.review.prepare",
      filterHash,
      keySchema: PatchesCursorKey,
    });
    if (decoded.snapshot !== snapshot || decoded.key.index > full.files.length) {
      throw new ValidationError('the cursor is not valid for "mcode-stack.review.prepare": pass nextCursor from the previous page with the same filters');
    }
    startIndex = decoded.key.index;
    patchOffset = decoded.key.patchOffset;
    notesOffset = decoded.key.notesOffset;
  }

  let baseNotes: string | undefined;
  let baseNotesOffsetBytes: number | undefined;
  let baseNotesNextOffsetBytes: number | undefined;
  let baseNotesTruncated: true | undefined;

  const needNotes = (input.cursor === undefined && full.baseNotes !== "") || notesOffset !== undefined;
  if (needNotes) {
    const startNoteOffset = notesOffset ?? 0;
    const wholeNotesCandidate = buildPlanEnvelope(full, {
      files: [],
      patches: [],
      baseNotes: startNoteOffset === 0 ? full.baseNotes : undefined,
      ...(full.files.length > 0 ? { nextCursor: "c".repeat(CURSOR_HEADROOM_BYTES) } : {}),
    });
    if (startNoteOffset === 0 && utf8Bytes(wholeNotesCandidate) <= maxBytes) {
      baseNotes = full.baseNotes;
    } else {
      const overhead = utf8Bytes(buildPlanEnvelope(full, {
        files: [],
        patches: [],
        baseNotes: "",
        baseNotesOffsetBytes: startNoteOffset,
        baseNotesNextOffsetBytes: Buffer.byteLength(full.baseNotes, "utf8"),
        baseNotesTruncated: true,
        nextCursor: "c".repeat(CURSOR_HEADROOM_BYTES),
      }));
      const chunk = sliceFieldUtf8({
        field: "baseNotes",
        content: full.baseNotes,
        offsetBytes: startNoteOffset,
        maxBytes,
        envelopeOverheadBytes: overhead,
      });
      baseNotes = chunk.text;
      if (chunk.offsetBytes > 0 || chunk.nextOffsetBytes !== undefined) {
        baseNotesOffsetBytes = chunk.offsetBytes;
      }
      if (chunk.nextOffsetBytes !== undefined) {
        baseNotesNextOffsetBytes = chunk.nextOffsetBytes;
        baseNotesTruncated = true;
        const nextCursor = encodeCursor({
          a: "mcode-stack.review.prepare",
          f: filterHash,
          s: snapshot,
          k: { index: 0, notesOffset: chunk.nextOffsetBytes },
        });
        return buildPlanEnvelope(full, {
          files: [],
          patches: [],
          baseNotes,
          baseNotesOffsetBytes,
          baseNotesNextOffsetBytes,
          baseNotesTruncated,
          nextCursor,
        });
      }
    }
  }

  const pageFiles: PlanFile[] = [];
  const pagePatches: Patch[] = [];
  let nextKey: z.output<typeof PatchesCursorKey> | undefined;
  const placeholderCursor = "c".repeat(CURSOR_HEADROOM_BYTES);

  const measure = (files: readonly PlanFile[], patches: readonly Patch[], hasMore: boolean) =>
    utf8Bytes(buildPlanEnvelope(full, {
      files,
      patches,
      ...(baseNotes !== undefined ? { baseNotes } : {}),
      ...(baseNotesOffsetBytes !== undefined ? { baseNotesOffsetBytes } : {}),
      ...(hasMore ? { nextCursor: placeholderCursor } : {}),
    }));

  for (let i = startIndex; i < full.files.length; i += 1) {
    if (pageFiles.length >= limit) {
      nextKey = { index: i };
      break;
    }
    const file = full.files[i]!;
    const moreAfterThis = i + 1 < full.files.length;

    if (file.status !== "has-patch") {
      const candidateFiles = [...pageFiles, file];
      if ((pageFiles.length > 0 || baseNotes !== undefined) && measure(candidateFiles, pagePatches, moreAfterThis) > maxBytes) {
        nextKey = { index: i };
        break;
      }
      pageFiles.push(file);
      continue;
    }

    const patch = full.patchByPath.get(file.path)!;
    const currentOffset = i === startIndex ? patchOffset : undefined;

    if (currentOffset === undefined) {
      const candidateFiles = [...pageFiles, file];
      const candidatePatches = [...pagePatches, patch];
      if (measure(candidateFiles, candidatePatches, moreAfterThis) <= maxBytes) {
        pageFiles.push(file);
        pagePatches.push(patch);
        continue;
      }
      if (pageFiles.length > 0 || baseNotes !== undefined) {
        // Leave this file for the next page so it gets a full maxBytes budget before chunking.
        nextKey = { index: i };
        break;
      }
    }

    // Slice this single allowed patch on UTF-8 boundaries while keeping its status as "has-patch".
    const overhead = utf8Bytes(buildPlanEnvelope(full, {
      files: [...pageFiles, file],
      patches: [
        ...pagePatches,
        {
          path: patch.path,
          ...(patch.oldPath === undefined ? {} : { oldPath: patch.oldPath }),
          text: "",
          bytes: patch.bytes,
          offsetBytes: currentOffset ?? 0,
          nextOffsetBytes: patch.bytes,
          truncated: true,
        },
      ],
      ...(baseNotes !== undefined ? { baseNotes } : {}),
      ...(baseNotesOffsetBytes !== undefined ? { baseNotesOffsetBytes } : {}),
      nextCursor: placeholderCursor,
    }));
    const chunk = sliceFieldUtf8({
      field: "patch",
      content: patch.text,
      offsetBytes: currentOffset ?? 0,
      maxBytes,
      envelopeOverheadBytes: overhead,
    });
    const sliced: Patch = {
      path: patch.path,
      ...(patch.oldPath === undefined ? {} : { oldPath: patch.oldPath }),
      text: chunk.text,
      bytes: patch.bytes,
      offsetBytes: chunk.offsetBytes,
      ...(chunk.nextOffsetBytes === undefined ? {} : { nextOffsetBytes: chunk.nextOffsetBytes, truncated: true as const }),
    };
    pageFiles.push(file);
    pagePatches.push(sliced);
    if (chunk.nextOffsetBytes !== undefined) {
      nextKey = { index: i, patchOffset: chunk.nextOffsetBytes };
      break;
    }
  }

  const nextCursor = nextKey === undefined
    ? undefined
    : encodeCursor({ a: "mcode-stack.review.prepare", f: filterHash, s: snapshot, k: nextKey });

  return buildPlanEnvelope(full, {
    files: pageFiles,
    patches: pagePatches,
    ...(baseNotes !== undefined ? { baseNotes } : {}),
    ...(baseNotesOffsetBytes !== undefined ? { baseNotesOffsetBytes } : {}),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
}

/** Read bounded source windows from the exact Git blob objects, never from the working tree. */
export async function readContext(input: z.output<typeof ReadInput>): Promise<z.output<typeof ReadResult>> {
  const maxBytes = input.maxBytes ?? DEFAULT_CONTEXT_MAX_BYTES;
  const snapshot = `${input.revisions.mergeBase}:${input.revisions.head}`;
  const filterHash = hashCursorFilter({
    repo: input.repo,
    revisions: input.revisions,
    requests: input.requests,
  });

  let startIndex = 0;
  let startLineOffset = 0;
  if (input.cursor !== undefined) {
    const decoded = decodeCursor(input.cursor, {
      action: "mcode-stack.review.context",
      filterHash,
      keySchema: ContextCursorKey,
    });
    if (decoded.snapshot !== snapshot || decoded.key.index > input.requests.length) {
      throw new ValidationError('the cursor is not valid for "mcode-stack.review.context": pass nextCursor from the previous page with the same filters');
    }
    startIndex = decoded.key.index;
    startLineOffset = decoded.key.lineOffset;
  }

  const repo = await repoRoot(input.repo).catch(() => undefined);
  const windows: ReadWindow[] = [];
  let usedBytes = 0;
  let nextKey: z.output<typeof ContextCursorKey> | undefined;

  for (let i = startIndex; i < input.requests.length; i += 1) {
    const request = input.requests[i]!;
    let fullFromLine: number | undefined;
    let windowLines: string[] | undefined;

    if (repo !== undefined) {
      try {
        const commit = request.side === "base" ? input.revisions.mergeBase : input.revisions.head;
        const { stdout } = await git(repo, ["cat-file", "blob", commit + ":" + request.path], 128 * 1024);
        const lines = stdout.toString().split("\n");
        if (!stdout.includes(0) && request.line <= lines.length) {
          const from = Math.max(1, request.line - 12);
          const slice = lines.slice(from - 1, request.line + 12);
          if (Buffer.byteLength(slice.join("\n"), "utf8") <= MAX_WINDOW_BYTES) {
            fullFromLine = from;
            windowLines = slice;
          }
        }
      } catch {
        // A missing or oversized Git blob is an explicit context gap.
      }
    }

    if (fullFromLine === undefined || windowLines === undefined) {
      windows.push({ ...request, unavailable: true as const });
      continue;
    }

    const lineStart = i === startIndex ? startLineOffset : 0;
    if (lineStart >= windowLines.length) continue;

    const taken: string[] = [];
    let chunkBytes = 0;
    for (let k = lineStart; k < windowLines.length; k += 1) {
      const lineText = windowLines[k]!;
      const added = Buffer.byteLength(lineText, "utf8") + (taken.length > 0 ? 1 : 0);
      if (taken.length === 0) {
        if (usedBytes + added > maxBytes && windows.length > 0) {
          nextKey = { index: i, lineOffset: lineStart };
          break;
        }
        taken.push(lineText);
        chunkBytes = added;
      } else if (usedBytes + chunkBytes + added <= maxBytes) {
        taken.push(lineText);
        chunkBytes += added;
      } else {
        break;
      }
    }

    if (nextKey !== undefined) break;

    const fromLine = fullFromLine + lineStart;
    const toLine = fromLine + taken.length - 1;
    const text = taken.join("\n");
    usedBytes += chunkBytes;

    if (lineStart + taken.length < windowLines.length) {
      windows.push({
        ...request,
        fromLine,
        toLine,
        text,
        truncated: true as const,
        nextLine: toLine + 1,
      });
      nextKey = { index: i, lineOffset: lineStart + taken.length };
      break;
    }

    windows.push({ ...request, fromLine, toLine, text });
    if (usedBytes >= maxBytes && i + 1 < input.requests.length) {
      nextKey = { index: i + 1, lineOffset: 0 };
      break;
    }
  }

  const nextCursor = nextKey === undefined
    ? undefined
    : encodeCursor({ a: "mcode-stack.review.context", f: filterHash, s: snapshot, k: nextKey });

  return {
    windows,
    ...(nextCursor === undefined ? {} : { nextCursor, hasMore: true as const }),
  };
}
