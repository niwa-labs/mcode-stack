/**
 * Related PR section (`mcode-stack.pr`) linking Jiachen review runs matching PR head/repo.
 */

import { useCallback, useEffect, useState, type ReactElement } from "react";
import {
  defineScreen,
  target,
  useNavigation,
  type NiwaClient,
  type ScreenComponentProps,
} from "@niwa-labs/niwa/ui";
import { Alert, Badge, Button, Card, EmptyState, IdChip, Spinner, StateRing } from "@niwa-labs/niwa/ui-kit";

import {
  errorText,
  findReviewWorkflow,
  inspectReviewRun,
  listReviewRuns,
  matchesPrReview,
  reviewWorkState,
  verdictBadgeVariant,
  type Dict,
  type InspectedReviewRun,
} from "./data.ts";

export interface McodePrParams {
  readonly repo?: string;
  readonly number?: number | string;
  readonly head?: string;
  readonly [key: string]: unknown;
}

function splitRepo(raw: string): { host: string; path: string } | null {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "");
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) return null;
  return { host: trimmed.slice(0, slash), path: trimmed.slice(slash + 1) };
}

export function McodePrPanel({
  client,
  repo,
  number,
  head,
}: {
  readonly client: NiwaClient;
  readonly repo: string;
  readonly number?: number;
  readonly head?: string;
}): ReactElement {
  const nav = useNavigation();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [resolvedHead, setResolvedHead] = useState<string | undefined>(head);
  const [matched, setMatched] = useState<InspectedReviewRun[]>([]);

  const reload = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      let currentHead = head;
      if (!currentHead && repo && number) {
        const parsed = splitRepo(repo);
        if (parsed) {
          try {
            const pr = await client.call<Dict>("forge.pr.read", { repo: parsed, number });
            const sha = pr?.head ?? pr?.headSha ?? pr?.pr?.head ?? pr?.pr?.headSha;
            if (typeof sha === "string" && sha.length >= 7) currentHead = sha;
          } catch {
            // Optional forge lookup
          }
        }
      }
      setResolvedHead(currentHead);

      const { ids } = await findReviewWorkflow(client);
      const runs = await listReviewRuns(client, ids);
      const inspected = await Promise.all(
        runs.slice(0, 12).map((r) => inspectReviewRun(client, r.run).catch(() => null)),
      );
      const hits = inspected.filter(
        (item): item is InspectedReviewRun =>
          item !== null && matchesPrReview(item, { repo, head: currentHead }),
      );
      setMatched(hits);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [client, repo, number, head]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return (
    <Card className="space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold">Jiachen Review</h3>
          {resolvedHead ? (
            <Badge variant="outline">{resolvedHead.slice(0, 10)}</Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="xs" variant="ghost" onClick={() => void reload()}>
            Refresh
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => nav.navigate(target.screen("mcode-stack.reviews"))}
          >
            All reviews
          </Button>
        </div>
      </div>

      {error ? <Alert>{error}</Alert> : null}

      {loading ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          <span>Matching Jiachen reviews…</span>
        </div>
      ) : matched.length === 0 ? (
        <EmptyState title="No matching Jiachen review">
          <p className="text-xs text-muted-foreground">
            Run a local Jiachen pr-review on this branch or head commit to see verified findings here.
          </p>
        </EmptyState>
      ) : (
        <div className="space-y-2">
          {matched.map((item) => {
            const verdict = item.result?.verdict;
            const tier = item.result?.tier ?? item.preparedPlan?.tier;
            const blocking = item.result?.blocking.length ?? 0;
            return (
              <div
                key={item.run}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <StateRing state={reviewWorkState(item.state, verdict)} />
                  <IdChip id={item.run} short />
                  {tier ? <Badge variant="secondary">Tier {tier}</Badge> : null}
                  {verdict ? <Badge variant={verdictBadgeVariant(verdict)}>{verdict}</Badge> : null}
                  {blocking > 0 ? <Badge variant="destructive">{blocking} blocking</Badge> : null}
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => nav.navigate(target.screen("mcode-stack.reviews", { run: item.run }))}
                >
                  Open review
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

function McodePrView({ params, target: activeTarget, client }: ScreenComponentProps<McodePrParams>): ReactElement {
  const prRef =
    activeTarget?.type === "entity" && activeTarget.ref.kind === "pr" && "repo" in activeTarget.ref
      ? activeTarget.ref
      : undefined;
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

export const McodePrSectionScreen = defineScreen<McodePrParams>({
  id: "mcode-stack.pr",
  title: "Jiachen Review",
  layouts: ["pane", "card", "full"],
  component: McodePrView,
});
