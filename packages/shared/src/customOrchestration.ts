export type CustomPipelineRole =
  | "planner"
  | "implementer"
  | "reviewer"
  | "researcher"
  | "verifier"
  | "custom";

export interface CustomPipelineStage {
  readonly id: string;
  readonly name: string;
  readonly role: CustomPipelineRole;
  readonly providerInstanceId?: string | undefined;
  readonly model?: string | undefined;
  readonly instructions: string;
  readonly isolation?: "shared" | "worktree" | undefined;
  readonly parallelGroup?: string | undefined;
}

export interface CustomPipelinePreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly builtin?: boolean;
  readonly stages: ReadonlyArray<CustomPipelineStage>;
}

export const PIPELINE_ROLE_LABELS: Record<CustomPipelineRole, string> = {
  planner: "Planner",
  implementer: "Implementer",
  reviewer: "Reviewer",
  researcher: "Researcher",
  verifier: "Verifier",
  custom: "Custom",
};

export const BUILT_IN_PIPELINE_PRESETS: ReadonlyArray<CustomPipelinePreset> = [
  {
    id: "plan-implement-review",
    name: "Plan → Implement → Review",
    description: "Architect plans the approach, an engineer builds it, and a reviewer audits & tests.",
    builtin: true,
    stages: [
      {
        id: "stage-plan",
        name: "Architecture & Plan",
        role: "planner",
        isolation: "shared",
        instructions:
          "Inspect the relevant files and produce a concrete, file-level implementation plan with risks and verification steps. Do not modify files.",
      },
      {
        id: "stage-implement",
        name: "Implementation",
        role: "implementer",
        isolation: "shared",
        instructions:
          "Implement the approved plan cleanly with minimal diff, matching existing repository patterns, and run targeted checks.",
      },
      {
        id: "stage-review",
        name: "Code Review & Verification",
        role: "reviewer",
        isolation: "shared",
        instructions:
          "Review the diff and run tests/typechecks. Report bugs, edge cases, or missing tests; fix minor issues or list concrete blockers.",
      },
    ],
  },
  {
    id: "research-build-verify",
    name: "Research → Build → Verify",
    description: "Explore codebase & docs first, build the solution, then run verification checks.",
    builtin: true,
    stages: [
      {
        id: "stage-research",
        name: "Codebase Research",
        role: "researcher",
        isolation: "shared",
        instructions:
          "Locate all relevant symbols, contracts, and tests. Return exact file paths, line ranges, and constraints.",
      },
      {
        id: "stage-build",
        name: "Build Feature",
        role: "implementer",
        isolation: "shared",
        instructions:
          "Using the research findings, implement the requested feature end-to-end with clean helper reuse.",
      },
      {
        id: "stage-verify",
        name: "Test & Typecheck",
        role: "verifier",
        isolation: "shared",
        instructions:
          "Run relevant unit tests, build, and typecheck commands. Summarize exact results and any remaining gaps.",
      },
    ],
  },
  {
    id: "parallel-second-opinion",
    name: "Parallel Perspectives → Synthesize",
    description: "Run two independent analyses in parallel, then synthesize the best implementation.",
    builtin: true,
    stages: [
      {
        id: "stage-angle-a",
        name: "Approach A (Architecture)",
        role: "planner",
        parallelGroup: "explore",
        isolation: "shared",
        instructions:
          "Propose a clean architectural approach focusing on maintainability and minimal complexity.",
      },
      {
        id: "stage-angle-b",
        name: "Approach B (Edge Cases)",
        role: "researcher",
        parallelGroup: "explore",
        isolation: "shared",
        instructions:
          "Identify potential edge cases, performance pitfalls, and compatibility constraints.",
      },
      {
        id: "stage-synth",
        name: "Synthesize & Execute",
        role: "implementer",
        isolation: "shared",
        instructions:
          "Combine the strongest insights from both parallel analyses and execute the final solution.",
      },
    ],
  },
];

export interface CompletedPipelineStageContext {
  readonly name: string;
  readonly role: string;
  readonly status: string;
  readonly summary: string;
}

export function buildPipelineStageTaskPrompt(input: {
  readonly goal: string;
  readonly stage: CustomPipelineStage;
  readonly stageIndex: number;
  readonly totalStages: number;
  readonly priorStages: ReadonlyArray<CompletedPipelineStageContext>;
}): string {
  const lines: string[] = [
    `[Pipeline Stage ${input.stageIndex + 1}/${input.totalStages}: ${input.stage.name} (${input.stage.role})]`,
    "",
    "Overall Goal:",
    input.goal.trim(),
    "",
    "Your Role Instructions:",
    input.stage.instructions.trim(),
  ];

  if (input.priorStages.length > 0) {
    lines.push("", "Context From Previous Stages:");
    for (const prior of input.priorStages) {
      lines.push(`--- ${prior.name} (${prior.role}) [${prior.status}] ---`);
      lines.push(prior.summary.trim() || "(No summary returned)");
    }
  }

  lines.push(
    "",
    "Respond concisely in the user's language with concrete findings, file paths, and results so the next stage can build directly on your output.",
  );
  return lines.join("\n");
}

export function buildCoordinatorPipelineLaunchPrompt(input: {
  readonly presetName: string;
  readonly goal: string;
  readonly stages: ReadonlyArray<CustomPipelineStage>;
}): string {
  const payload = {
    goal: input.goal.trim(),
    stages: input.stages.map((stage) => ({
      id: stage.id,
      name: stage.name,
      role: stage.role,
      instructions: stage.instructions,
      ...(stage.providerInstanceId ? { providerInstanceId: stage.providerInstanceId } : {}),
      ...(stage.model ? { model: stage.model } : {}),
      ...(stage.isolation ? { isolation: stage.isolation } : {}),
      ...(stage.parallelGroup ? { parallelGroup: stage.parallelGroup } : {}),
    })),
  };

  return [
    `Run custom multi-agent pipeline **${input.presetName}** for the goal below.`,
    "",
    `Goal: ${input.goal.trim()}`,
    "",
    "Use the T3 MCP tool `t3_run_pipeline` (discover it via `tool_search` if deferred) with the exact arguments below, then summarize the final results clearly for the user:",
    "```json",
    JSON.stringify(payload, null, 2),
    "```",
  ].join("\n");
}
