import { OrchestratorMcpFailure, ProjectId } from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const baseDependencies = [
  McpInvocationContext.McpInvocationContext,
  FileSystem.FileSystem,
  Path.Path,
  ProjectService.ProjectService,
  GitVcsDriver.GitVcsDriver,
  ServerConfig.ServerConfig,
];

const writeDependencies = [
  ...baseDependencies,
  ThreadManagementService.ThreadManagementService,
];

const standardFailure = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
};

const FsListEntry = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["file", "directory", "symlink", "other"]),
  sizeBytes: Schema.optional(Schema.Int),
});

const FsListTool = Tool.make("fs_list", {
  ...standardFailure,
  description:
    "List files and directories inside a registered project, worktree, or /tmp. Pass `projectId` (optionally with `worktreePath`) or an absolute `path`.",
  parameters: Schema.Struct({
    path: Schema.optional(
      Schema.String.annotate({
        description: "Relative path under project/worktree, or absolute path inside allowed roots.",
      }),
    ),
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    depth: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(5)).annotate({
        description: "Traversal depth (1..5). Defaults to 1.",
      }),
    ),
    includeHidden: Schema.optional(
      Schema.Boolean.annotate({ description: "Include dotfiles (default true; .git is skipped)." }),
    ),
    limit: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000)).annotate(
        { description: "Maximum entries returned (default 200, max 1000)." },
      ),
    ),
  }),
  success: Schema.Struct({
    root: Schema.String,
    entries: Schema.Array(FsListEntry),
    truncated: Schema.Boolean,
  }),
  dependencies: baseDependencies,
})
  .annotate(Tool.Title, "List workspace files")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const FsReadTool = Tool.make("fs_read", {
  ...standardFailure,
  description:
    "Read a UTF-8 text file inside a registered project, worktree, or /tmp with optional 1-based line range.",
  parameters: Schema.Struct({
    path: Schema.String.annotate({
      description: "File path (relative to project/worktree, or absolute inside allowed roots).",
    }),
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    startLine: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: "1-based start line (default 1).",
      }),
    ),
    endLine: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: "1-based inclusive end line (default startLine + 399).",
      }),
    ),
  }),
  success: Schema.Struct({
    path: Schema.String,
    totalLines: Schema.Int,
    startLine: Schema.Int,
    endLine: Schema.Int,
    truncated: Schema.Boolean,
    content: Schema.String,
  }),
  dependencies: baseDependencies,
})
  .annotate(Tool.Title, "Read workspace file")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const FsWriteTool = Tool.make("fs_write", {
  ...standardFailure,
  description:
    "Create or overwrite a UTF-8 file inside a registered project, worktree, or /tmp. Refuses writes to .git metadata or ~/.t3/userdata.",
  parameters: Schema.Struct({
    path: Schema.String.annotate({
      description: "Target file path (relative to project/worktree, or absolute inside writable roots).",
    }),
    content: Schema.String,
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    createParents: Schema.optional(
      Schema.Boolean.annotate({ description: "Create missing parent directories (default true)." }),
    ),
  }),
  success: Schema.Struct({
    path: Schema.String,
    bytesWritten: Schema.Int,
    created: Schema.Boolean,
  }),
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Write workspace file")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const FsPatchEdit = Schema.Struct({
  target: Schema.String.check(Schema.isMinLength(1)),
  replacement: Schema.String,
  replaceAll: Schema.optional(Schema.Boolean),
});

const FsPatchTool = Tool.make("fs_patch", {
  ...standardFailure,
  description:
    "Apply exact text search-and-replace edit(s) to an existing file inside a registered project, worktree, or /tmp. Pass either `target`+`replacement` or `edits`.",
  parameters: Schema.Struct({
    path: Schema.String,
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    target: Schema.optional(Schema.String),
    replacement: Schema.optional(Schema.String),
    replaceAll: Schema.optional(Schema.Boolean),
    edits: Schema.optional(Schema.Array(FsPatchEdit).check(Schema.isMinLength(1))),
  }),
  success: Schema.Struct({
    path: Schema.String,
    appliedEdits: Schema.Int,
    bytesWritten: Schema.Int,
  }),
  dependencies: writeDependencies,
})
  .annotate(Tool.Title, "Patch workspace file")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const FsSearchMatch = Schema.Struct({
  path: Schema.String,
  line: Schema.optional(Schema.Int),
  text: Schema.optional(Schema.String),
});

const FsSearchTool = Tool.make("fs_search", {
  ...standardFailure,
  description:
    "Search file contents (grep) or file names (files) inside a registered project, worktree, or /tmp.",
  parameters: Schema.Struct({
    query: Schema.String.check(Schema.isMinLength(1)),
    path: Schema.optional(Schema.String),
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    mode: Schema.optional(
      Schema.Literals(["content", "files"]).annotate({
        description: "`content` searches inside files (default); `files` matches relative paths.",
      }),
    ),
    isRegex: Schema.optional(Schema.Boolean),
    caseSensitive: Schema.optional(Schema.Boolean),
    glob: Schema.optional(
      Schema.String.annotate({ description: "Optional rg glob filter, e.g. '*.ts' or '!dist/**'." }),
    ),
    limit: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500)).annotate({
        description: "Maximum matches to return (default 100, max 500).",
      }),
    ),
  }),
  success: Schema.Struct({
    root: Schema.String,
    mode: Schema.Literals(["content", "files"]),
    matches: Schema.Array(FsSearchMatch),
    truncated: Schema.Boolean,
  }),
  dependencies: [...baseDependencies, ProcessRunner.ProcessRunner],
})
  .annotate(Tool.Title, "Search workspace")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const WorktreeCreateTool = Tool.make("worktree_create", {
  ...standardFailure,
  description:
    "Create a git worktree for a registered project without starting an agent thread. By default creates a new branch in T3's managed worktrees directory.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    branch: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "Branch name to create (or existing branch when existingBranch=true).",
    }),
    baseRef: Schema.optional(
      Schema.String.annotate({
        description: "Base branch/tag/commit when creating a new branch (defaults to current branch or HEAD).",
      }),
    ),
    startFromOrigin: Schema.optional(
      Schema.Boolean.annotate({
        description: "Fetch remote and base from origin/<baseRef> (or origin default branch) first.",
      }),
    ),
    existingBranch: Schema.optional(
      Schema.Boolean.annotate({
        description: "Check out an existing branch instead of creating a new branch (default false).",
      }),
    ),
    path: Schema.optional(
      Schema.String.annotate({
        description: "Optional custom worktree path inside writable roots; omit for T3 managed worktrees dir.",
      }),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    worktreePath: Schema.String,
    branch: Schema.String,
    baseRef: Schema.NullOr(Schema.String),
  }),
  dependencies: [
    ...writeDependencies,
    GitWorkflowService.GitWorkflowService,
    ServerSettings.ServerSettingsService,
  ],
})
  .annotate(Tool.Title, "Create git worktree")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const GitStatusTool = Tool.make("git_status", {
  ...standardFailure,
  description: "Show git branch and working tree status for a registered project, worktree, or /tmp repo.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    cwd: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    cwd: Schema.String,
    branch: Schema.NullOr(Schema.String),
    headOid: Schema.NullOr(Schema.String),
    upstream: Schema.NullOr(Schema.String),
    ahead: Schema.Int,
    behind: Schema.Int,
    clean: Schema.Boolean,
    staged: Schema.Array(Schema.String),
    unstaged: Schema.Array(Schema.String),
    untracked: Schema.Array(Schema.String),
    conflicted: Schema.Array(Schema.String),
    raw: Schema.String,
  }),
  dependencies: [...baseDependencies, ProcessRunner.ProcessRunner],
})
  .annotate(Tool.Title, "Get git status")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const GitDiffTool = Tool.make("git_diff", {
  ...standardFailure,
  description: "Read git diff (working tree, staged, or against a baseRef) inside a project, worktree, or /tmp repo.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    cwd: Schema.optional(Schema.String),
    staged: Schema.optional(Schema.Boolean),
    baseRef: Schema.optional(
      Schema.String.annotate({ description: "Compare against baseRef (e.g. origin/main or HEAD~1)." }),
    ),
    paths: Schema.optional(Schema.Array(Schema.String)),
    statOnly: Schema.optional(Schema.Boolean),
    contextLines: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(20)),
    ),
    maxBytes: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1024), Schema.isLessThanOrEqualTo(300_000)),
    ),
  }),
  success: Schema.Struct({
    cwd: Schema.String,
    diff: Schema.String,
    truncated: Schema.Boolean,
  }),
  dependencies: [...baseDependencies, ProcessRunner.ProcessRunner],
})
  .annotate(Tool.Title, "Get git diff")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const GitCommitTool = Tool.make("git_commit", {
  ...standardFailure,
  description: "Stage changes and create a git commit inside a registered project, worktree, or /tmp repo.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    cwd: Schema.optional(Schema.String),
    message: Schema.String.check(Schema.isMinLength(1)),
    paths: Schema.optional(Schema.Array(Schema.String)),
    all: Schema.optional(
      Schema.Boolean.annotate({ description: "Stage all changes (`git add -A`) before committing." }),
    ),
  }),
  success: Schema.Struct({
    cwd: Schema.String,
    commitSha: Schema.String,
    branch: Schema.NullOr(Schema.String),
    summary: Schema.String,
  }),
  dependencies: [...writeDependencies, ProcessRunner.ProcessRunner],
})
  .annotate(Tool.Title, "Commit git changes")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const GitPushTool = Tool.make("git_push", {
  ...standardFailure,
  description: "Push a branch to a remote inside a registered project, worktree, or /tmp repo.",
  parameters: Schema.Struct({
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    cwd: Schema.optional(Schema.String),
    remote: Schema.optional(Schema.String),
    branch: Schema.optional(Schema.String),
    setUpstream: Schema.optional(
      Schema.Boolean.annotate({ description: "Pass `-u` to set upstream tracking (default true)." }),
    ),
    forceWithLease: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    cwd: Schema.String,
    remote: Schema.String,
    branch: Schema.String,
    output: Schema.String,
  }),
  dependencies: [...writeDependencies, ProcessRunner.ProcessRunner],
})
  .annotate(Tool.Title, "Push git branch")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

const ExecCommandTool = Tool.make("exec_command", {
  ...standardFailure,
  description:
    "Execute a shell command (`bash -lc`) directly inside a registered project, worktree, or /tmp without launching an agent thread.",
  parameters: Schema.Struct({
    command: Schema.String.check(Schema.isMinLength(1)),
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
    cwd: Schema.optional(Schema.String),
    timeoutSeconds: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(300)).annotate({
        description: "Command timeout in seconds (1..300, default 60).",
      }),
    ),
    maxOutputBytes: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1024), Schema.isLessThanOrEqualTo(300_000)),
    ),
  }),
  success: Schema.Struct({
    cwd: Schema.String,
    exitCode: Schema.NullOr(Schema.Int),
    timedOut: Schema.Boolean,
    stdout: Schema.String,
    stderr: Schema.String,
    stdoutTruncated: Schema.Boolean,
    stderrTruncated: Schema.Boolean,
  }),
  dependencies: [...writeDependencies, ProcessRunner.ProcessRunner],
})
  .annotate(Tool.Title, "Execute workspace command")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

export const ReadImageTool = Tool.make("read_image", {
  description:
    "Read a PNG, JPEG, WebP, or GIF image from a registered project, worktree, /tmp, or ~/.t3/userdata and return it as MCP image content.",
  parameters: Schema.Struct({
    path: Schema.String.annotate({
      description: "Image file path (relative to project/worktree, or absolute inside allowed read roots).",
    }),
    projectId: Schema.optional(ProjectId),
    worktreePath: Schema.optional(Schema.String),
  }),
  success: Schema.Struct({
    path: Schema.String,
    mimeType: Schema.Literals(["image/png", "image/jpeg", "image/webp", "image/gif"]),
    bytes: Schema.Int,
    width: Schema.Int,
    height: Schema.Int,
    screenshot: Schema.Struct({
      mimeType: Schema.Literals(["image/png", "image/jpeg", "image/webp", "image/gif"]),
      data: Schema.String,
      width: Schema.Int,
      height: Schema.Int,
    }),
  }),
  failure: OrchestratorMcpFailure,
  dependencies: baseDependencies,
})
  .annotate(Tool.Title, "Read image file")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

export const WorkspaceStandardToolkit = Toolkit.make(
  FsListTool,
  FsReadTool,
  FsWriteTool,
  FsPatchTool,
  FsSearchTool,
  WorktreeCreateTool,
  GitStatusTool,
  GitDiffTool,
  GitCommitTool,
  GitPushTool,
  ExecCommandTool,
);

export const WorkspaceImageToolkit = Toolkit.make(ReadImageTool);

export const WorkspaceToolkit = Toolkit.make(
  FsListTool,
  FsReadTool,
  FsWriteTool,
  FsPatchTool,
  FsSearchTool,
  WorktreeCreateTool,
  GitStatusTool,
  GitDiffTool,
  GitCommitTool,
  GitPushTool,
  ExecCommandTool,
  ReadImageTool,
);
