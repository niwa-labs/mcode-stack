/**
 * Local `mcode-stack.review.prepare` runner and Jiachen `pr-review` workflow launcher.
 */

import { useState, type ReactElement } from "react";
import { target, useNavigation, type NiwaClient } from "@niwa-labs/niwa/ui";
import { Alert, Badge, Button, Card, CopyValue, Input, Spinner } from "@niwa-labs/niwa/ui-kit";

import {
  errorText,
  runLocalPrepare,
  type PreparePlan,
  type ReviewWorkflowMeta,
} from "./data.ts";

export interface PreparePanelProps {
  readonly client: NiwaClient;
  readonly workflow?: ReviewWorkflowMeta;
  readonly canStart: boolean;
  readonly defaultRepo?: string;
  readonly defaultBase?: string;
  readonly defaultHead?: string;
  readonly onStarted: (runId: string) => void;
}

export function ReviewPreparePanel({
  client,
  workflow,
  canStart,
  defaultRepo = "",
  defaultBase = "main",
  defaultHead = "HEAD",
  onStarted,
}: PreparePanelProps): ReactElement {
  const nav = useNavigation();
  const [repo, setRepo] = useState(defaultRepo);
  const [base, setBase] = useState(defaultBase);
  const [head, setHead] = useState(defaultHead);
  const [title, setTitle] = useState("");
  const [askHuman, setAskHuman] = useState(false);

  const [preparing, setPreparing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [plan, setPlan] = useState<PreparePlan | null>(null);
  const [files, setFiles] = useState<PreparePlan["files"]>([]);
  const [error, setError] = useState("");
  const [startedRun, setStartedRun] = useState("");

  async function handlePrepare(cursor?: string): Promise<void> {
    if (!repo.trim() || !base.trim() || !head.trim() || preparing) return;
    setPreparing(true);
    setError("");
    try {
      const res = await runLocalPrepare(client, {
        repo: repo.trim(),
        base: base.trim(),
        head: head.trim(),
        ...(cursor ? { cursor } : {}),
      });
      if (!res.ok) {
        setError(res.reason);
        return;
      }
      setPlan(res.plan);
      setFiles((prev) => (cursor ? [...prev, ...res.plan.files] : res.plan.files));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setPreparing(false);
    }
  }

  async function handleStartReview(): Promise<void> {
    if (!workflow || !repo.trim() || !base.trim() || !head.trim() || starting) return;
    setStarting(true);
    setError("");
    setStartedRun("");
    try {
      const res = await client.call<{ run?: string }>("workflow.start", {
        id: workflow.id,
        ...(workflow.version ? { version: workflow.version } : {}),
        directory: repo.trim(),
        args: {
          repo: repo.trim(),
          base: base.trim(),
          head: head.trim(),
          ...(title.trim() ? { title: title.trim() } : {}),
          askHuman,
        },
        label: title.trim() || `Review ${base.trim()}..${head.trim()}`,
        wait: false,
      });
      if (!res?.run) throw new Error("Host did not return a run id.");
      setStartedRun(res.run);
      onStarted(res.run);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setStarting(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-4">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold">Prepare Local Git PR Review</h3>
          <p className="text-xs text-muted-foreground">
            Run <span className="font-mono">mcode-stack.review.prepare</span> to pin commits, compute review tier and lenses, and inspect changed files before launching Jiachen.
          </p>
        </div>

        <div className="grid gap-2 md:grid-cols-3">
          <label className="space-y-1 text-xs md:col-span-3">
            <span className="font-medium">Local Git repository path</span>
            <Input
              aria-label="Local Git repository path"
              placeholder="/path/to/repo"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium">Base revision</span>
            <Input
              aria-label="Base revision"
              placeholder="main"
              value={base}
              onChange={(e) => setBase(e.target.value)}
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium">Head revision</span>
            <Input
              aria-label="Head revision"
              placeholder="HEAD"
              value={head}
              onChange={(e) => setHead(e.target.value)}
            />
          </label>
          <label className="space-y-1 text-xs">
            <span className="font-medium">Review title (optional)</span>
            <Input
              aria-label="Review title"
              placeholder="Short PR summary"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
        </div>

        <label className="flex items-center gap-2 text-xs">
          <input
            type="checkbox"
            checked={askHuman}
            onChange={(e) => setAskHuman(e.target.checked)}
          />
          <span>Prompt owner for disposition on completion (askHuman)</span>
        </label>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!repo.trim() || !base.trim() || !head.trim() || preparing}
            onClick={() => void handlePrepare()}
          >
            {preparing ? (
              <>
                <Spinner className="size-3.5" /> Preparing…
              </>
            ) : (
              "Run review.prepare"
            )}
          </Button>
          {workflow && canStart ? (
            <Button
              type="button"
              size="sm"
              disabled={!repo.trim() || !base.trim() || !head.trim() || starting}
              onClick={() => void handleStartReview()}
            >
              {starting ? "Starting…" : "Start Jiachen Review"}
            </Button>
          ) : null}
          {startedRun ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => nav.navigate(target.screen("mcode-stack.reviews", { run: startedRun }))}
            >
              Open {startedRun}
            </Button>
          ) : null}
        </div>

        {error ? <Alert>{error}</Alert> : null}
      </Card>

      {plan ? (
        <Card className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="default">Tier {plan.tier}</Badge>
              <span className="text-xs text-muted-foreground">
                {plan.counts.patches} patches · {plan.counts.skipped} skipped · {plan.counts.unavailable} unavailable ·{" "}
                {Math.round(plan.counts.diffBytes / 1024)} KiB
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">head:</span>
              <CopyValue value={plan.revisions.head} label={plan.revisions.head.slice(0, 12)} />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">Lenses:</span>
            {plan.lenses.map((lens) => (
              <Badge key={lens} variant="secondary">
                {lens}
              </Badge>
            ))}
          </div>

          {plan.limitations && plan.limitations.length > 0 ? (
            <Alert>{plan.limitations.join(" · ")}</Alert>
          ) : null}

          <div className="space-y-1">
            <div className="text-xs font-medium text-muted-foreground">
              Changed files ({files.length} / {plan.counts.total})
            </div>
            <div className="divide-y divide-border rounded-md border border-border">
              {files.map((f) => (
                <div key={f.path} className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
                  <span className="truncate font-mono">{f.path}</span>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-muted-foreground">{f.bytes} B</span>
                    <Badge variant={f.status === "has-patch" ? "outline" : "secondary"}>{f.status}</Badge>
                  </div>
                </div>
              ))}
            </div>
            {plan.hasMore && plan.nextCursor ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={preparing}
                onClick={() => void handlePrepare(plan.nextCursor)}
              >
                Load more files
              </Button>
            ) : null}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
