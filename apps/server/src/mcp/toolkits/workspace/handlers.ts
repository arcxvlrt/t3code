import { OrchestratorMcpFailure } from "@t3tools/contracts";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as GitWorkflowService from "../../../git/GitWorkflowService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  invalidRequest,
  operationError,
  parseImageInfo,
  resolveAllowedRoots,
  resolveBaseDirectory,
  resolveExistingPath,
  resolveWritableFilePath,
} from "./pathGuard.ts";
import { WorkspaceImageToolkit, WorkspaceStandardToolkit, type WorkspaceToolkit } from "./tools.ts";

const MAX_READ_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_READ_TEXT_OUTPUT_BYTES = 120 * 1024;
const DEFAULT_READ_LINE_WINDOW = 400;
const DEFAULT_LIST_LIMIT = 200;
const DEFAULT_SEARCH_LIMIT = 100;
const DEFAULT_DIFF_MAX_BYTES = 100_000;
const DEFAULT_EXEC_MAX_BYTES = 100_000;
const DEFAULT_EXEC_TIMEOUT_SECONDS = 60;

const SKIPPED_LIST_DIRS = new Set([".git", "node_modules"]);

const assertSafeGitArg = (label: string, value: string): Effect.Effect<string, OrchestratorMcpFailure> => {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-")) {
    return Effect.fail(invalidRequest(`${label} must be a non-empty ref/name and must not start with '-'.`));
  }
  return Effect.succeed(trimmed);
};

const runGit = Effect.fn("WorkspaceMcp.runGit")(function* (input: {
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly maxOutputBytes?: number;
  readonly allowNonZeroExit?: boolean;
}) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      command: "git",
      args: input.args,
      cwd: input.cwd,
      timeout: "60 seconds",
      maxOutputBytes: input.maxOutputBytes ?? 1_000_000,
      outputMode: "truncate",
      timeoutBehavior: "error",
    })
    .pipe(
      Effect.mapError((error) =>
        operationError(`git ${input.args[0] ?? ""} failed: ${error.message}`),
      ),
    );
  if (!input.allowNonZeroExit && result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
    return yield* operationError(`git ${input.args[0] ?? ""} failed: ${detail}`);
  }
  return result;
});

const resolveWritableCwd = Effect.fn("WorkspaceMcp.resolveWritableCwd")(function* (input: {
  readonly projectId?: typeof ProjectService.ProjectService extends never
    ? never
    : Parameters<typeof resolveBaseDirectory>[0]["projectId"];
  readonly worktreePath?: string | undefined;
  readonly cwd?: string | undefined;
}) {
  const { writableRoots } = yield* resolveAllowedRoots();
  const { baseDir } = yield* resolveBaseDirectory({
    projectId: input.projectId,
    worktreePath: input.worktreePath,
    cwd: input.cwd,
    allowedRoots: writableRoots,
  });
  if (baseDir === undefined) {
    return yield* invalidRequest(
      "Pass `projectId`, `worktreePath`, or an absolute `cwd` inside a registered project or /tmp.",
    );
  }
  return { cwd: baseDir, writableRoots };
});

const parseGitStatusPorcelainV2 = (raw: string) => {
  let branch: string | null = null;
  let headOid: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  const conflicted: string[] = [];

  for (const line of raw.split(/\r?\n/u)) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      const value = line.slice("# branch.head ".length).trim();
      branch = value === "(detached)" ? null : value;
      continue;
    }
    if (line.startsWith("# branch.oid ")) {
      const value = line.slice("# branch.oid ".length).trim();
      headOid = value === "(initial)" ? null : value;
      continue;
    }
    if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length).trim() || null;
      continue;
    }
    if (line.startsWith("# branch.ab ")) {
      const match = /\+(\d+)\s+-(\d+)/u.exec(line);
      if (match) {
        ahead = Number(match[1]);
        behind = Number(match[2]);
      }
      continue;
    }
    if (line.startsWith("? ")) {
      untracked.push(line.slice(2));
      continue;
    }
    if (line.startsWith("u ")) {
      const parts = line.split(" ");
      conflicted.push(parts.slice(10).join(" "));
      continue;
    }
    if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const parts = line.split(" ");
      const xy = parts[1] ?? "..";
      const filePath = line.startsWith("2 ")
        ? parts.slice(9).join(" ").split("\t")[0] ?? ""
        : parts.slice(8).join(" ");
      if (xy[0] && xy[0] !== ".") staged.push(`${xy[0]} ${filePath}`);
      if (xy[1] && xy[1] !== ".") unstaged.push(`${xy[1]} ${filePath}`);
    }
  }

  return {
    branch,
    headOid,
    upstream,
    ahead,
    behind,
    clean:
      staged.length === 0 &&
      unstaged.length === 0 &&
      untracked.length === 0 &&
      conflicted.length === 0,
    staged,
    unstaged,
    untracked,
    conflicted,
  };
};

const handlers = {
  fs_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { writableRoots } = yield* resolveAllowedRoots();
      const { baseDir, scopedRoots } = yield* resolveBaseDirectory({
        projectId: input.projectId,
        worktreePath: input.worktreePath,
        allowedRoots: writableRoots,
      });
      const root = yield* resolveExistingPath({
        targetPath: input.path,
        baseDir,
        allowedRoots: scopedRoots,
      });

      const rootInfo = yield* fileSystem
        .stat(root)
        .pipe(Effect.mapError((cause) => invalidRequest(`Cannot stat '${root}': ${cause.message}`)));
      if (rootInfo.type !== "Directory") {
        return yield* invalidRequest(`'${root}' is not a directory.`);
      }

      const maxDepth = input.depth ?? 1;
      const includeHidden = input.includeHidden ?? true;
      const limit = input.limit ?? DEFAULT_LIST_LIMIT;

      const entries: Array<{
        path: string;
        name: string;
        kind: "file" | "directory" | "symlink" | "other";
        sizeBytes?: number;
      }> = [];
      let truncated = false;

      const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 1 }];
      while (queue.length > 0 && !truncated) {
        const current = queue.shift()!;
        const names = yield* fileSystem
          .readDirectory(current.dir)
          .pipe(
            Effect.mapError((cause) =>
              operationError(`Failed to read directory '${current.dir}': ${cause.message}`),
            ),
          );
        const sorted = [...names].sort((a, b) => a.localeCompare(b));
        for (const name of sorted) {
          if (name === ".git") continue;
          if (!includeHidden && name.startsWith(".")) continue;
          if (entries.length >= limit) {
            truncated = true;
            break;
          }
          const full = path.join(current.dir, name);
          const rel = path.relative(root, full);
          const statOpt = yield* fileSystem.stat(full).pipe(Effect.option);
          const kind = Option.match(statOpt, {
            onNone: () => "other" as const,
            onSome: (info) =>
              info.type === "Directory"
                ? ("directory" as const)
                : info.type === "File"
                  ? ("file" as const)
                  : info.type === "SymbolicLink"
                    ? ("symlink" as const)
                    : ("other" as const),
          });
          const sizeBytes =
            Option.isSome(statOpt) && statOpt.value.type === "File"
              ? Number(statOpt.value.size)
              : undefined;
          entries.push({
            path: rel,
            name,
            kind,
            ...(sizeBytes === undefined ? {} : { sizeBytes }),
          });
          if (kind === "directory" && current.depth < maxDepth && !SKIPPED_LIST_DIRS.has(name)) {
            queue.push({ dir: full, depth: current.depth + 1 });
          }
        }
      }

      return { root, entries, truncated };
    }),
  ),

  fs_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { writableRoots } = yield* resolveAllowedRoots();
      const { baseDir, scopedRoots } = yield* resolveBaseDirectory({
        projectId: input.projectId,
        worktreePath: input.worktreePath,
        allowedRoots: writableRoots,
      });
      const resolved = yield* resolveExistingPath({
        targetPath: input.path,
        baseDir,
        allowedRoots: scopedRoots,
      });

      const info = yield* fileSystem
        .stat(resolved)
        .pipe(
          Effect.mapError((cause) => invalidRequest(`Cannot stat '${resolved}': ${cause.message}`)),
        );
      if (info.type !== "File") {
        return yield* invalidRequest(`'${resolved}' is not a regular file.`);
      }
      if (Number(info.size) > MAX_READ_TEXT_FILE_BYTES) {
        return yield* invalidRequest(
          `File '${resolved}' is ${Number(info.size)} bytes (exceeds ${MAX_READ_TEXT_FILE_BYTES} byte limit).`,
        );
      }

      const rawBytes = yield* fileSystem
        .readFile(resolved)
        .pipe(
          Effect.mapError((cause) => operationError(`Failed to read '${resolved}': ${cause.message}`)),
        );
      if (rawBytes.includes(0)) {
        return yield* invalidRequest(
          `File '${resolved}' appears to be binary. Use read_image for images.`,
        );
      }

      const text = new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
      const lines = text.split(/\r?\n/u);
      const totalLines = lines.length;
      const startLine = Math.min(input.startLine ?? 1, Math.max(1, totalLines));
      const requestedEnd = input.endLine ?? startLine + DEFAULT_READ_LINE_WINDOW - 1;
      const endLine = Math.min(totalLines, Math.max(startLine, requestedEnd));

      const selected: string[] = [];
      let usedBytes = 0;
      let actualEnd = startLine - 1;
      let truncated = endLine < totalLines;
      for (let lineNo = startLine; lineNo <= endLine; lineNo++) {
        const line = lines[lineNo - 1] ?? "";
        const lineBytes = Buffer.byteLength(line, "utf8") + 1;
        if (selected.length > 0 && usedBytes + lineBytes > MAX_READ_TEXT_OUTPUT_BYTES) {
          truncated = true;
          break;
        }
        selected.push(line);
        usedBytes += lineBytes;
        actualEnd = lineNo;
      }

      return {
        path: resolved,
        totalLines,
        startLine,
        endLine: Math.max(startLine, actualEnd),
        truncated,
        content: selected.join("\n"),
      };
    }),
  ),

  fs_write: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { writableRoots } = yield* resolveAllowedRoots();
      const { baseDir, scopedRoots } = yield* resolveBaseDirectory({
        projectId: input.projectId,
        worktreePath: input.worktreePath,
        allowedRoots: writableRoots,
      });
      const resolved = yield* resolveWritableFilePath({
        targetPath: input.path,
        baseDir,
        writableRoots: scopedRoots,
      });

      const existed = yield* fileSystem.exists(resolved).pipe(Effect.orElseSucceed(() => false));
      if (input.createParents !== false) {
        yield* fileSystem
          .makeDirectory(path.dirname(resolved), { recursive: true })
          .pipe(
            Effect.mapError((cause) =>
              operationError(`Failed to create parent directory: ${cause.message}`),
            ),
          );
      }

      yield* fileSystem
        .writeFileString(resolved, input.content)
        .pipe(
          Effect.mapError((cause) => operationError(`Failed to write '${resolved}': ${cause.message}`)),
        );

      return {
        path: resolved,
        bytesWritten: Buffer.byteLength(input.content, "utf8"),
        created: !existed,
      };
    }),
  ),

  fs_patch: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { writableRoots } = yield* resolveAllowedRoots();
      const { baseDir, scopedRoots } = yield* resolveBaseDirectory({
        projectId: input.projectId,
        worktreePath: input.worktreePath,
        allowedRoots: writableRoots,
      });
      const resolved = yield* resolveWritableFilePath({
        targetPath: input.path,
        baseDir,
        writableRoots: scopedRoots,
      });

      const edits =
        input.edits !== undefined
          ? input.edits
          : input.target !== undefined && input.replacement !== undefined
            ? [{ target: input.target, replacement: input.replacement, replaceAll: input.replaceAll }]
            : undefined;
      if (edits === undefined || edits.length === 0) {
        return yield* invalidRequest("Pass either `target` + `replacement` or non-empty `edits`.");
      }

      const info = yield* fileSystem
        .stat(resolved)
        .pipe(
          Effect.mapError((cause) => invalidRequest(`Target file '${resolved}' cannot be read: ${cause.message}`)),
        );
      if (info.type !== "File") {
        return yield* invalidRequest(`'${resolved}' is not a regular file.`);
      }

      let nextContent = yield* fileSystem
        .readFileString(resolved)
        .pipe(
          Effect.mapError((cause) => operationError(`Failed to read '${resolved}': ${cause.message}`)),
        );

      let appliedEdits = 0;
      for (let idx = 0; idx < edits.length; idx++) {
        const edit = edits[idx]!;
        if (edit.target.length === 0) {
          return yield* invalidRequest(`Edit #${idx + 1} has an empty target.`);
        }
        const firstIndex = nextContent.indexOf(edit.target);
        if (firstIndex === -1) {
          return yield* invalidRequest(`Edit #${idx + 1} target text was not found in '${resolved}'.`);
        }
        if (edit.replaceAll === true) {
          const parts = nextContent.split(edit.target);
          appliedEdits += parts.length - 1;
          nextContent = parts.join(edit.replacement);
        } else {
          const secondIndex = nextContent.indexOf(edit.target, firstIndex + edit.target.length);
          if (secondIndex !== -1) {
            return yield* invalidRequest(
              `Edit #${idx + 1} target matched multiple occurrences in '${resolved}'. Add surrounding context or set replaceAll=true.`,
            );
          }
          nextContent =
            nextContent.slice(0, firstIndex) +
            edit.replacement +
            nextContent.slice(firstIndex + edit.target.length);
          appliedEdits += 1;
        }
      }

      yield* fileSystem
        .writeFileString(resolved, nextContent)
        .pipe(
          Effect.mapError((cause) => operationError(`Failed to write '${resolved}': ${cause.message}`)),
        );

      return {
        path: resolved,
        appliedEdits,
        bytesWritten: Buffer.byteLength(nextContent, "utf8"),
      };
    }),
  ),

  fs_search: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const runner = yield* ProcessRunner.ProcessRunner;
      const { writableRoots } = yield* resolveAllowedRoots();
      const { baseDir, scopedRoots } = yield* resolveBaseDirectory({
        projectId: input.projectId,
        worktreePath: input.worktreePath,
        allowedRoots: writableRoots,
      });
      const root = yield* resolveExistingPath({
        targetPath: input.path,
        baseDir,
        allowedRoots: scopedRoots,
      });

      const mode = input.mode ?? "content";
      const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
      const args: string[] = [];

      if (mode === "files") {
        args.push("--files", "--hidden", "--glob", "!.git/**");
        if (input.glob) args.push("--glob", input.glob);
        args.push(".");
        const result = yield* runner
          .run({
            command: "rg",
            args,
            cwd: root,
            timeout: "30 seconds",
            maxOutputBytes: 2_000_000,
            outputMode: "truncate",
            timeoutBehavior: "error",
          })
          .pipe(Effect.mapError((error) => operationError(`Search failed: ${error.message}`)));
        if (result.code !== 0 && result.code !== 1) {
          return yield* operationError(`rg failed: ${result.stderr.trim()}`);
        }
        const needle = input.caseSensitive ? input.query : input.query.toLowerCase();
        const regex = input.isRegex
          ? new RegExp(input.query, input.caseSensitive ? "u" : "iu")
          : undefined;
        const matches: Array<{ path: string }> = [];
        let truncated = false;
        for (const line of result.stdout.split(/\r?\n/u)) {
          if (!line) continue;
          const cleanPath = line.startsWith("./") ? line.slice(2) : line;
          const matched = regex
            ? regex.test(cleanPath)
            : (input.caseSensitive ? cleanPath : cleanPath.toLowerCase()).includes(needle);
          if (!matched) continue;
          if (matches.length >= limit) {
            truncated = true;
            break;
          }
          matches.push({ path: cleanPath });
        }
        return { root, mode, matches, truncated };
      }

      args.push(
        "--line-number",
        "--no-heading",
        "--with-filename",
        "--color",
        "never",
        "--hidden",
        "--glob",
        "!.git/**",
      );
      if (!input.isRegex) args.push("--fixed-strings");
      if (!input.caseSensitive) args.push("--ignore-case");
      if (input.glob) args.push("--glob", input.glob);
      args.push("-e", input.query, ".");

      const result = yield* runner
        .run({
          command: "rg",
          args,
          cwd: root,
          timeout: "30 seconds",
          maxOutputBytes: 2_000_000,
          outputMode: "truncate",
          timeoutBehavior: "error",
        })
        .pipe(Effect.mapError((error) => operationError(`Search failed: ${error.message}`)));
      if (result.code !== 0 && result.code !== 1) {
        return yield* operationError(`rg failed: ${result.stderr.trim()}`);
      }

      const matches: Array<{ path: string; line?: number; text?: string }> = [];
      let truncated = result.stdoutTruncated;
      for (const rawLine of result.stdout.split(/\r?\n/u)) {
        if (!rawLine) continue;
        const firstColon = rawLine.indexOf(":");
        const secondColon = firstColon === -1 ? -1 : rawLine.indexOf(":", firstColon + 1);
        if (firstColon === -1 || secondColon === -1) continue;
        const file = rawLine.slice(0, firstColon);
        const lineNum = Number(rawLine.slice(firstColon + 1, secondColon));
        const text = rawLine.slice(secondColon + 1);
        if (!Number.isInteger(lineNum)) continue;
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        const rel = file.startsWith("./") ? file.slice(2) : path.relative(root, path.resolve(root, file));
        matches.push({
          path: rel,
          line: lineNum,
          text: text.length > 500 ? `${text.slice(0, 500)}…` : text,
        });
      }

      return { root, mode, matches, truncated };
    }),
  ),

  worktree_create: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const { writableRoots } = yield* resolveAllowedRoots();

      const projectOpt = yield* projects
        .getById(input.projectId)
        .pipe(Effect.mapError((cause) => operationError(`Failed to load project: ${cause.message}`)));
      if (Option.isNone(projectOpt)) {
        return yield* invalidRequest(`Project '${input.projectId}' was not found.`);
      }
      const cwd = projectOpt.value.workspaceRoot;
      const branch = yield* assertSafeGitArg("branch", input.branch);
      const customPath =
        input.path === undefined
          ? null
          : yield* resolveWritableFilePath({
              targetPath: input.path,
              baseDir: cwd,
              writableRoots,
            });

      const worktreeCreationSettings = yield* serverSettings.getSettings.pipe(
        Effect.map((settings) => ({
          worktreesDirectory: settings.worktreesDirectory,
        })),
        Effect.orElseSucceed(() => ({ worktreesDirectory: "" })),
      );

      if (input.existingBranch === true) {
        const created = yield* gitWorkflow
          .createWorktree(
            {
              cwd,
              refName: branch,
              path: customPath,
            },
            { worktreesDirectory: worktreeCreationSettings.worktreesDirectory },
          )
          .pipe(Effect.mapError((cause) => operationError(`Failed to create worktree: ${cause.message}`)));
        return {
          projectId: input.projectId,
          worktreePath: created.worktree.path,
          branch: created.worktree.refName,
          baseRef: null,
        };
      }

      let baseRef = input.baseRef ? yield* assertSafeGitArg("baseRef", input.baseRef) : undefined;
      if (input.startFromOrigin === true) {
        const remoteName = yield* gitWorkflow
          .resolvePrimaryRemoteName(cwd)
          .pipe(Effect.orElseSucceed(() => "origin"));
        const defaultBranch =
          baseRef ??
          (yield* gitWorkflow
            .resolveDefaultBranchName(cwd, remoteName)
            .pipe(Effect.orElseSucceed(() => null))) ??
          "HEAD";
        const fetched = yield* gitWorkflow
          .fetchWorktreeBaseCommit({
            cwd,
            refName: defaultBranch,
          })
          .pipe(Effect.mapError((cause) => operationError(`Failed to fetch origin base: ${cause.message}`)));
        if (fetched !== null) {
          baseRef = fetched.remoteRefName;
        }
      }
      if (baseRef === undefined) {
        baseRef =
          (yield* gitWorkflow.currentBranch(cwd).pipe(Effect.orElseSucceed(() => null))) ?? "HEAD";
      }

      const created = yield* gitWorkflow
        .createWorktree(
          {
            cwd,
            refName: baseRef,
            newRefName: branch,
            baseRefName: baseRef,
            path: customPath,
          },
          { worktreesDirectory: worktreeCreationSettings.worktreesDirectory },
        )
        .pipe(Effect.mapError((cause) => operationError(`Failed to create worktree: ${cause.message}`)));

      return {
        projectId: input.projectId,
        worktreePath: created.worktree.path,
        branch: created.worktree.refName,
        baseRef,
      };
    }),
  ),

  git_status: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { cwd } = yield* resolveWritableCwd(input);
      const result = yield* runGit({
        cwd,
        args: ["status", "--porcelain=v2", "--branch", "-uall"],
      });
      return {
        cwd,
        ...parseGitStatusPorcelainV2(result.stdout),
        raw: result.stdout,
      };
    }),
  ),

  git_diff: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const { cwd } = yield* resolveWritableCwd(input);
      const maxBytes = input.maxBytes ?? DEFAULT_DIFF_MAX_BYTES;
      const args = ["diff"];
      if (input.staged === true) args.push("--staged");
      if (input.statOnly === true) args.push("--stat");
      if (input.contextLines !== undefined) args.push(`-U${input.contextLines}`);
      if (input.baseRef !== undefined) {
        args.push(yield* assertSafeGitArg("baseRef", input.baseRef));
      }
      if (input.paths !== undefined && input.paths.length > 0) {
        args.push("--", ...input.paths);
      }
      const result = yield* runGit({
        cwd,
        args,
        maxOutputBytes: maxBytes,
      });
      return {
        cwd,
        diff: result.stdout,
        truncated: result.stdoutTruncated,
      };
    }),
  ),

  git_commit: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const { cwd } = yield* resolveWritableCwd(input);
      const message = input.message.trim();
      if (message.length === 0) {
        return yield* invalidRequest("Commit message must not be empty.");
      }

      if (input.all === true) {
        yield* runGit({ cwd, args: ["add", "-A"] });
      } else if (input.paths !== undefined && input.paths.length > 0) {
        yield* runGit({ cwd, args: ["add", "--", ...input.paths] });
      }

      const commitResult = yield* runGit({
        cwd,
        args: ["commit", "-m", message],
      });
      const shaResult = yield* runGit({
        cwd,
        args: ["rev-parse", "HEAD"],
      });
      const branchResult = yield* runGit({
        cwd,
        args: ["symbolic-ref", "--short", "HEAD"],
        allowNonZeroExit: true,
      });

      return {
        cwd,
        commitSha: shaResult.stdout.trim(),
        branch: branchResult.code === 0 ? branchResult.stdout.trim() || null : null,
        summary: commitResult.stdout.trim() || commitResult.stderr.trim(),
      };
    }),
  ),

  git_push: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const { cwd } = yield* resolveWritableCwd(input);
      const remote = yield* assertSafeGitArg("remote", input.remote ?? "origin");
      let branch = input.branch ? yield* assertSafeGitArg("branch", input.branch) : undefined;
      if (branch === undefined) {
        const current = yield* runGit({
          cwd,
          args: ["symbolic-ref", "--short", "HEAD"],
        });
        branch = current.stdout.trim();
        if (branch.length === 0) {
          return yield* invalidRequest("Detached HEAD: pass `branch` explicitly.");
        }
      }

      const args = ["push"];
      if (input.setUpstream !== false) args.push("-u");
      if (input.forceWithLease === true) args.push("--force-with-lease");
      args.push(remote, branch);

      const result = yield* runGit({ cwd, args });
      const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n");
      return {
        cwd,
        remote,
        branch,
        output,
      };
    }),
  ),

  exec_command: McpToolAccess.writesWithCapability((input) =>
    Effect.gen(function* () {
      const { cwd } = yield* resolveWritableCwd(input);
      const runner = yield* ProcessRunner.ProcessRunner;
      const timeoutSeconds = input.timeoutSeconds ?? DEFAULT_EXEC_TIMEOUT_SECONDS;
      const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_EXEC_MAX_BYTES;

      const result = yield* runner
        .run({
          command: "bash",
          args: ["-lc", input.command],
          cwd,
          timeout: `${timeoutSeconds} seconds`,
          maxOutputBytes,
          outputMode: "truncate",
          timeoutBehavior: "timedOutResult",
        })
        .pipe(Effect.mapError((error) => operationError(`Failed to run command: ${error.message}`)));

      return {
        cwd,
        exitCode: result.code === null ? null : Number(result.code),
        timedOut: result.timedOut,
        stdout: result.stdout,
        stderr: result.stderr,
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated,
      };
    }),
  ),

  read_image: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const { imageReadRoots } = yield* resolveAllowedRoots();
      const { baseDir, scopedRoots } = yield* resolveBaseDirectory({
        projectId: input.projectId,
        worktreePath: input.worktreePath,
        allowedRoots: imageReadRoots,
      });
      const resolved = yield* resolveExistingPath({
        targetPath: input.path,
        baseDir,
        allowedRoots: scopedRoots,
      });

      const info = yield* fileSystem
        .stat(resolved)
        .pipe(
          Effect.mapError((cause) => invalidRequest(`Cannot stat '${resolved}': ${cause.message}`)),
        );
      if (info.type !== "File") {
        return yield* invalidRequest(`'${resolved}' is not a regular file.`);
      }

      const rawBytes = yield* fileSystem
        .readFile(resolved)
        .pipe(
          Effect.mapError((cause) => operationError(`Failed to read '${resolved}': ${cause.message}`)),
        );
      const parsed = parseImageInfo(rawBytes);
      if (parsed === undefined) {
        return yield* invalidRequest(
          `Unsupported or unrecognized image format at '${resolved}'. Supported: PNG, JPEG, WebP, GIF.`,
        );
      }

      const base64 = Buffer.from(rawBytes).toString("base64");
      if (base64.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH) {
        return yield* invalidRequest(
          `Image '${resolved}' (${rawBytes.byteLength} bytes) exceeds MCP image payload limit.`,
        );
      }

      return {
        path: resolved,
        mimeType: parsed.mimeType,
        bytes: rawBytes.byteLength,
        width: parsed.width,
        height: parsed.height,
        screenshot: {
          mimeType: parsed.mimeType,
          data: base64,
          width: parsed.width,
          height: parsed.height,
        },
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof WorkspaceToolkit.tools>;

export const layerStandard = McpToolAccess.toLayer(WorkspaceStandardToolkit, {
  fs_list: handlers.fs_list,
  fs_read: handlers.fs_read,
  fs_write: handlers.fs_write,
  fs_patch: handlers.fs_patch,
  fs_search: handlers.fs_search,
  worktree_create: handlers.worktree_create,
  git_status: handlers.git_status,
  git_diff: handlers.git_diff,
  git_commit: handlers.git_commit,
  git_push: handlers.git_push,
  exec_command: handlers.exec_command,
});

export const layerImage = McpToolAccess.toLayer(WorkspaceImageToolkit, {
  read_image: handlers.read_image,
});
