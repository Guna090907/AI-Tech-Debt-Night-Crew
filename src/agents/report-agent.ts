import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicSync, writeJsonFileGuarded } from "@future-agi/omega-core";
import type {
  AnalysisResult,
  ExecutionLogEntry,
  FixBatchResult,
  MorningReport,
  NightCrewConfig,
  RecoveryEvent,
  ReviewBatchResult,
  ScanResult,
  SonarComparison,
  SonarSnapshot
} from "../types.js";
import { createExecutionId, nowIso } from "../utils/ids.js";

export interface ReportInput {
  readonly runId: string;
  readonly scan: ScanResult;
  readonly analysis: AnalysisResult;
  readonly fixBatch: FixBatchResult;
  readonly reviewBatch: ReviewBatchResult;
  readonly sonarAfter?: SonarSnapshot;
  readonly sonarComparison?: SonarComparison;
  readonly recoveryEvents?: readonly RecoveryEvent[];
  readonly agentActivity?: readonly ExecutionLogEntry[];
  readonly workflowRunId?: string;
  readonly orchestrationReceiptStatus?: string;
}

export class ReportAgent {
  constructor(private readonly config: NightCrewConfig) {}

  generate(input: ReportInput): MorningReport {
    mkdirSync(this.config.reportsDir, { recursive: true });
    const generatedAt = nowIso();
    const reportId = createExecutionId("report");
    const jsonPath = join(this.config.reportsDir, `morning-report-${input.runId}.json`);
    const markdownPath = join(this.config.reportsDir, `morning-report-${input.runId}.md`);
    const latestJson = join(this.config.reportsDir, "latest.json");
    const latestMd = join(this.config.reportsDir, "latest.md");

    const approvedIds = new Set(
      input.reviewBatch.decisions.filter((d) => d.decision === "approved").map((d) => d.taskId)
    );
    const rejectedIds = new Set(
      input.reviewBatch.decisions.filter((d) => d.decision === "rejected").map((d) => d.taskId)
    );
    const reviewApprovalIds = new Set(
      input.reviewBatch.decisions.filter((d) => d.decision === "needs_approval").map((d) => d.taskId)
    );
    const fixedIds = new Set(
      input.fixBatch.records.filter((r) => r.status === "applied").map((r) => r.taskId)
    );
    const failedFixIds = new Set(
      input.fixBatch.records.filter((r) => r.status === "failed").map((r) => r.taskId)
    );

    const approvalQueue = input.analysis.tasks.filter(
      (t) => t.requiresHumanApproval || reviewApprovalIds.has(t.taskId)
    );

    const pending = input.analysis.tasks.filter(
      (t) =>
        !approvedIds.has(t.taskId) &&
        !rejectedIds.has(t.taskId) &&
        !failedFixIds.has(t.taskId) &&
        !t.requiresHumanApproval &&
        !reviewApprovalIds.has(t.taskId)
    ).length;

    const activity = [...(input.agentActivity ?? [])];
    const failedOperations = activity.filter((e) => e.status === "failed");

    const status: MorningReport["status"] =
      failedOperations.length === 0 && input.reviewBatch.rejectedCount === 0
        ? "completed"
        : input.fixBatch.appliedCount > 0 || input.analysis.uniqueTasks >= 0
          ? "partial"
          : "failed";

    const report: MorningReport = {
      reportId,
      runId: input.runId,
      generatedAt,
      repoPath: input.scan.repoPath,
      protectedBranch: this.config.protectedBranch,
      status,
      summary: {
        totalDetected: input.scan.findings.length,
        uniqueTasks: input.analysis.uniqueTasks,
        duplicatesRemoved: input.analysis.duplicatesRemoved,
        skippedCompleted: input.analysis.skippedAlreadyCompleted,
        fixed: fixedIds.size,
        approved: approvedIds.size,
        pending,
        rejected: rejectedIds.size,
        needsApproval: approvalQueue.length,
        failed: failedFixIds.size + failedOperations.length,
        testsPassed: input.reviewBatch.testsPassed,
        testsFailed: input.reviewBatch.testsFailed
      },
      sonarqube: {
        before: input.scan.sonarqube,
        ...(input.sonarAfter ? { after: input.sonarAfter } : {}),
        ...(input.sonarComparison ? { comparison: input.sonarComparison } : {})
      },
      findings: input.scan.findings,
      tasks: input.analysis.tasks,
      fixes: input.fixBatch.records,
      reviews: input.reviewBatch.decisions,
      failedOperations,
      approvalQueue,
      recoveryEvents: [...(input.recoveryEvents ?? [])],
      agentActivity: activity,
      ...(input.workflowRunId ? { workflowRunId: input.workflowRunId } : {}),
      ...(input.orchestrationReceiptStatus ? { orchestrationReceiptStatus: input.orchestrationReceiptStatus } : {}),
      markdownPath,
      jsonPath
    };

    const markdown = renderMarkdownReport(report);
    writeJsonFileGuarded(jsonPath, report, 2);
    writeJsonFileGuarded(latestJson, report, 2);
    writeFileAtomicSync(markdownPath, markdown);
    writeFileAtomicSync(latestMd, markdown);

    return report;
  }
}

export function renderMarkdownReport(report: MorningReport): string {
  const s = report.summary;
  const lines: string[] = [
    `# AI Tech Debt Night Crew — Morning Report`,
    "",
    `- **Report ID**: \`${report.reportId}\``,
    `- **Run ID**: \`${report.runId}\``,
    `- **Generated At**: \`${report.generatedAt}\``,
    `- **Repository**: \`${report.repoPath}\``,
    `- **Protected Branch**: \`${report.protectedBranch}\` (untouched; human approval required before merge)`,
    `- **Status**: **${report.status.toUpperCase()}**`,
    ...(report.workflowRunId ? [`- **Omega Workflow Run ID**: \`${report.workflowRunId}\``] : []),
    ...(report.orchestrationReceiptStatus
      ? [`- **Omega Orchestration Receipt**: \`${report.orchestrationReceiptStatus}\``]
      : []),
    "",
    "## Summary",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    `| Total Issues Detected | ${s.totalDetected} |`,
    `| Unique Tasks Queued | ${s.uniqueTasks} |`,
    `| Duplicates Removed | ${s.duplicatesRemoved} |`,
    `| Previously Completed (Skipped) | ${s.skippedCompleted} |`,
    `| Fixes Applied | ${s.fixed} |`,
    `| Fixes Approved (Ready for Human Merge) | ${s.approved} |`,
    `| Pending | ${s.pending} |`,
    `| Rejected | ${s.rejected} |`,
    `| Requiring Human Approval | ${s.needsApproval} |`,
    `| Failed Operations | ${s.failed} |`,
    `| Tests Passed / Failed | ${s.testsPassed} / ${s.testsFailed} |`,
    "",
    "## SonarQube Quality Gate",
    "",
    `- **Before**: \`${report.sonarqube.before.qualityGate.status}\` (${report.sonarqube.before.status}, ${report.sonarqube.before.issues.length} issue(s))`
  ];

  if (report.sonarqube.after) {
    lines.push(
      `- **After**: \`${report.sonarqube.after.qualityGate.status}\` (${report.sonarqube.after.status}, ${report.sonarqube.after.issues.length} issue(s))`
    );
  }
  if (report.sonarqube.comparison) {
    const c = report.sonarqube.comparison;
    lines.push(
      `- **Delta**: resolved=${c.resolvedCount}, new=${c.newCount}, persisting=${c.persistingCount}`
    );
  }

  lines.push("", "## Fixed & Reviewed Tasks", "");
  if (report.fixes.length === 0) {
    lines.push("_No automated fixes were executed in this cycle._");
  } else {
    for (const fix of report.fixes) {
      const review = report.reviews.find((r) => r.taskId === fix.taskId);
      lines.push(
        `- **${fix.taskId}** — fix: \`${fix.status}\`${fix.branch ? ` on \`${fix.branch}\`` : ""}, review: \`${review?.decision ?? "pending"}\` — ${review?.rationale ?? fix.reason ?? "n/a"}`
      );
    }
  }

  lines.push("", "## Tasks Requiring Human Approval", "");
  if (report.approvalQueue.length === 0) {
    lines.push("_No tasks require manual approval._");
  } else {
    for (const t of report.approvalQueue) {
      lines.push(`- **${t.taskId}** [${t.severity}/${t.risk}] ${t.title} — ${t.description}`);
    }
  }

  lines.push("", "## Failed Operations", "");
  if (report.failedOperations.length === 0) {
    lines.push("_No failed operations recorded._");
  } else {
    for (const op of report.failedOperations) {
      lines.push(`- \`${op.timestamp}\` [${op.agent}/${op.action}] ${op.message}`);
    }
  }

  lines.push("", "## Crash-Recovery Events", "");
  if (report.recoveryEvents.length === 0) {
    lines.push("_No crash-recovery events recorded._");
  } else {
    for (const ev of report.recoveryEvents) {
      lines.push(
        `- \`${ev.timestamp}\` run=\`${ev.runId}\` superstep=${ev.superstep ?? "n/a"} completed=[${ev.completedNodeIds.join(", ")}] next=[${ev.nextNodeIds.join(", ")}] — ${ev.reason}`
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}
