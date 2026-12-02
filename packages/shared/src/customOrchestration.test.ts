import { describe, expect, it } from "vitest";
import {
  BUILT_IN_PIPELINE_PRESETS,
  buildCoordinatorPipelineLaunchPrompt,
  buildPipelineStageTaskPrompt,
} from "./customOrchestration.ts";

describe("customOrchestration", () => {
  it("provides built-in multi-agent presets", () => {
    expect(BUILT_IN_PIPELINE_PRESETS.length).toBeGreaterThanOrEqual(3);
    expect(BUILT_IN_PIPELINE_PRESETS[0]?.stages.map((s) => s.role)).toEqual([
      "planner",
      "implementer",
      "reviewer",
    ]);
  });

  it("includes prior stage summaries when building downstream stage prompt", () => {
    const prompt = buildPipelineStageTaskPrompt({
      goal: "Add dark mode toggle",
      stage: BUILT_IN_PIPELINE_PRESETS[0]!.stages[1]!,
      stageIndex: 1,
      totalStages: 3,
      priorStages: [
        {
          name: "Architecture & Plan",
          role: "planner",
          status: "completed",
          summary: "Edit ThemeStore.ts and Header.tsx",
        },
      ],
    });
    expect(prompt).toContain("Pipeline Stage 2/3");
    expect(prompt).toContain("Edit ThemeStore.ts and Header.tsx");
    expect(prompt).toContain("Add dark mode toggle");
  });

  it("builds a t3_run_pipeline coordinator launch prompt", () => {
    const prompt = buildCoordinatorPipelineLaunchPrompt({
      presetName: "Plan → Implement → Review",
      goal: "Refactor auth",
      stages: BUILT_IN_PIPELINE_PRESETS[0]!.stages,
    });
    expect(prompt).toContain("t3_run_pipeline");
    expect(prompt).toContain("Refactor auth");
    expect(prompt).toContain("stage-plan");
  });
});
