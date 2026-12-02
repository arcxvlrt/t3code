import { describe, expect, it } from "@effect/vitest";
import { parseAntigravityCliUsageJson } from "./antigravityCliUsageLimits.ts";
import { parseCopilotQuotaJson } from "@t3tools/provider-acp-registry/server/copilotUsageLimits";

describe("parseAntigravityCliUsageJson", () => {
  it("parses Gemini and 3P quota buckets into ServerProviderUsageLimits", () => {
    const sample = JSON.stringify({
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.8673453330993652,
                  reset_time: "2026-12-08T08:41:09Z",
                },
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.8950698375701904,
                  reset_time: "2026-12-02T09:05:28Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const limits = parseAntigravityCliUsageJson(sample, "2026-12-02T07:00:00.000Z");
    expect(limits).toBeDefined();
    expect(limits?.windows).toEqual([
      {
        id: "gemini-weekly",
        kind: "weekly",
        label: "Gemini Weekly",
        usedPercent: 13.3,
        resetsAt: "2026-12-08T08:41:09Z",
        windowDurationMins: 10080,
      },
      {
        id: "gemini-5h",
        kind: "session",
        label: "Gemini 5h",
        usedPercent: 10.5,
        resetsAt: "2026-12-02T09:05:28Z",
        windowDurationMins: 300,
      },
      {
        id: "3p-weekly",
        kind: "weekly",
        label: "Claude & GPT Weekly",
        usedPercent: 0,
        windowDurationMins: 10080,
      },
    ]);
  });
});

describe("parseCopilotQuotaJson", () => {
  it("parses premium interactions quota from gh copilot_internal/user", () => {
    const sample = JSON.stringify({
      login: "arcxvlrt",
      copilot_plan: "individual",
      quota_reset_date_utc: "2027-01-01T00:00:00.000Z",
      quota_snapshots: {
        chat: { unlimited: true, percent_remaining: 100 },
        completions: { unlimited: true, percent_remaining: 100 },
        premium_interactions: {
          unlimited: false,
          percent_remaining: 75.5,
          remaining: 151,
          entitlement: 200,
        },
      },
    });

    const parsed = parseCopilotQuotaJson(sample, "2026-12-02T16:49:20.000Z");
    expect(parsed).toEqual({
      login: "arcxvlrt",
      plan: "individual",
      usageLimits: {
        checkedAt: "2026-12-02T16:49:20.000Z",
        windows: [
          {
            id: "copilot-premium",
            kind: "monthly",
            label: "Premium requests (151/200)",
            usedPercent: 24.5,
            resetsAt: "2027-01-01T00:00:00.000Z",
          },
        ],
      },
    });
  });
});
