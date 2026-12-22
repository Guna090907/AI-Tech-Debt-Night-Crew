import { join } from "node:path";
import type {
  DebtTask,
  FixBatchResult,
  FixRecord,
  NightCrewConfig
} from "../types.js";
import type { GitService } from "../services/git-service.js";
import type { TirionService } from "../services/tirion-service.js";
import type { ExecutionLog } from "../storage/execution-log.js";
import { createExecutionId, nowIso } from "../utils/ids.js";
import { redactSecrets } from "../utils/security.js";

export function buildFixPrompt(task: DebtTask): string {
  const safeDesc = redactSecrets(task.description);
  const fileList = task.files.join(", ");
  return [
    `Fix technical debt task ${task.taskId} with the smallest, safest targeted edit possible.`,
    `Rule: ${task.rule}`,
    `Severity: ${task.severity} | Risk: ${task.risk}`,
    `Target file(s): ${fileList} (around line ${task.primaryLine})`,
    `Issue: ${safeDesc}`,
    "",
    "Constraints:",
    "- Modify ONLY the target file(s) listed above unless a directly related test must be updated.",
    "- Keep existing public APIs and behavior unchanged.",
    "- Never hardcode or reveal API keys, tokens, or secrets.",
    "- Do not run git push, git merge, or switch to the protected branch.",
    "- Run relevant tests after editing and briefly summarize what changed."
  ].join("\n");
}

export class FixerAgent {
  constructor(
    private readonly config: NightCrewConfig,
    private readonly git: GitService,
    private readonly tirion: TirionService,
    private readonly log?: ExecutionLog
  ) {}

  async fixQueue(
    runId: string,
    tasks: readonly DebtTask[],
    alreadyCompletedTaskIds: readonly string[] = []
  ): Promise<FixBatchResult> {
    const completedSet = new Set(alreadyCompletedTaskIds);
    const eligible = tasks.filter(
      (t) =>
        !t.requiresHumanApproval &&
        t.status === "pending" &&
        !completedSet.has(t.taskId)
    );
    const selected = eligible.slice(0, this.config.maxFixesPerCycle);
    const records: FixRecord[] = [];

    const isGit = this.git.isGitRepository();
    const originalBranch = isGit ? this.git.getCurrentBranch() : this.config.protectedBranch;
    const baseBranch = originalBranch || this.config.protectedBranch;

    const availability = selected.length > 0
      ? await this.tirion.checkAvailable()
      : { available: false, error: "No eligible tasks selected for automated fixing." };

    for (const task of selected) {
      const executionId = createExecutionId("fix");
      const startedAt = nowIso();
      const startMs = Date.now();

      this.log?.record({
        runId,
        executionId,
        agent: "fixer",
        action: "fix.start",
        status: "started",
        taskId: task.taskId,
        message: `Starting fix for ${task.title}`
      });

      if (!availability.available) {
        const record: FixRecord = {
          executionId,
          taskId: task.taskId,
          fingerprint: task.fingerprint,
          status: "unavailable",
          baseBranch,
          modifiedFiles: [],
          attempts: 0,
          startedAt,
          endedAt: nowIso(),
          reason: `Tirion CLI unavailable: ${availability.error ?? "not configured"}`
        };
        records.push(record);
        this.log?.record({
          runId,
          executionId,
          agent: "fixer",
          action: "fix.unavailable",
          status: "warning",
          taskId: task.taskId,
          message: record.reason ?? "Tirion CLI unavailable"
        });
        continue;
      }

      if (!isGit) {
        const record: FixRecord = {
          executionId,
          taskId: task.taskId,
          fingerprint: task.fingerprint,
          status: "skipped",
          baseBranch,
          modifiedFiles: [],
          attempts: 0,
          startedAt,
          endedAt: nowIso(),
          reason: "Target repository is not a Git repository; refusing to edit without isolated branch protection."
        };
        records.push(record);
        this.log?.record({
          runId,
          executionId,
          agent: "fixer",
          action: "fix.skipped",
          status: "skipped",
          taskId: task.taskId,
          message: record.reason ?? "Not a git repository"
        });
        continue;
      }

      const branchName = this.git.buildBranchName(this.config.branchPrefix, runId, task.taskId);
      let workspaceDir = this.git.repoPath;
      let worktreePath: string | undefined;

      try {
        if (this.config.useWorktree) {
          const wt = this.git.createWorktree(
            branchName,
            join(this.config.runsDir, runId, "worktrees"),
            baseBranch
          );
          workspaceDir = wt.worktreePath;
          worktreePath = wt.worktreePath;
        } else {
          this.git.createIsolatedBranch(branchName, baseBranch);
        }

        this.git.assertNotOnProtectedBranch(workspaceDir);

        const prompt = buildFixPrompt(task);
        const tirionRes = await this.tirion.runPrompt({
          prompt,
          workspaceDir,
          timeoutSeconds: this.config.tirionTimeoutSeconds,
          permissionMode: this.config.tirionPermissionMode,
          access: this.config.tirionAccess,
          format: this.config.tirionFormat
        });

        const modifiedFiles = this.git.getChangedFiles(workspaceDir);
        let commitSha: string | undefined;
        let diffSummary: string | undefined;
        let status: FixRecord["status"] = "failed";
        let reason: string | undefined;

        if (tirionRes.ok && modifiedFiles.length > 0) {
          const committed = this.git.commitAllSafe(
            `fix(tech-debt): ${task.rule} (${task.taskId})`,
            workspaceDir
          );
          commitSha = committed.sha;
          const diff = this.git.getDiff(baseBranch, "HEAD", workspaceDir);
          diffSummary = `${diff.filesChanged.length} file(s), +${diff.insertions}/-${diff.deletions}`;
          status = committed.committed ? "applied" : "skipped";
          if (!committed.committed) {
            reason = "Only protected or risky files were changed; nothing committed.";
          }
        } else if (tirionRes.ok && modifiedFiles.length === 0) {
          status = "skipped";
          reason = "Tirion completed without modifying repository files.";
        } else {
          status = "failed";
          reason = tirionRes.error ?? `Tirion exited with code ${tirionRes.exitCode}`;
        }

        const record: FixRecord = {
          executionId,
          taskId: task.taskId,
          fingerprint: task.fingerprint,
          status,
          branch: branchName,
          ...(worktreePath ? { worktreePath } : {}),
          baseBranch,
          modifiedFiles,
          ...(diffSummary ? { diffSummary } : {}),
          tirion: tirionRes,
          ...(commitSha ? { commitSha } : {}),
          attempts: 1,
          startedAt,
          endedAt: nowIso(),
          ...(reason ? { reason } : {})
        };
        records.push(record);

        this.log?.record({
          runId,
          executionId,
          agent: "fixer",
          action: "fix.complete",
          status: status === "applied" ? "succeeded" : status === "skipped" ? "skipped" : "failed",
          taskId: task.taskId,
          durationMs: Date.now() - startMs,
          message: reason ?? `Applied fix on branch ${branchName} (${modifiedFiles.length} files modified)`,
          metadata: {
            branch: branchName,
            commitSha,
            exitCode: tirionRes.exitCode,
            modifiedFiles
          }
        });
      } catch (err) {
        const message = redactSecrets(err instanceof Error ? err.message : String(err));
        const record: FixRecord = {
          executionId,
          taskId: task.taskId,
          fingerprint: task.fingerprint,
          status: "failed",
          branch: branchName,
          ...(worktreePath ? { worktreePath } : {}),
          baseBranch,
          modifiedFiles: [],
          attempts: 1,
          startedAt,
          endedAt: nowIso(),
          reason: message
        };
        records.push(record);
        this.log?.record({
          runId,
          executionId,
          agent: "fixer",
          action: "fix.error",
          status: "failed",
          taskId: task.taskId,
          durationMs: Date.now() - startMs,
          message
        });
      } finally {
        if (!this.config.useWorktree && originalBranch && this.git.getCurrentBranch() !== originalBranch) {
          try {
            this.git.checkoutBranch(originalBranch);
          } catch {
            // Keep branch safe if checkout fails due to dirty tree.
          }
        }
      }
    }

    return {
      runId,
      completedAt: nowIso(),
      records,
      appliedCount: records.filter((r) => r.status === "applied").length,
      failedCount: records.filter((r) => r.status === "failed").length,
      skippedCount: records.filter((r) => r.status === "skipped" || r.status === "unavailable").length
    };
  }
}
