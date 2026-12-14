import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import {
  makeStandaloneAntigravityCliUsageProbe,
  parseAntigravityCliUsageJson,
} from "./antigravityCliUsageLimits.ts";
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

    const limits = parseAntigravityCliUsageJson(
      sample,
      "2026-12-02T07:00:00.000Z",
      "antigravity:antigravity_2",
    );
    expect(limits).toBeDefined();
    expect(limits?.credentialFingerprint).toBe("antigravity:antigravity_2");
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

  it.effect("isolates HOME per profile directory and omits profiles without OAuth tokens", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-probe-test-" });
      const profile1 = path.join(root, "profile-1");
      const profile2 = path.join(root, "profile-2");
      const profileUnsigned = path.join(root, "profile-unsigned");
      yield* fs.makeDirectory(path.join(profile1, "antigravity-acp"), { recursive: true });
      yield* fs.makeDirectory(path.join(profile2, "antigravity-acp"), { recursive: true });
      yield* fs.makeDirectory(path.join(profileUnsigned, "antigravity-acp"), { recursive: true });
      yield* fs.writeFileString(
        path.join(profile1, "antigravity-acp", "antigravity-oauth-token"),
        "token-1",
      );
      yield* fs.writeFileString(
        path.join(profile2, "antigravity-acp", "antigravity-oauth-token"),
        "token-2",
      );

      const seenLinks: Array<{ readonly home: string | undefined; readonly target: string }> = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
          const isolatedHomeRaw = command.options.env?.["HOME"];
          const isolatedHome =
            typeof isolatedHomeRaw === "string" ? isolatedHomeRaw : undefined;
          const cliLink = isolatedHome
            ? path.join(isolatedHome, ".gemini", "antigravity-cli")
            : "";
          const resolved = cliLink ? yield* fs.realPath(cliLink) : "";
          seenLinks.push({ home: isolatedHome, target: resolved });
          const remaining = resolved === path.join(profile1, "antigravity-acp") ? 0.25 : 0.99;
          const payload = JSON.stringify({
            status: "SUCCESS",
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
                        remaining_fraction: remaining,
                        reset_time: "2026-12-16T03:21:51Z",
                      },
                    ],
                  },
                ],
              },
            },
          });
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(42),
            stdout: Stream.make(new TextEncoder().encode(payload)),
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );

      const probe = makeStandaloneAntigravityCliUsageProbe({
        spawner,
        environment: { PATH: process.env.PATH ?? "" },
        fileSystem: fs,
        path,
      });

      const first = yield* probe.probe({ instanceId: "antigravity", profileDirectory: profile1 });
      const second = yield* probe.probe({
        instanceId: "antigravity_2",
        profileDirectory: profile2,
      });
      const unsigned = yield* probe.probe({
        instanceId: "antigravity_3",
        profileDirectory: profileUnsigned,
      });

      expect(first?.credentialFingerprint).toBe("antigravity:antigravity");
      expect(first?.windows[0]?.usedPercent).toBe(75);
      expect(second?.credentialFingerprint).toBe("antigravity:antigravity_2");
      expect(second?.windows[0]?.usedPercent).toBe(1);
      expect(unsigned).toBeUndefined();
      expect(seenLinks).toHaveLength(2);
      expect(seenLinks[0]?.target).toBe(yield* fs.realPath(path.join(profile1, "antigravity-acp")));
      expect(seenLinks[1]?.target).toBe(yield* fs.realPath(path.join(profile2, "antigravity-acp")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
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
