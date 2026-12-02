import { useAtomValue } from "@effect/atom-react";
import {
  BUILT_IN_PIPELINE_PRESETS,
  PIPELINE_ROLE_LABELS,
  buildCoordinatorPipelineLaunchPrompt,
  type CustomPipelinePreset,
  type CustomPipelineRole,
  type CustomPipelineStage,
} from "@t3tools/shared/customOrchestration";
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  CopyIcon,
  LayersIcon,
  PlayIcon,
  PlusIcon,
  SaveIcon,
  Trash2Icon,
  WorkflowIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { useState, useSyncExternalStore } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Button } from "../ui/button";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { toastManager } from "../ui/toast";
import {
  dispatchPipelinePrompt,
  isOrchestrationStudioOpen,
  setOrchestrationStudioOpen,
  subscribeOrchestrationStudio,
} from "./orchestrationStudioBus";

const CUSTOM_PRESETS_STORAGE_KEY = "t3code:custom-orchestration-presets:v1";

const ROLE_OPTIONS: ReadonlyArray<CustomPipelineRole> = [
  "planner",
  "implementer",
  "reviewer",
  "researcher",
  "verifier",
  "custom",
];

function readCustomPresets(): CustomPipelinePreset[] {
  try {
    const raw = window.localStorage.getItem(CUSTOM_PRESETS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as CustomPipelinePreset[]) : [];
  } catch {
    return [];
  }
}

function saveCustomPresets(presets: ReadonlyArray<CustomPipelinePreset>): void {
  try {
    window.localStorage.setItem(CUSTOM_PRESETS_STORAGE_KEY, JSON.stringify(presets));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

function cloneStages(stages: ReadonlyArray<CustomPipelineStage>): CustomPipelineStage[] {
  return stages.map((stage) => ({ ...stage }));
}

export function OrchestrationStudioSheet() {
  const gt = useGT();
  const isNarrow = !useMediaQuery("md");
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const open = useSyncExternalStore(subscribeOrchestrationStudio, isOrchestrationStudioOpen);
  const [customPresets, setCustomPresets] = useState<CustomPipelinePreset[]>(() =>
    typeof window === "undefined" ? [] : readCustomPresets(),
  );
  const allPresets: ReadonlyArray<CustomPipelinePreset> = [
    ...BUILT_IN_PIPELINE_PRESETS,
    ...customPresets,
  ];
  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    BUILT_IN_PIPELINE_PRESETS[0]!.id,
  );
  const [presetName, setPresetName] = useState<string>(BUILT_IN_PIPELINE_PRESETS[0]!.name);
  const [stages, setStages] = useState<CustomPipelineStage[]>(() =>
    cloneStages(BUILT_IN_PIPELINE_PRESETS[0]!.stages),
  );
  const [goal, setGoal] = useState("");

  const primaryPresentation = primaryEnvironmentId
    ? presentations.get(primaryEnvironmentId)
    : undefined;
  const enabledProviders = (primaryPresentation?.serverConfig?.providers ?? []).filter(
    (provider) => provider.enabled,
  );

  const selectPreset = (preset: CustomPipelinePreset) => {
    setSelectedPresetId(preset.id);
    setPresetName(preset.name);
    setStages(cloneStages(preset.stages));
  };

  const updateStage = (index: number, patch: Partial<CustomPipelineStage>) => {
    setStages((current) =>
      current.map((stage, i) => (i === index ? { ...stage, ...patch } : stage)),
    );
  };

  const addStage = () => {
    setStages((current) => [
      ...current,
      {
        id: `stage-${Date.now()}`,
        name: gt`Stage ${{ number: current.length + 1 }}`,
        role: "custom",
        isolation: "shared",
        instructions: gt`Execute this stage clearly and summarize findings for the next step.`,
      },
    ]);
  };

  const removeStage = (index: number) => {
    setStages((current) => (current.length <= 1 ? current : current.filter((_, i) => i !== index)));
  };

  const moveStage = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= stages.length) return;
    setStages((current) => {
      const next = [...current];
      const [item] = next.splice(index, 1);
      if (item) next.splice(target, 0, item);
      return next;
    });
  };

  const handleSavePreset = () => {
    const trimmedName = presetName.trim() || gt`Custom Pipeline`;
    const id = `custom-${trimmedName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now()}`;
    const nextPreset: CustomPipelinePreset = {
      id,
      name: trimmedName,
      description: gt`${{ count: stages.length }}-stage custom pipeline`,
      stages: cloneStages(stages),
    };
    const next = [...customPresets, nextPreset];
    setCustomPresets(next);
    saveCustomPresets(next);
    setSelectedPresetId(id);
    toastManager.add({ type: "success", title: gt`Saved pipeline preset` });
  };

  const handleDeleteCustomPreset = (id: string) => {
    const next = customPresets.filter((preset) => preset.id !== id);
    setCustomPresets(next);
    saveCustomPresets(next);
    if (selectedPresetId === id) {
      selectPreset(BUILT_IN_PIPELINE_PRESETS[0]!);
    }
  };

  const buildPrompt = () =>
    buildCoordinatorPipelineLaunchPrompt({
      presetName: presetName.trim() || "Custom Pipeline",
      goal: goal.trim(),
      stages,
    });

  const handleLaunch = () => {
    if (!goal.trim()) {
      toastManager.add({ type: "warning", title: gt`Enter a goal for the pipeline` });
      return;
    }
    if (stages.length === 0) return;
    const prompt = buildPrompt();
    const sent = dispatchPipelinePrompt(prompt);
    if (sent) {
      setOrchestrationStudioOpen(false);
      toastManager.add({
        type: "success",
        title: gt`Launched multi-agent pipeline`,
      });
      return;
    }
    void copyToClipboard(prompt);
    toastManager.add({
      type: "info",
      title: gt`Open a thread to launch directly: pipeline prompt copied`,
    });
  };

  return (
    <Sheet open={open} onOpenChange={setOrchestrationStudioOpen}>
      <SheetPopup side={isNarrow ? "bottom" : "right"} variant="inset">
        {isNarrow ? (
          <div className="flex justify-center pt-2.5">
            <div className="h-1 w-9 rounded-full bg-muted-foreground/30" aria-hidden />
          </div>
        ) : null}

        <div className="border-b border-border/50">
          <SheetHeader>
            <div className="flex items-center gap-2.5 pr-8">
              <span className="inline-flex size-8 items-center justify-center rounded-xl bg-primary/12 text-primary">
                <WorkflowIcon aria-hidden className="size-4" />
              </span>
              <div className="min-w-0">
                <SheetTitle>{gt`Custom Orchestration`}</SheetTitle>
                <p className="text-xs text-muted-foreground">
                  {gt`Role-based multi-agent pipelines powered by t3_run_pipeline`}
                </p>
              </div>
            </div>
          </SheetHeader>
        </div>

        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4",
            isNarrow ? "max-h-[72dvh]" : "max-h-[82dvh]",
          )}
        >
          <section className="space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {gt`Presets`}
              </h3>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {allPresets.map((preset) => {
                const selected = preset.id === selectedPresetId;
                return (
                  <div
                    key={preset.id}
                    className={cn(
                      "group relative flex flex-col gap-1 rounded-2xl border p-3 text-left transition-all duration-150 ease-out active:scale-[0.985]",
                      selected
                        ? "border-primary/50 bg-primary/8 shadow-2xs"
                        : "border-border/50 bg-background/55 hover:bg-accent/50",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => selectPreset(preset)}
                      className="flex cursor-pointer flex-col gap-1 text-left focus-visible:outline-none"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold tracking-tight text-foreground">
                          {preset.name}
                        </span>
                        <span className="rounded-full bg-muted/70 px-1.5 py-0.5 text-2xs tabular-nums text-muted-foreground">
                          {preset.stages.length}
                        </span>
                      </div>
                      <span className="line-clamp-2 text-2xs/4 text-muted-foreground">
                        {preset.description}
                      </span>
                    </button>
                    {!preset.builtin ? (
                      <button
                        type="button"
                        aria-label={gt`Delete preset`}
                        onClick={() => handleDeleteCustomPreset(preset.id)}
                        className="absolute right-2 bottom-2 cursor-pointer rounded-md p-1 text-muted-foreground/70 opacity-75 hover:bg-destructive/10 hover:text-destructive"
                      >
                        <Trash2Icon className="size-3" />
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </section>

          <section className="space-y-2">
            <label
              htmlFor="orchestration-goal-input"
              className="block text-xs font-semibold uppercase tracking-wide text-muted-foreground"
            >
              {gt`Pipeline Goal`}
            </label>
            <textarea
              id="orchestration-goal-input"
              rows={3}
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              placeholder={gt`Describe the task to execute across these stages...`}
              className="w-full resize-y rounded-2xl border border-border/60 bg-background/65 px-3.5 py-2.5 text-sm leading-relaxed text-foreground placeholder:text-muted-foreground/60 focus:border-primary/60 focus:outline-none focus:ring-2 focus:ring-inset focus:ring-primary/20"
            />
          </section>

          <section className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {gt`Stages`}
                </h3>
                <div className="hidden items-center gap-1 text-2xs text-muted-foreground sm:flex">
                  {stages.map((stage, index) => (
                    <span key={stage.id} className="inline-flex items-center gap-1">
                      {index > 0 ? <ArrowRightIcon className="size-2.5 opacity-50" /> : null}
                      <span className="rounded-md bg-muted/60 px-1.5 py-0.5 font-medium">
                        {PIPELINE_ROLE_LABELS[stage.role]}
                      </span>
                    </span>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  aria-label={gt`Preset name`}
                  value={presetName}
                  onChange={(event) => setPresetName(event.target.value)}
                  className="h-7 w-36 rounded-lg border border-border/55 bg-background/65 px-2 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-inset focus:ring-primary/40"
                />
                <Button size="xs" variant="outline" onClick={handleSavePreset}>
                  <SaveIcon aria-hidden className="size-3" />
                  <span>{gt`Save`}</span>
                </Button>
                <Button size="xs" variant="outline" onClick={addStage}>
                  <PlusIcon aria-hidden className="size-3" />
                  <span>{gt`Stage`}</span>
                </Button>
              </div>
            </div>

            <div className="space-y-2.5">
              {stages.map((stage, index) => {
                const selectedProvider = enabledProviders.find(
                  (provider) => provider.instanceId === stage.providerInstanceId,
                );
                const availableModels = selectedProvider?.models ?? [];
                return (
                  <div
                    key={stage.id}
                    className="space-y-2.5 rounded-2xl border border-border/55 bg-background/55 p-3.5 backdrop-blur-sm"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <span className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary/12 text-2xs font-semibold tabular-nums text-primary">
                          {index + 1}
                        </span>
                        <input
                          type="text"
                          value={stage.name}
                          onChange={(event) => updateStage(index, { name: event.target.value })}
                          className="h-7 min-w-0 flex-1 rounded-lg border border-border/45 bg-background/70 px-2.5 text-xs font-medium text-foreground focus:outline-none focus:ring-1 focus:ring-inset focus:ring-primary/40"
                        />
                        <select
                          aria-label={gt`Role`}
                          value={stage.role}
                          onChange={(event) =>
                            updateStage(index, { role: event.target.value as CustomPipelineRole })
                          }
                          className="h-7 rounded-lg border border-border/45 bg-background/70 px-2 text-xs text-foreground"
                        >
                          {ROLE_OPTIONS.map((role) => (
                            <option key={role} value={role}>
                              {PIPELINE_ROLE_LABELS[role]}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          disabled={index === 0}
                          onClick={() => moveStage(index, -1)}
                          aria-label={gt`Move up`}
                        >
                          <ArrowUpIcon className="size-3" />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          disabled={index === stages.length - 1}
                          onClick={() => moveStage(index, 1)}
                          aria-label={gt`Move down`}
                        >
                          <ArrowDownIcon className="size-3" />
                        </Button>
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          disabled={stages.length <= 1}
                          onClick={() => removeStage(index)}
                          aria-label={gt`Remove stage`}
                        >
                          <Trash2Icon className="size-3" />
                        </Button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                      <select
                        aria-label={gt`Provider`}
                        value={stage.providerInstanceId ?? ""}
                        onChange={(event) =>
                          updateStage(index, {
                            providerInstanceId: event.target.value || undefined,
                            model: undefined,
                          })
                        }
                        className="h-8 rounded-xl border border-border/45 bg-background/70 px-2.5 text-xs text-foreground"
                      >
                        <option value="">{gt`Inherit provider`}</option>
                        {enabledProviders.map((provider) => (
                          <option key={provider.instanceId} value={provider.instanceId}>
                            {provider.displayName ?? provider.driver}
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label={gt`Model`}
                        value={stage.model ?? ""}
                        disabled={!selectedProvider}
                        onChange={(event) =>
                          updateStage(index, { model: event.target.value || undefined })
                        }
                        className="h-8 rounded-xl border border-border/45 bg-background/70 px-2.5 text-xs text-foreground disabled:opacity-50"
                      >
                        <option value="">{gt`Default model`}</option>
                        {availableModels.map((model) => (
                          <option key={model.slug} value={model.slug}>
                            {model.name}
                          </option>
                        ))}
                      </select>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            updateStage(index, {
                              isolation: stage.isolation === "worktree" ? "shared" : "worktree",
                            })
                          }
                          className={cn(
                            "inline-flex h-8 flex-1 cursor-pointer items-center justify-center gap-1 rounded-xl border px-2 text-xs transition-all active:scale-[0.97]",
                            stage.isolation === "worktree"
                              ? "border-primary/50 bg-primary/10 text-primary"
                              : "border-border/45 bg-background/70 text-muted-foreground",
                          )}
                        >
                          <LayersIcon className="size-3" />
                          <span>
                            {stage.isolation === "worktree" ? gt`Worktree` : gt`Shared`}
                          </span>
                        </button>
                        <input
                          type="text"
                          value={stage.parallelGroup ?? ""}
                          onChange={(event) =>
                            updateStage(index, {
                              parallelGroup: event.target.value.trim() || undefined,
                            })
                          }
                          placeholder={gt`Parallel key`}
                          className="h-8 w-24 rounded-xl border border-border/45 bg-background/70 px-2 text-xs text-foreground placeholder:text-muted-foreground/55"
                        />
                      </div>
                    </div>

                    <textarea
                      rows={2}
                      value={stage.instructions}
                      onChange={(event) => updateStage(index, { instructions: event.target.value })}
                      className="w-full resize-y rounded-xl border border-border/45 bg-background/70 px-3 py-2 text-xs/5 text-foreground focus:outline-none focus:ring-1 focus:ring-inset focus:ring-primary/40"
                    />
                  </div>
                );
              })}
            </div>
          </section>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border/50 bg-background/60 px-5 py-3 backdrop-blur-md">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (!goal.trim()) {
                toastManager.add({ type: "warning", title: gt`Enter a goal first` });
                return;
              }
              void copyToClipboard(buildPrompt());
            }}
          >
            <CopyIcon aria-hidden className="size-3.5" />
            <span>{isCopied ? gt`Copied` : gt`Copy prompt`}</span>
          </Button>
          <Button size="sm-pill" onClick={handleLaunch}>
            <PlayIcon aria-hidden className="size-3.5" />
            <span>{gt`Launch Pipeline`}</span>
          </Button>
        </div>
      </SheetPopup>
    </Sheet>
  );
}
