/**
 * Detailed view for one Jiachen `pr-review` run: tier/lenses progress, P0–P3 verified findings,
 * rejected findings, coverage gaps, open human questions, and owner disposition controls.
 */

import { useState, type ReactElement } from "react";
import { target, useNavigation, type NiwaClient } from "@niwa-labs/niwa/ui";
import {
  Alert,
  Badge,
  Button,
  Card,
  CopyValue,
  Disclosure,
  EmptyState,
  FileRef,
  IdChip,
  PageSection,
  StateRing,
} from "@niwa-labs/niwa/ui-kit";

import {
  errorText,
  reviewWorkState,
  severityBadgeVariant,
  sortFindings,
  verdictBadgeVariant,
  type Finding,
  type InspectedReviewRun,
} from "./data.ts";

function FindingCard({
  finding,
  blocking,
}: {
  readonly finding: Finding;
  readonly blocking: boolean;
}): ReactElement {
  return (
    <Card className="space-y-2 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant={severityBadgeVariant(finding.severity)}>{finding.severity}</Badge>
          {blocking ? <Badge variant="destructive">blocking</Badge> : null}
          <Badge variant="outline">{finding.lens}</Badge>
          <Badge variant="secondary">{finding.introduced}</Badge>
          {finding.verification ? (
            <Badge variant={finding.verification.status === "confirmed" ? "default" : "outline"}>
              {finding.verification.status}
            </Badge>
          ) : null}
        </div>
        <span className="font-mono text-[11px] text-muted-foreground">
          L{finding.evidenceLevel} · {finding.side}:{finding.line}
        </span>
      </div>

      <h4 className="text-sm font-semibold">{finding.title}</h4>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <FileRef path={`${finding.path}:${String(finding.line)}`} />
        {finding.symbol ? <span className="font-mono text-muted-foreground">{finding.symbol}</span> : null}
      </div>

      <p className="text-xs leading-relaxed">{finding.evidence}</p>

      {finding.suggestion ? (
        <div className="rounded-md bg-muted/40 p-2 text-xs">
          <span className="font-medium">Suggestion: </span>
          {finding.suggestion}
        </div>
      ) : null}

      {finding.verification?.reason ? (
        <p className="text-xs text-muted-foreground">
          Verifier ({finding.verification.severity}): {finding.verification.reason}
        </p>
      ) : null}
    </Card>
  );
}

export interface ReviewDetailProps {
  readonly client: NiwaClient;
  readonly detail: InspectedReviewRun;
  readonly canAnswer: boolean;
  readonly onReload: () => void;
}

export function ReviewDetailPanel({
  client,
  detail,
  canAnswer,
  onReload,
}: ReviewDetailProps): ReactElement {
  const nav = useNavigation();
  const [severityFilter, setSeverityFilter] = useState<string>("all");
  const [answering, setAnswering] = useState(false);
  const [answerError, setAnswerError] = useState("");

  const res = detail.result;
  const tier = res?.tier ?? detail.preparedPlan?.tier;
  const revisions = res?.revisions ?? detail.preparedPlan?.revisions;
  const blockingSet = new Set(res?.blocking ?? []);
  const sortedFindings = sortFindings(res?.findings ?? []);
  const filteredFindings =
    severityFilter === "all"
      ? sortedFindings
      : sortedFindings.filter((f) => f.severity === severityFilter);

  async function submitDecision(choiceId: string): Promise<void> {
    if (!detail.openRequest?.id || answering) return;
    setAnswering(true);
    setAnswerError("");
    try {
      await client.call("request.answer", {
        id: detail.openRequest.id,
        answer: { ids: [choiceId] },
      });
      onReload();
    } catch (err) {
      setAnswerError(errorText(err));
    } finally {
      setAnswering(false);
    }
  }

  return (
    <div className="space-y-4">
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <StateRing state={reviewWorkState(detail.state, res?.verdict)} />
              <h3 className="text-base font-semibold">
                {detail.args.title || detail.args.repo || detail.run}
              </h3>
              {tier ? <Badge variant="secondary">Tier {tier}</Badge> : null}
              {res?.verdict ? (
                <Badge variant={verdictBadgeVariant(res.verdict)}>{res.verdict}</Badge>
              ) : (
                <Badge variant="outline">{detail.state}</Badge>
              )}
              {res ? <Badge variant="outline">{res.publication}</Badge> : null}
            </div>
            {detail.args.repo ? (
              <div className="text-xs text-muted-foreground">
                <span className="font-mono">{detail.args.repo}</span>
                {detail.args.base && detail.args.head
                  ? ` · ${detail.args.base}..${detail.args.head}`
                  : ""}
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <IdChip id={detail.run} short />
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => nav.navigate(target.entity("run", detail.run))}
            >
              Open run
            </Button>
          </div>
        </div>

        {revisions ? (
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
            <span className="flex items-center gap-1">
              base: <CopyValue value={revisions.base} label={revisions.base.slice(0, 10)} />
            </span>
            <span className="flex items-center gap-1">
              merge-base: <CopyValue value={revisions.mergeBase} label={revisions.mergeBase.slice(0, 10)} />
            </span>
            <span className="flex items-center gap-1">
              head: <CopyValue value={revisions.head} label={revisions.head.slice(0, 10)} />
            </span>
          </div>
        ) : null}

        {detail.errorMessage ? <Alert>{detail.errorMessage}</Alert> : null}

        {detail.phases.length > 0 ? (
          <div className="flex flex-wrap gap-1.5 pt-1">
            {detail.phases.map((p) => (
              <Badge key={p.title} variant={p.state === "current" ? "default" : p.state === "done" ? "secondary" : "outline"}>
                {p.title} · {p.state}
              </Badge>
            ))}
          </div>
        ) : null}

        {res ? (
          <div className="flex flex-wrap items-center gap-3 border-t border-border pt-2 text-xs">
            <span>
              <strong>{res.blocking.length}</strong> blocking
            </span>
            <span>
              <strong>{res.findings.length}</strong> findings
            </span>
            <span>
              <strong>{res.coverage.gaps.length}</strong> coverage gaps
            </span>
            <span>
              <strong>{res.questions.length}</strong> questions
            </span>
            <span>
              human: <strong>{res.human}</strong>
            </span>
          </div>
        ) : null}
      </Card>

      {detail.openRequest ? (
        <Card className="space-y-3 border-primary p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="space-y-0.5">
              <Badge variant="default">Human decision requested</Badge>
              <h4 className="text-sm font-semibold">Record Local Review Disposition</h4>
            </div>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => nav.navigate(target.entity("request", String(detail.openRequest!.id)))}
            >
              Open request
            </Button>
          </div>
          {canAnswer ? (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" disabled={answering} onClick={() => void submitDecision("proceed")}>
                Proceed
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={answering}
                onClick={() => void submitDecision("request_changes")}
              >
                Request Changes
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={answering}
                onClick={() => void submitDecision("defer")}
              >
                Defer
              </Button>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">Caller lacks request.answer permission.</p>
          )}
          {answerError ? <Alert>{answerError}</Alert> : null}
        </Card>
      ) : null}

      {res && res.coverage.lenses.length > 0 ? (
        <PageSection title="Lens Progress">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {res.coverage.lenses.map((entry) => {
              const complete = entry.expected === 0 || entry.reviewed.length >= entry.expected;
              return (
                <Card key={entry.lens} className="flex items-center justify-between gap-2 p-3 text-xs">
                  <span className="font-medium">{entry.lens}</span>
                  <Badge variant={complete ? "secondary" : "destructive"}>
                    {entry.reviewed.length}/{entry.expected} files
                  </Badge>
                </Card>
              );
            })}
          </div>
        </PageSection>
      ) : detail.preparedPlan ? (
        <PageSection title="Assigned Lenses">
          <div className="flex flex-wrap gap-1.5">
            {detail.preparedPlan.lenses.map((lens) => (
              <Badge key={lens} variant="secondary">
                {lens}
              </Badge>
            ))}
          </div>
        </PageSection>
      ) : null}

      <PageSection
        title={`Verified Findings (${String(sortedFindings.length)})`}
        actions={
          <div className="flex items-center gap-1">
            {["all", "P0", "P1", "P2", "P3"].map((sev) => (
              <Button
                key={sev}
                type="button"
                size="xs"
                variant={severityFilter === sev ? "default" : "ghost"}
                onClick={() => setSeverityFilter(sev)}
              >
                {sev}
              </Button>
            ))}
          </div>
        }
      >
        {filteredFindings.length === 0 ? (
          <EmptyState title="No findings in this filter">
            <p className="text-xs text-muted-foreground">
              {res ? "No verified findings matched this severity level." : "Findings will appear once the review completes."}
            </p>
          </EmptyState>
        ) : (
          <div className="space-y-2.5">
            {filteredFindings.map((finding) => (
              <FindingCard
                key={finding.id}
                finding={finding}
                blocking={blockingSet.has(finding.id)}
              />
            ))}
          </div>
        )}
      </PageSection>

      {res && res.coverage.gaps.length > 0 ? (
        <PageSection title={`Coverage Gaps (${String(res.coverage.gaps.length)})`}>
          <Card className="divide-y divide-border p-0">
            {res.coverage.gaps.map((gap, idx) => (
              <div key={`${gap.stage}-${String(idx)}`} className="space-y-1 p-3 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="destructive">{gap.stage}</Badge>
                  {gap.lens ? <Badge variant="outline">{gap.lens}</Badge> : null}
                  <span>{gap.reason}</span>
                </div>
                {gap.paths && gap.paths.length > 0 ? (
                  <div className="font-mono text-[11px] text-muted-foreground">
                    {gap.paths.join(", ")}
                  </div>
                ) : null}
              </div>
            ))}
          </Card>
        </PageSection>
      ) : null}

      {res && res.questions.length > 0 ? (
        <PageSection title={`Open Human Questions (${String(res.questions.length)})`}>
          <Card className="divide-y divide-border p-0">
            {res.questions.map((q, idx) => (
              <div key={`${q.lens}-${String(idx)}`} className="space-y-1 p-3 text-xs">
                <div className="flex items-center gap-2">
                  <Badge variant="outline">{q.lens}</Badge>
                  <span className="font-medium">{q.question}</span>
                </div>
                {q.paths.length > 0 ? (
                  <div className="font-mono text-[11px] text-muted-foreground">{q.paths.join(", ")}</div>
                ) : null}
              </div>
            ))}
          </Card>
        </PageSection>
      ) : null}

      {res && res.rejected.length > 0 ? (
        <Disclosure label={`Rejected candidate findings (${String(res.rejected.length)})`}>
          <div className="space-y-2 pt-2">
            {res.rejected.map((finding) => (
              <FindingCard key={finding.id} finding={finding} blocking={false} />
            ))}
          </div>
        </Disclosure>
      ) : null}
    </div>
  );
}
