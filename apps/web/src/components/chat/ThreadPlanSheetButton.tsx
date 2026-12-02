import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { proposedPlanTitle } from "@t3tools/shared/proposedPlanText";
import { CheckIcon, CircleDotIcon, CircleIcon, CopyIcon, ListChecksIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import type { TaskListPlan } from "../../session-logic";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";

type ProposedPlanArtifact = Extract<OrchestrationV2PlanArtifact, { readonly kind: "proposed_plan" }>;

function stepStatusIcon(status: OrchestrationV2PlanStep["status"]) {
  if (status === "completed") {
    return <CheckIcon aria-hidden className="size-3.5 text-success" />;
  }
  if (status === "running") {
    return <CircleDotIcon aria-hidden className="size-3.5 text-primary" />;
  }
  return <CircleIcon aria-hidden className="size-3.5 text-muted-foreground/45" />;
}

export function ThreadPlanSheetButton({
  taskList,
  proposedPlans,
  cwd,
  threadRef,
}: {
  readonly taskList: TaskListPlan | null;
  readonly proposedPlans: ReadonlyArray<ProposedPlanArtifact>;
  readonly cwd: string | undefined;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [selectedPlanIndex, setSelectedPlanIndex] = useState(0);
  const isNarrow = !useMediaQuery("md");
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const hasTasks = taskList !== null && taskList.steps.length > 0;
  const hasPlans = proposedPlans.length > 0;
  if (!hasTasks && !hasPlans) return null;

  const done = taskList?.steps.filter((step) => step.status === "completed").length ?? 0;
  const total = taskList?.steps.length ?? 0;
  const progressPercent = total > 0 ? Math.round((done / total) * 100) : 0;
  const safeIndex = Math.min(selectedPlanIndex, Math.max(0, proposedPlans.length - 1));
  const activePlan = proposedPlans[safeIndex] ?? null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={gt`Open plan and tasks`}
        className={cn(
          "[-webkit-app-region:no-drag] inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border/55 bg-background/75 px-2.5 text-xs font-medium tracking-tight text-foreground/90 shadow-2xs backdrop-blur-md",
          "transition-transform duration-100 ease-out hover:bg-accent/70 active:scale-[0.96] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        )}
      >
        <ListChecksIcon aria-hidden className="size-3.5 text-primary" />
        <span>{gt`Plan`}</span>
        {hasTasks ? (
          <span
            className={cn(
              "rounded-full px-1.5 py-0.5 text-2xs/none font-semibold tabular-nums",
              done === total ? "bg-success/15 text-success" : "bg-muted text-muted-foreground",
            )}
          >
            {done}/{total}
          </span>
        ) : null}
      </button>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetPopup side={isNarrow ? "bottom" : "right"} variant="inset">
          {isNarrow ? (
            <div className="flex justify-center pt-2.5">
              <div className="h-1 w-9 rounded-full bg-muted-foreground/30" aria-hidden />
            </div>
          ) : null}
          <div className="border-b border-border/50">
            <SheetHeader>
              <div className="flex items-center justify-between gap-3 pr-8">
                <SheetTitle>{gt`Plan & Tasks`}</SheetTitle>
                {hasTasks ? (
                  <span className="text-xs font-medium tabular-nums text-muted-foreground">
                    {done}/{total} ({progressPercent}%)
                  </span>
                ) : null}
              </div>
              {hasTasks ? (
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted/70">
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              ) : null}
            </SheetHeader>
          </div>

          <div
            className={cn(
              "flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4",
              isNarrow ? "max-h-[70dvh]" : "max-h-[82dvh]",
            )}
          >
            {hasTasks ? (
              <section className="space-y-2.5">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {gt`Steps`}
                </h3>
                <ul className="space-y-1.5 rounded-2xl border border-border/50 bg-background/55 p-2.5 backdrop-blur-sm">
                  {taskList.steps.map((step) => (
                    <li
                      key={step.id}
                      className={cn(
                        "flex items-start gap-2.5 rounded-xl px-2.5 py-2 text-xs/5 transition-colors",
                        step.status === "running" && "bg-primary/8",
                      )}
                    >
                      <span className="mt-0.5 shrink-0">{stepStatusIcon(step.status)}</span>
                      <span
                        className={cn(
                          "min-w-0 flex-1 wrap-anywhere",
                          step.status === "completed"
                            ? "text-muted-foreground/75 line-through decoration-muted-foreground/35"
                            : step.status === "running"
                              ? "font-medium text-foreground"
                              : "text-foreground/85",
                        )}
                      >
                        {step.text}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {hasPlans && activePlan ? (
              <section className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {proposedPlanTitle(activePlan.markdown) ?? gt`Proposed plan`}
                  </h3>
                  <div className="flex items-center gap-1.5">
                    {proposedPlans.length > 1 ? (
                      <div className="flex items-center gap-1 rounded-full bg-muted/60 p-0.5">
                        {proposedPlans.map((plan, index) => (
                          <button
                            key={plan.id}
                            type="button"
                            onClick={() => setSelectedPlanIndex(index)}
                            className={cn(
                              "cursor-pointer rounded-full px-2 py-0.5 text-2xs font-medium transition-colors active:scale-[0.96]",
                              index === safeIndex
                                ? "bg-background text-foreground shadow-2xs"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            #{index + 1}
                          </button>
                        ))}
                      </div>
                    ) : null}
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => void copyToClipboard(activePlan.markdown)}
                    >
                      <CopyIcon aria-hidden className="size-3" />
                      <span>{isCopied ? gt`Copied` : gt`Copy`}</span>
                    </Button>
                  </div>
                </div>
                <div className="rounded-2xl border border-border/50 bg-background/60 p-4 text-sm backdrop-blur-sm">
                  <ChatMarkdown
                    text={activePlan.markdown}
                    cwd={cwd}
                    threadRef={threadRef}
                    parseRawHtml={false}
                  />
                </div>
              </section>
            ) : null}
          </div>
        </SheetPopup>
      </Sheet>
    </>
  );
}
