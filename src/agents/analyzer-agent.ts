import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFileGuarded } from "@future-agi/omega-core";
import type {
  AnalysisResult,
  CodeFinding,
  DebtTask,
  NightCrewConfig,
  ScanResult,
  Severity,
  TaskRisk
} from "../types.js";
import type { ExecutionLog } from "../storage/execution-log.js";
import { createTaskId, nowIso } from "../utils/ids.js";
import { isProtectedOrRiskyFile } from "../utils/security.js";

const SEVERITY_IMPACT: Record<Severity, number> = {
  critical: 95,
  high: 80,
  medium: 55,
  low: 30
};

const RISK_PENALTY: Record<TaskRisk, number> = {
  low: 0,
  medium: 15,
  high: 35
};

function assessRisk(finding: CodeFinding): TaskRisk {
  if (isProtectedOrRiskyFile(finding.file)) return "high";
  if (finding.category === "vulnerability") return "high";
  if (finding.rule === "complexity/high-complexity") {
    return (finding.complexity ?? 0) >= 20 ? "high" : "medium";
  }
  if (finding.category === "duplication") return "medium";
  if (
    finding.rule === "bug/loose-equality" ||
    finding.rule === "bug/no-debugger" ||
    finding.rule === "smell/no-var" ||
    finding.rule === "smell/no-console-log" ||
    finding.rule === "smell/no-explicit-any" ||
    finding.rule === "bug/empty-catch"
  ) {
    return "low";
  }
  return "medium";
}

function buildTaskTitle(finding: CodeFinding): string {
  return `[${finding.severity.toUpperCase()}] ${finding.rule} in ${finding.file}:${finding.line}`;
}

export class AnalyzerAgent {
  constructor(
    private readonly config: NightCrewConfig,
    private readonly log?: ExecutionLog
  ) {}

  analyze(
    runId: string,
    scan: ScanResult,
    completedTaskIds: readonly string[] = []
  ): AnalysisResult {
    const started = Date.now();
    const analyzedAt = nowIso();
    const completedSet = new Set(completedTaskIds);

    this.log?.record({
      runId,
      agent: "analyzer",
      action: "analyze.start",
      status: "started",
      message: `Analyzing ${scan.findings.length} findings (${completedSet.size} already completed tasks known)`
    });

    const grouped = new Map<string, CodeFinding[]>();
    let duplicatesRemoved = 0;

    for (const finding of scan.findings) {
      const existing = grouped.get(finding.fingerprint);
      if (existing) {
        existing.push(finding);
        duplicatesRemoved += 1;
      } else {
        grouped.set(finding.fingerprint, [finding]);
      }
    }

    const tasks: DebtTask[] = [];
    let skippedAlreadyCompleted = 0;

    for (const [fingerprint, findings] of grouped.entries()) {
      const primary = findings[0]!;
      const taskId = createTaskId(fingerprint);
      if (completedSet.has(taskId)) {
        skippedAlreadyCompleted += 1;
        continue;
      }

      const highestSeverity = findings.reduce<Severity>((best, cur) => {
        return SEVERITY_IMPACT[cur.severity] > SEVERITY_IMPACT[best] ? cur.severity : best;
      }, primary.severity);

      const risk = assessRisk(primary);
      const impactScore = Math.min(100, SEVERITY_IMPACT[highestSeverity] + (findings.length - 1) * 5);
      // Prioritize high-impact and low-risk issues.
      const priorityScore = Math.max(1, impactScore - RISK_PENALTY[risk]);
      const requiresHumanApproval = risk === "high" || primary.category === "vulnerability";
      const files = Array.from(new Set(findings.map((f) => f.file)));

      tasks.push({
        taskId,
        fingerprint,
        findingIds: findings.map((f) => f.id),
        title: buildTaskTitle(primary),
        description: primary.message,
        category: primary.category,
        severity: highestSeverity,
        risk,
        impactScore,
        priorityScore,
        files,
        primaryLine: primary.line,
        requiresHumanApproval,
        status: requiresHumanApproval ? "needs_approval" : "pending",
        attempts: 0,
        rule: primary.rule,
        createdAt: analyzedAt,
        updatedAt: analyzedAt
      });
    }

    tasks.sort((a, b) => {
      if (b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
      if (b.impactScore !== a.impactScore) return b.impactScore - a.impactScore;
      return a.taskId.localeCompare(b.taskId);
    });

    const runDir = join(this.config.runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const queueFile = join(runDir, "task-queue.json");

    const result: AnalysisResult = {
      runId,
      analyzedAt,
      totalFindings: scan.findings.length,
      uniqueTasks: tasks.length,
      duplicatesRemoved,
      skippedAlreadyCompleted,
      tasks,
      queueFile
    };

    writeJsonFileGuarded(queueFile, result, 2);

    this.log?.record({
      runId,
      agent: "analyzer",
      action: "analyze.complete",
      status: "succeeded",
      durationMs: Date.now() - started,
      message: `Queued ${tasks.length} unique tasks (${duplicatesRemoved} duplicates removed, ${skippedAlreadyCompleted} already completed skipped)`,
      metadata: {
        uniqueTasks: tasks.length,
        duplicatesRemoved,
        skippedAlreadyCompleted,
        approvalRequired: tasks.filter((t) => t.requiresHumanApproval).length
      }
    });

    return result;
  }
}
