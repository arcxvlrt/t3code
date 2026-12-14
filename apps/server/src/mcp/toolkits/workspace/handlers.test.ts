import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, type Project as ProjectRecord } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

// Valid 1x1 transparent PNG (67 bytes).
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "gemini-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "gemini-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const outsideScope = (
  access: "read-only" | "full-access" = "full-access",
  linked = false,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-test"),
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
  requestNamespace: "client:test",
  thread: undefined,
  client: {
    sessionId: "session-test",
    label: "Gemini",
    access,
    linked,
  },
});

const makeTestLayer = (input: {
  readonly project: ProjectRecord;
  readonly baseDir: string;
  readonly worktrees?: ReadonlyArray<string>;
  readonly createdWorktrees?: Array<unknown>;
}) =>
  McpHttpServer.layerWorkspaceToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), input.baseDir),
        ServerSettings.layerTest(),
        ProcessRunner.layer,
        Layer.mock(ProjectService.ProjectService)({
          snapshot: Effect.succeed({
            projects: [input.project],
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
          getById: (id) =>
            Effect.succeed(id === input.project.id ? Option.some(input.project) : Option.none()),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          listWorktreePaths: () => Effect.succeed([...(input.worktrees ?? [])]),
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          currentBranch: () => Effect.succeed("main"),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
          fetchWorktreeBaseCommit: () =>
            Effect.succeed({ commitSha: "abc123", remoteRefName: "origin/main" }),
          createWorktree: (createInput) => {
            input.createdWorktrees?.push(createInput);
            const branch = createInput.newRefName ?? createInput.refName;
            return Effect.succeed({
              worktree: {
                path: createInput.path ?? `${input.project.workspaceRoot}/.worktrees/${branch}`,
                refName: branch,
              },
            } as unknown as Effect.Success<
              ReturnType<GitWorkflowService.GitWorkflowService["Service"]["createWorktree"]>
            >);
          },
        }),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const makeProjectRecord = (id: string, workspaceRoot: string): ProjectRecord => ({
  id: ProjectId.make(id),
  title: "Test Project",
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  trackedFolders: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
});

const callWorkspaceTool = (
  name: string,
  args: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = outsideScope("full-access"),
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const toolJson = (result: McpSchema.CallToolResult): Record<string, unknown> => {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as Record<string, unknown>;
  }
  const textBlock = result.content.find((part) => part.type === "text");
  return textBlock && "text" in textBlock ? (JSON.parse(textBlock.text) as Record<string, unknown>) : {};
};

it.effect("enforces read-only access, path boundaries, and supports fs/git/exec/read_image", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sandbox = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workspace-mcp-" });
    const repoRoot = path.join(sandbox, "repo");
    const baseDir = path.join(sandbox, "t3home");
    const userdataDir = path.join(baseDir, "userdata");
    const outsideFile = path.join(sandbox, "secret.txt");

    yield* fileSystem.makeDirectory(repoRoot, { recursive: true });
    yield* fileSystem.makeDirectory(userdataDir, { recursive: true });
    yield* fileSystem.writeFileString(outsideFile, "do-not-read");
    yield* fileSystem.writeFile(
      path.join(userdataDir, "shot.png"),
      Buffer.from(TINY_PNG_BASE64, "base64"),
    );

    const project = makeProjectRecord("project:test", repoRoot);
    const createdWorktrees: unknown[] = [];
    const layer = makeTestLayer({ project, baseDir, createdWorktrees });

    yield* Effect.gen(function* () {
      // Initialize real git repo inside repoRoot via exec_command.
      const initRes = yield* callWorkspaceTool("exec_command", {
        projectId: project.id,
        command:
          "git init -b main && git config user.email test@example.com && git config user.name Test",
      });
      expect(initRes.isError).toBe(false);
      expect(toolJson(initRes).exitCode).toBe(0);

      // Write, list, read, patch, search inside project.
      const writeRes = yield* callWorkspaceTool("fs_write", {
        projectId: project.id,
        path: "src/hello.ts",
        content: "export const greeting = 'hello';\nexport const count = 1;\n",
      });
      expect(writeRes.isError).toBe(false);
      expect(toolJson(writeRes)).toMatchObject({ created: true });

      const patchRes = yield* callWorkspaceTool("fs_patch", {
        projectId: project.id,
        path: "src/hello.ts",
        target: "greeting = 'hello'",
        replacement: "greeting = 'world'",
      });
      expect(patchRes.isError).toBe(false);
      expect(toolJson(patchRes)).toMatchObject({ appliedEdits: 1 });

      const readRes = yield* callWorkspaceTool("fs_read", {
        projectId: project.id,
        path: "src/hello.ts",
        startLine: 1,
        endLine: 2,
      });
      expect(readRes.isError).toBe(false);
      expect(toolJson(readRes).content).toContain("greeting = 'world'");

      const listRes = yield* callWorkspaceTool("fs_list", {
        projectId: project.id,
        depth: 2,
      });
      expect(listRes.isError).toBe(false);
      expect(toolJson(listRes).entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "src", kind: "directory" }),
          expect.objectContaining({ path: "src/hello.ts", kind: "file" }),
        ]),
      );

      const searchRes = yield* callWorkspaceTool("fs_search", {
        projectId: project.id,
        query: "greeting",
      });
      expect(searchRes.isError).toBe(false);
      expect(toolJson(searchRes).matches).toEqual(
        expect.arrayContaining([expect.objectContaining({ path: "src/hello.ts", line: 1 })]),
      );

      // Git status -> commit -> diff -> status clean.
      const statusBefore = yield* callWorkspaceTool("git_status", { projectId: project.id });
      expect(statusBefore.isError).toBe(false);
      expect(toolJson(statusBefore)).toMatchObject({
        branch: "main",
        clean: false,
        untracked: ["src/hello.ts"],
      });

      const commitRes = yield* callWorkspaceTool("git_commit", {
        projectId: project.id,
        all: true,
        message: "feat: add hello",
      });
      expect(commitRes.isError).toBe(false);
      expect(typeof toolJson(commitRes).commitSha).toBe("string");

      const statusAfter = yield* callWorkspaceTool("git_status", { projectId: project.id });
      expect(toolJson(statusAfter)).toMatchObject({ clean: true });

      // Modify tracked file and verify git_diff.
      const patchForDiff = yield* callWorkspaceTool("fs_patch", {
        projectId: project.id,
        path: "src/hello.ts",
        target: "count = 1",
        replacement: "count = 2",
      });
      expect(patchForDiff.isError).toBe(false);

      const diffRes = yield* callWorkspaceTool("git_diff", {
        projectId: project.id,
        paths: ["src/hello.ts"],
      });
      expect(diffRes.isError).toBe(false);
      expect(toolJson(diffRes).diff).toContain("-export const count = 1;");
      expect(toolJson(diffRes).diff).toContain("+export const count = 2;");

      // Option-like branch names are rejected on git_push.
      const badPush = yield* callWorkspaceTool("git_push", {
        projectId: project.id,
        branch: "--upload-pack=evil",
      });
      expect(badPush.isError).toBe(true);

      // Worktree create delegates to GitWorkflowService cleanly.
      const wtRes = yield* callWorkspaceTool("worktree_create", {
        projectId: project.id,
        branch: "feat/gemini-task",
        startFromOrigin: true,
      });
      expect(wtRes.isError).toBe(false);
      expect(toolJson(wtRes)).toMatchObject({
        branch: "feat/gemini-task",
        baseRef: "origin/main",
      });
      expect(createdWorktrees).toHaveLength(1);

      // Security: outside path read/write and .git/userdata writes are blocked.
      const outsideRead = yield* callWorkspaceTool("fs_read", {
        path: "/etc/hosts",
      });
      expect(outsideRead.isError).toBe(true);

      const traversalWrite = yield* callWorkspaceTool("fs_write", {
        projectId: project.id,
        path: "../escaped.txt",
        content: "nope",
      });
      expect(traversalWrite.isError).toBe(true);

      const gitDirWrite = yield* callWorkspaceTool("fs_write", {
        projectId: project.id,
        path: ".git/hooks/pre-commit",
        content: "nope",
      });
      expect(gitDirWrite.isError).toBe(true);

      const userdataWrite = yield* callWorkspaceTool("fs_write", {
        path: path.join(NodeOS.homedir(), ".t3", "userdata", "__mcp_test_blocked__.txt"),
        content: "nope",
      });
      expect(userdataWrite.isError).toBe(true);

      // Read-only client can read/list/read_image but cannot write/commit/exec.
      const readOnlyWrite = yield* callWorkspaceTool(
        "fs_write",
        { projectId: project.id, path: "ro.txt", content: "x" },
        outsideScope("read-only"),
      );
      expect(readOnlyWrite.isError).toBe(true);

      const readOnlyExec = yield* callWorkspaceTool(
        "exec_command",
        { projectId: project.id, command: "echo hi" },
        outsideScope("read-only"),
      );
      expect(readOnlyExec.isError).toBe(true);

      // read_image succeeds on userdata PNG and returns MCP image content block.
      const imgRes = yield* callWorkspaceTool(
        "read_image",
        { path: path.join(userdataDir, "shot.png") },
        outsideScope("read-only"),
      );
      expect(imgRes.isError).toBe(false);
      expect(imgRes.structuredContent).toMatchObject({
        mimeType: "image/png",
        width: 1,
        height: 1,
      });
      expect(imgRes.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "image", mimeType: "image/png" }),
        ]),
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);
