import { spawnSync } from "node:child_process";
import type {
  DebtTask,
  FixRecord,
  NightCrewConfig,
  ReviewBatchResult,
  ReviewDecision,
  TestRunResult
} from "../types.js";
import { listProtectedBranchRiskFiles, type GitService } from "../services/git-service.js";
import type { ExecutionLog } from "../storage/execution-log.js";
import { nowIso } from "../utils/ids.js";
import { redactSecrets, scrubChildEnv } from "../utils/security.js";

function parseTestCounts(output: string): { total: number; passed: number; failed: number } {
  // node --test TAP/spec formats
  const nodeTests = /# tests (\d+)/.exec(output) ?? /ℹ tests (\d+)/.exec(output);
  const nodePass = /# pass (\d+)/.exec(output) ?? /ℹ pass (\d+)/.exec(output);
  const nodeFail = /# fail (\d+)/.exec(output) ?? /ℹ fail (\d+)/.exec(output);
  if (nodeTests && nodePass && nodeFail) {
    return {
      total: Number.parseInt(nodeTests[1] ?? "0", 10),
      passed: Number.parseInt(nodePass[1] ?? "0", 10),
      failed: Number.parseInt(nodeFail[1] ?? "0", 10)
    };
  }
  // Jest / Vitest style: "Tests: 3 passed, 1 failed, 4 total"
  const passedMatch = /(\d+)\s+passed/i.exec(output);
  const failedMatch = /(\d+)\s+failed/i.exec(output);
  if (passedMatch || failedMatch) {
    const passed = Number.parseInt(passedMatch?.[1] ?? "0", 10);
    const failed = Number.parseInt(failedMatch?.[1] ?? "0", 10);
    return { total: passed + failed, passed, failed };
  }
  return { total: 0, passed: 0, failed: 0 };
}

export class ReviewerAgent {
  constructor(
    private readonly config: NightCrewConfig,
    private readonly git: GitService,
    private readonly log?: ExecutionLog
  ) {}

  runTests(cwd: string, command: string = this.config.testCommand): TestRunResult {
    const executedAt = nowIso();
    const startMs = Date.now();
    const parts = command.trim().split(/\s+/);
    const bin = parts[0] ?? "npm";
    const resolvedBin = process.platform === "win32" && bin === "npm" ? "npm.cmd" : bin;
    const args = parts.slice(1);

    const res = spawnSync(resolvedBin, args, {
      cwd,
      env: scrubChildEnv(),
      encoding: "utf8",
      timeout: 120_000,
      windowsHide: true,
      shell: process.platform === "win32" && resolvedBin.endsWith(".cmd")
    });

    const stdout = redactSecrets(res.stdout ?? "");
    const stderr = redactSecrets(res.stderr ?? "");
    const counts = parseTestCounts(`${stdout}\n${stderr}`);
    const passed = res.status === 0 && counts.failed === 0;
    return {
      command,
      exitCode: res.status,
      passed,
      totalTests: counts.total || (passed ? 1 : 1),
      passedTests: counts.total > 0 ? counts.passed : passed ? 1 : 0,
      failedTests: counts.total > 0 ? counts.failed : passed ? 0 : 1,
      durationMs: Date.now() - startMs,
      stdout,
      stderr,
      executedAt
    };
  }

  reviewBatch(
    runId: string,
    tasks: readonly DebtTask[],
    fixes: readonly FixRecord[],
    testRunner: (cwd: string) => TestRunResult = (cwd) => this.runTests(cwd)
  ): ReviewBatchResult {
    const taskMap = new Map(tasks.map((t) => [t.taskId, t]));
    const decisions: ReviewDecision[] = [];
    let testsPassed = 0;
    let testsFailed = 0;

    for (const fix of fixes) {
      const task = taskMap.get(fix.taskId);
      const reviewedAt = nowIso();

      if (fix.status !== "applied" || !fix.branch) {
        decisions.push({
          taskId: fix.taskId,
          fingerprint: fix.fingerprint,
          decision: "skipped",
          rationale: fix.reason ?? `No applied fix to review (status: ${fix.status}).`,
          issuesAddressed: false,
          retryRecommended: fix.status === "failed" && fix.attempts <= this.config.maxRetries,
          requiresHumanApproval: task?.requiresHumanApproval ?? false,
          protectedFilesTouched: [],
          outOfScopeFiles: [],
          reviewedAt
        });
        continue;
      }

      const cwd = fix.worktreePath ?? this.git.repoPath;
      const diff = this.git.getDiff(fix.baseBranch, fix.branch, cwd);
      const testResult = testRunner(cwd);
      testsPassed += testResult.passedTests;
      testsFailed += testResult.failedTests;

      const protectedFilesTouched = listProtectedBranchRiskFiles(diff.filesChanged);
      const allowedFiles = new Set(task?.files ?? []);
      const outOfScopeFiles = diff.filesChanged.filter(
        (f) => allowedFiles.size > 0 && !allowedFiles.has(f) && !/\.test\.|_test\.|spec\./i.test(f)
      );
      const totalChangedLines = diff.insertions + diff.deletions;
      const tooLarge = totalChangedLines > this.config.maxDiffLines;
      const issuesAddressed =
        diff.filesChanged.length > 0 &&
        (allowedFiles.size === 0 || diff.filesChanged.some((f) => allowedFiles.has(f)));

      let decision: ReviewDecision["decision"] = "approved";
      let rationale = "Tests pass, diff is scoped to target files, and no protected files were modified.";
      let retryRecommended = false;
      let requiresHumanApproval = true; // Never auto-merge; flag final merge approval.

      if (!testResult.passed) {
        decision = "rejected";
        rationale = `Tests failed (exit=${testResult.exitCode}, failed=${testResult.failedTests}). Rejecting fix.`;
        retryRecommended = fix.attempts < this.config.maxRetries;
      } else if (protectedFilesTouched.length > 0) {
        decision = "needs_approval";
        rationale = `Fix touched protected or risky files: ${protectedFilesTouched.join(", ")}.`;
      } else if (tooLarge || outOfScopeFiles.length > 0 || !issuesAddressed || task?.requiresHumanApproval) {
        decision = "needs_approval";
        const reasons: string[] = [];
        if (tooLarge) reasons.push(`diff size (${totalChangedLines} lines) exceeds limit (${this.config.maxDiffLines})`);
        if (outOfScopeFiles.length > 0) reasons.push(`out-of-scope files (${outOfScopeFiles.join(", ")})`);
        if (!issuesAddressed) reasons.push("diff does not clearly modify the flagged target file");
        if (task?.requiresHumanApproval) reasons.push("task flagged as high-risk during analysis");
        rationale = `Human approval required: ${reasons.join("; ")}.`;
      } else {
        requiresHumanApproval = false;
      }

      decisions.push({
        taskId: fix.taskId,
        fingerprint: fix.fingerprint,
        decision,
        rationale,
        issuesAddressed,
        retryRecommended,
        requiresHumanApproval,
        protectedFilesTouched,
        outOfScopeFiles,
        testResult,
        diff,
        reviewedAt
      });

      this.log?.record({
        runId,
        agent: "reviewer",
        action: "review.decision",
        status: decision === "rejected" ? "failed" : decision === "needs_approval" ? "warning" : "succeeded",
        taskId: fix.taskId,
        message: `${decision.toUpperCase()}: ${rationale}`,
        metadata: {
          decision,
          filesChanged: diff.filesChanged,
          insertions: diff.insertions,
          deletions: diff.deletions,
          testsPassed: testResult.passedTests,
          testsFailed: testResult.failedTests
        }
      });
    }

    return {
      runId,
      reviewedAt: nowIso(),
      decisions,
      approvedCount: decisions.filter((d) => d.decision === "approved").length,
      rejectedCount: decisions.filter((d) => d.decision === "rejected").length,
      needsApprovalCount: decisions.filter((d) => d.decision === "needs_approval").length,
      testsPassed,
      testsFailed
    };
  }
}
