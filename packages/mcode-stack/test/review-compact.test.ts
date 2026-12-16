import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ValidationError } from "@niwa-labs/niwa/core";

import { mcodeStack } from "../src/index.ts";
import { PrepareInput, PrepareResult, ReadInput, ReadResult } from "../src/contracts.ts";
import { prepare, readContext } from "../src/review-git.ts";

const git = (repo: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=Niwa Test", "-c", "user.email=test@niwa.invalid", ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

function commit(repo: string, message: string): string {
  git(repo, "add", "--all");
  git(repo, "commit", "-qm", message);
  return git(repo, "rev-parse", "HEAD");
}

function makeRepo(): { root: string; repo: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mcode-compact-")));
  const repo = root;
  git(repo, "init", "-qb", "main");
  writeFileSync(join(repo, ".mcode-review.md"), "NOTE_LINE\n".repeat(400)); // ~4 KiB
  writeFileSync(join(repo, "keep.txt"), "seed\n");
  commit(repo, "seed");
  git(repo, "checkout", "-qb", "topic");
  // 14 normal text files (triggers default limit 10 pagination)
  for (let i = 1; i <= 14; i += 1) {
    const name = `f-${String(i).padStart(2, "0")}.ts`;
    writeFileSync(join(repo, name), `export const v${String(i)} = "${"тест-".repeat(60)}";\n`);
  }
  // 1 large allowed patch (~18 KiB, under 64 KiB cap, > default 8 KiB maxBytes)
  const bigLines = Array.from({ length: 180 }, (_, idx) => `export const line_${String(idx + 1)} = "${"αβγδ-".repeat(12)}";`);
  writeFileSync(join(repo, "large.ts"), `${bigLines.join("\n")}\n`);
  // 1 lockfile (skipped -> binary-or-excluded)
  writeFileSync(join(repo, "bun.lock"), "{}\n");
  // 1 binary file (skipped -> binary-or-excluded)
  writeFileSync(join(repo, "icon.bin"), Buffer.from([0, 1, 2, 3, 255]));
  commit(repo, "topic changes");
  // Dirty working tree to prove review.context never reads working tree
  writeFileSync(join(repo, "large.ts"), "WORKTREE_MUST_NEVER_BE_READ\n");
  return { root, repo, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("mcode-stack compact actions", () => {
  test("plugin declares concise summary", () => {
    const p = mcodeStack({
      roles: {
        reviewer: { harness: "rev" },
        verifier: { harness: "ver" },
      },
    });
    expect(p.summary).toBe("Local Git PR review patches and context");
  });

  test("review.prepare defaults to exploratory file list (limit 10, no patch text) and paginates losslessly", async () => {
    const { repo, cleanup } = makeRepo();
    try {
      const first = PrepareResult.parse(await prepare(PrepareInput.parse({ repo, base: "main", head: "topic" })));
      expect(first.ok).toBe(true);
      if (!first.ok) throw new Error("expected ok");

      expect(first.plan.counts.total).toBe(17);
      expect(first.plan.counts.patches).toBe(15);
      expect(first.plan.counts.skipped).toBe(2);
      expect(first.plan.counts.unavailable).toBe(0);
      expect(first.plan.files).toHaveLength(10);
      expect(first.plan.patches).toBeUndefined();
      expect(first.plan.baseNotes).toBeUndefined();
      expect(first.plan.hasMore).toBe(true);
      expect(first.plan.nextCursor).toBeDefined();

      const allFiles = [...first.plan.files];
      let cursor = first.plan.nextCursor;
      while (cursor !== undefined) {
        const next = PrepareResult.parse(await prepare(PrepareInput.parse({ repo, base: "main", head: "topic", cursor })));
        expect(next.ok).toBe(true);
        if (!next.ok) throw new Error("expected ok");
        allFiles.push(...next.plan.files);
        cursor = next.plan.nextCursor;
      }

      expect(allFiles).toHaveLength(17);
      expect(allFiles.find((f) => f.path === "bun.lock")?.status).toBe("binary-or-excluded");
      expect(allFiles.find((f) => f.path === "icon.bin")?.status).toBe("binary-or-excluded");
      expect(allFiles.find((f) => f.path === "large.ts")?.status).toBe("has-patch");

      // Tampered or mismatched cursor fails validation
      await expect(prepare(PrepareInput.parse({ repo, base: "main", head: "topic", cursor: "bad-cursor" }))).rejects.toBeInstanceOf(ValidationError);
      await expect(
        prepare(PrepareInput.parse({ repo, base: "main", head: "topic", includePatches: true, cursor: first.plan.nextCursor })),
      ).rejects.toBeInstanceOf(ValidationError);
    } finally {
      cleanup();
    }
  });

  test("review.prepare streams patches and chunks large allowed patches without misclassifying as unavailable", async () => {
    const { repo, cleanup } = makeRepo();
    try {
      const assembledPatches = new Map<string, { bytes: number; text: string; truncated: boolean }>();
      let assembledNotes = "";
      let cursor: string | undefined;
      let pages = 0;

      while (true) {
        pages += 1;
        const res = PrepareResult.parse(await prepare(PrepareInput.parse({
          repo,
          base: "main",
          head: "topic",
          includePatches: true,
          maxBytes: 8192,
          ...(cursor === undefined ? {} : { cursor }),
        })));
        expect(res.ok).toBe(true);
        if (!res.ok) throw new Error("expected ok");
        expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThanOrEqual(8192);
        expect(res.plan.unavailable).toBeUndefined();
        if (res.plan.baseNotes !== undefined) assembledNotes += res.plan.baseNotes;
        for (const p of res.plan.patches ?? []) {
          const prev = assembledPatches.get(p.path);
          if (prev === undefined) {
            assembledPatches.set(p.path, { bytes: p.bytes, text: p.text, truncated: p.truncated === true });
          } else {
            prev.text += p.text;
            prev.truncated = p.truncated === true;
          }
        }
        cursor = res.plan.nextCursor;
        if (cursor === undefined) break;
      }

      expect(pages).toBeGreaterThan(2);
      expect(assembledNotes).toBe("NOTE_LINE\n".repeat(400));
      expect(assembledPatches.size).toBe(15);
      for (const [, entry] of assembledPatches) {
        expect(entry.truncated).toBe(false);
        expect(Buffer.byteLength(entry.text, "utf8")).toBe(entry.bytes);
      }

      // Single-path UTF-8 chunking via path + offsetBytes matches full reassembled large.ts patch
      const fullLarge = assembledPatches.get("large.ts")!.text;
      let offsetBytes: number | undefined;
      let directLarge = "";
      let chunks = 0;
      while (true) {
        chunks += 1;
        const res = PrepareResult.parse(await prepare(PrepareInput.parse({
          repo,
          base: "main",
          head: "topic",
          path: "large.ts",
          maxBytes: 4096,
          ...(offsetBytes === undefined ? {} : { offsetBytes }),
        })));
        expect(res.ok).toBe(true);
        if (!res.ok) throw new Error("expected ok");
        expect(Buffer.byteLength(JSON.stringify(res), "utf8")).toBeLessThanOrEqual(4096);
        const patch = res.plan.patches?.[0];
        expect(patch).toBeDefined();
        directLarge += patch!.text;
        offsetBytes = patch!.nextOffsetBytes;
        if (offsetBytes === undefined) break;
      }
      expect(chunks).toBeGreaterThan(2);
      expect(directLarge).toBe(fullLarge);
    } finally {
      cleanup();
    }
  });

  test("review.context bounds default 4 KiB total and pages cleanly without reading working tree", async () => {
    const { repo, cleanup } = makeRepo();
    try {
      const prepared = PrepareResult.parse(await prepare(PrepareInput.parse({ repo, base: "main", head: "topic" })));
      if (!prepared.ok) throw new Error("expected ok");
      const revisions = prepared.plan.revisions;
      const requests = [
        { side: "head" as const, path: "large.ts", line: 20 },
        { side: "head" as const, path: "large.ts", line: 70 },
        { side: "head" as const, path: "large.ts", line: 120 },
      ];

      // Default maxBytes (4096) paginates cleanly
      const pagedLines = new Map<number, string[]>();
      let cursor: string | undefined;
      let pages = 0;
      while (true) {
        pages += 1;
        const res = ReadResult.parse(await readContext(ReadInput.parse({
          repo,
          revisions,
          requests,
          ...(cursor === undefined ? {} : { cursor }),
        })));
        const textBytes = res.windows.reduce((sum, w) => sum + Buffer.byteLength(w.text ?? "", "utf8"), 0);
        expect(textBytes).toBeLessThanOrEqual(4096);
        for (const w of res.windows) {
          expect(w.text).not.toContain("WORKTREE_MUST_NEVER_BE_READ");
          const bucket = pagedLines.get(w.line) ?? [];
          if (w.text !== undefined) bucket.push(...w.text.split("\n"));
          pagedLines.set(w.line, bucket);
        }
        cursor = res.nextCursor;
        if (cursor === undefined) break;
      }
      expect(pages).toBeGreaterThan(1);

      // Explicit maxBytes: 36000 returns all 3 windows in one shot matching the paged union
      const full = ReadResult.parse(await readContext(ReadInput.parse({
        repo,
        revisions,
        requests,
        maxBytes: 36_000,
      })));
      expect(full.nextCursor).toBeUndefined();
      expect(full.windows).toHaveLength(3);
      for (const w of full.windows) {
        expect(pagedLines.get(w.line)?.join("\n")).toBe(w.text);
      }
    } finally {
      cleanup();
    }
  });
});
