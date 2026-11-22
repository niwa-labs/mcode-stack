import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import type { z } from "zod";

import { Commit, type Patch, type PrepareResult, type ReadInput, type ReadResult, type ReviewPlan, type ReviewSubject } from "./contracts.ts";
import { planLenses } from "./review-policy.ts";

const exec = promisify(execFile);
const MAX_PATCH_BYTES = 64 * 1024;
const MAX_PLAN_BYTES = 1024 * 1024;
const MAX_PATHS = 1000;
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

export async function prepare(input: z.output<typeof ReviewSubject>): Promise<z.output<typeof PrepareResult>> {
  let repo: string;
  let revisions: ReviewPlan["revisions"];
  let changes: Change[];
  try {
    repo = await repoRoot(input.repo);
    const [base, head] = await Promise.all([revision(repo, input.base), revision(repo, input.head)]);
    const common = await git(repo, ["merge-base", "--all", base, head]);
    const mergeBase = Commit.parse(common.stdout.toString().trim());
    revisions = { base, mergeBase, head };
    const raw = await git(repo, ["diff", ...diffFlags, "--raw", "-z", mergeBase, head, "--"], 1024 * 1024);
    changes = parseChanges(raw.stdout).sort((left, right) => left.path < right.path ? -1 : Number(left.path > right.path));
  } catch {
    return { ok: false, reason: "Could not resolve the repository, both commits, and a unique merge base or read the Git inventory." };
  }
  if (changes.length > MAX_PATHS) {
    return { ok: false, reason: `The Git inventory has ${String(changes.length)} changed paths; the local review limit is ${String(MAX_PATHS)}.` };
  }

  const patches: Patch[] = [];
  const skipped: ReviewPlan["skipped"] = [];
  const unavailable: ReviewPlan["unavailable"] = [];
  let diffBytes = 0;
  let storedBytes = 0;
  const notes = await readNotes(repo, revisions.mergeBase);
  for (const { path, oldPath, metadata } of changes) {
    const [oldMode, newMode] = metadata.split(" ");
    if (metadata.endsWith(" R100") && oldMode?.slice(1) === newMode) {
      skipped.push({ path, reason: "unchanged-rename" });
      continue;
    }
    if (LOCKFILES.has(basename(path))) {
      skipped.push({ path, reason: "lockfile" });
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
      unavailable.push({ path, reason: boundedOut(error) ? "patch-too-large" : "diff-unavailable" });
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
      skipped.push({ path, reason: "binary" });
      continue;
    }
    if (text === "" || (text.match(/^diff --git /gm)?.length ?? 0) !== 1) {
      unavailable.push({ path, reason: "diff-unavailable" });
      continue;
    }
    // A local diff driver's xfuncname can change the optional hunk heading.
    const normalized = text.replace(/^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@).*$/gm, "$1");
    const bytes = Buffer.byteLength(normalized);
    diffBytes += bytes;
    if (storedBytes + bytes > MAX_PLAN_BYTES) {
      unavailable.push({ path, reason: "diff-budget" });
      continue;
    }
    storedBytes += bytes;
    patches.push({ path, ...(oldPath === undefined ? {} : { oldPath }), text: normalized, bytes });
  }
  return {
    ok: true,
    plan: {
      revisions, ...planLenses(patches.length + unavailable.length, diffBytes), patches, skipped, unavailable,
      baseNotes: notes.notes, limitations: notes.limitation === undefined ? [] : [notes.limitation],
    },
  };
}

/** Read a bounded window from the exact object, never from the working tree. */
export async function readContext(input: z.output<typeof ReadInput>): Promise<z.output<typeof ReadResult>> {
  const repo = await repoRoot(input.repo).catch(() => undefined);
  return await Promise.all(input.requests.map(async (request) => {
    if (repo !== undefined) {
      try {
        const commit = request.side === "base" ? input.revisions.mergeBase : input.revisions.head;
        const { stdout } = await git(repo, ["cat-file", "blob", commit + ":" + request.path], 128 * 1024);
        const lines = stdout.toString().split("\n");
        if (!stdout.includes(0) && request.line <= lines.length) {
          const fromLine = Math.max(1, request.line - 12);
          const text = lines.slice(fromLine - 1, request.line + 12).join("\n");
          if (Buffer.byteLength(text) <= 6000) return { ...request, fromLine, text };
        }
      } catch {
        // A missing or oversized Git blob is an explicit context gap.
      }
    }
    return { ...request, unavailable: true as const };
  }));
}
