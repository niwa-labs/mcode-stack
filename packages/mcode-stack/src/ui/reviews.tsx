/**
 * Main Jiachen PR Reviews screen (`mcode-stack.reviews`).
 * Supports both standalone workspace (`full` / `pane`) and PR-related card context.
 */

import { useCallback, useEffect, useState, type ReactElement } from "react";
import {
  defineScreen,
  target,
  useLive,
  useNavigation,
  type ScreenComponentProps,
} from "@niwa-labs/niwa/ui";
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  IdChip,
  PageHeading,
  Spinner,
  StateRing,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  formatAgo,
} from "@niwa-labs/niwa/ui-kit";

import {
  errorText,
  loadMcodeWorkspace,
  reviewWorkState,
  type McodeWorkspaceData,
} from "./data.ts";
import { McodePrPanel } from "./pr-section.tsx";
import { ReviewPreparePanel } from "./prepare-panel.tsx";
import { ReviewDetailPanel } from "./review-detail.tsx";

export interface McodeReviewsParams {
  readonly run?: string;
  readonly tab?: "reviews" | "prepare" | "roles";
  readonly repo?: string;
  readonly number?: number | string;
  readonly head?: string;
  readonly [key: string]: unknown;
}

function McodeReviewsView({
  params,
  layout,
  target: activeTarget,
  client,
}: ScreenComponentProps<McodeReviewsParams>): ReactElement {
  const nav = useNavigation();

  const prRef =
    activeTarget?.type === "entity" && activeTarget.ref.kind === "pr" && "repo" in activeTarget.ref
      ? activeTarget.ref
      : undefined;
  const isPrContext =
    !params.run &&
    (layout === "card" || prRef !== undefined || params.number !== undefined);

  const [selectedRun, setSelectedRun] = useState<string | undefined>(
    typeof params.run === "string" && params.run.length > 0 ? params.run : undefined,
  );
  const [tab, setTab] = useState<string>(params.tab ?? "reviews");
  const [workspace, setWorkspace] = useState<McodeWorkspaceData | null>(null);
  const [loading, setLoading] = useState(!isPrContext);
  const [error, setError] = useState("");

  useEffect(() => {
    if (typeof params.run === "string" && params.run.length > 0) {
      setSelectedRun(params.run);
      setTab("reviews");
    }
  }, [params.run]);

  useEffect(() => {
    if (params.tab) setTab(params.tab);
  }, [params.tab]);

  const reload = useCallback(async () => {
    if (isPrContext) return;
    setLoading(true);
    setError("");
    try {
      const data = await loadMcodeWorkspace(client, selectedRun);
      setWorkspace(data);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [client, selectedRun, isPrContext]);

  useEffect(() => {
    void reload();
  }, [reload]);

  useLive("surface", {
    enabled: !isPrContext,
    onEvent: () => {
      void reload();
    },
  });

  if (isPrContext) {
    const repo = typeof params.repo === "string" ? params.repo : prRef?.repo ?? "";
    const number =
      typeof params.number === "number"
        ? params.number
        : typeof params.number === "string" && /^\d+$/.test(params.number)
          ? Number(params.number)
          : prRef?.number;
    const head = typeof params.head === "string" ? params.head : undefined;
    return <McodePrPanel client={client} repo={repo} number={number} head={head} />;
  }

  function selectRun(runId: string): void {
    setSelectedRun(runId);
    nav.navigate(target.screen("mcode-stack.reviews", { run: runId }));
  }

  return (
    <div className="space-y-4 p-4">
      <PageHeading
        title="Jiachen PR Reviews"
        meta={
          workspace
            ? `${String(workspace.runs.length)} review runs · local multi-lens verification`
            : "Multi-lens Git pull request review workspace"
        }
      >
        <Button type="button" size="sm" variant="outline" onClick={() => void reload()}>
          Refresh
        </Button>
      </PageHeading>

      {error ? <Alert>{error}</Alert> : null}
      {workspace?.warnings.map((w, idx) => <Alert key={idx}>{w}</Alert>)}

      {loading && !workspace ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Spinner className="size-4" />
          <span>Loading Jiachen reviews…</span>
        </div>
      ) : !workspace ? null : (
        <Tabs value={tab} onValueChange={(next) => setTab(String(next))}>
          <TabsList>
            <TabsTrigger value="reviews">Reviews ({workspace.runs.length})</TabsTrigger>
            <TabsTrigger value="prepare">Prepare &amp; Launch</TabsTrigger>
            <TabsTrigger value="roles">Roles</TabsTrigger>
          </TabsList>

          <TabsContent value="reviews" className="pt-3">
            {workspace.runs.length === 0 ? (
              <EmptyState title="No Jiachen review runs yet">
                <p className="text-xs text-muted-foreground">
                  Use the Prepare &amp; Launch tab to plan or start a local Git PR review.
                </p>
              </EmptyState>
            ) : (
              <div className="grid gap-4 lg:grid-cols-3">
                <div className="space-y-2">
                  {workspace.runs.map((run) => {
                    const active = (selectedRun ?? workspace.selected?.run) === run.run;
                    return (
                      <Card
                        key={run.run}
                        className={active ? "space-y-1.5 border-primary p-3" : "space-y-1.5 p-3"}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <StateRing state={reviewWorkState(run.state)} />
                            <button
                              type="button"
                              className="truncate text-left text-sm font-medium hover:underline"
                              onClick={() => selectRun(run.run)}
                            >
                              {run.label || run.name || run.run}
                            </button>
                          </div>
                          <Badge variant="outline">{run.state}</Badge>
                        </div>
                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                          <IdChip id={run.run} short />
                          <span>{run.requestedAt ? formatAgo(run.requestedAt) : ""}</span>
                        </div>
                      </Card>
                    );
                  })}
                </div>

                <div className="lg:col-span-2">
                  {workspace.selected ? (
                    <ReviewDetailPanel
                      client={client}
                      detail={workspace.selected}
                      canAnswer={workspace.can("request.answer")}
                      onReload={() => void reload()}
                    />
                  ) : (
                    <EmptyState title="Select a review run" />
                  )}
                </div>
              </div>
            )}
          </TabsContent>

          <TabsContent value="prepare" className="pt-3">
            <ReviewPreparePanel
              client={client}
              workflow={workspace.workflow}
              canStart={workspace.can("workflow.start")}
              defaultRepo={typeof params.repo === "string" ? params.repo : ""}
              onStarted={(runId) => {
                setSelectedRun(runId);
                setTab("reviews");
                void reload();
              }}
            />
          </TabsContent>

          <TabsContent value="roles" className="pt-3">
            {!workspace.roles ? (
              <EmptyState title="Review roles unavailable" />
            ) : (
              <div className="space-y-3">
                <Card className="space-y-2 p-4 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">Neutral Launch Directory</span>
                    <Badge variant={workspace.roles.cwd ? "secondary" : "destructive"}>
                      {workspace.roles.cwd ? "Ready" : "Unavailable"}
                    </Badge>
                  </div>
                  <div className="font-mono text-muted-foreground">
                    {workspace.roles.cwd ?? "Host did not provide an empty neutral launch directory."}
                  </div>
                </Card>

                <div className="grid gap-3 md:grid-cols-2">
                  <Card className="space-y-1.5 p-4 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold">Reviewer</span>
                      <Badge variant="secondary">{workspace.roles.roles.reviewer.harness}</Badge>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {workspace.roles.roles.reviewer.model ? (
                        <Badge variant="outline">model: {workspace.roles.roles.reviewer.model}</Badge>
                      ) : null}
                      {workspace.roles.roles.reviewer.effort ? (
                        <Badge variant="outline">effort: {workspace.roles.roles.reviewer.effort}</Badge>
                      ) : null}
                    </div>
                  </Card>

                  <Card className="space-y-1.5 p-4 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold">Verifier</span>
                      <Badge variant="secondary">{workspace.roles.roles.verifier.harness}</Badge>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {workspace.roles.roles.verifier.model ? (
                        <Badge variant="outline">model: {workspace.roles.roles.verifier.model}</Badge>
                      ) : null}
                      {workspace.roles.roles.verifier.effort ? (
                        <Badge variant="outline">effort: {workspace.roles.roles.verifier.effort}</Badge>
                      ) : null}
                    </div>
                  </Card>
                </div>

                {workspace.roles.roles.lenses && Object.keys(workspace.roles.roles.lenses).length > 0 ? (
                  <Card className="space-y-2 p-4 text-xs">
                    <div className="text-sm font-semibold">Lens Overrides</div>
                    <div className="flex flex-wrap gap-2">
                      {Object.entries(workspace.roles.roles.lenses).map(([lens, seat]) =>
                        seat ? (
                          <Badge key={lens} variant="outline">
                            {lens}: {seat.harness}
                            {seat.model ? ` (${seat.model})` : ""}
                          </Badge>
                        ) : null,
                      )}
                    </div>
                  </Card>
                ) : null}
              </div>
            )}
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}

export const McodeReviewsScreen = defineScreen<McodeReviewsParams>({
  id: "mcode-stack.reviews",
  title: "Jiachen Review",
  layouts: ["full", "pane", "card"],
  component: McodeReviewsView,
});
