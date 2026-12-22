export type Severity = "critical" | "high" | "medium" | "low";

export type IssueCategory =
  | "bug"
  | "vulnerability"
  | "code_smell"
  | "duplication"
  | "complexity"
  | "maintainability";

export type IssueSource = "static" | "sonarqube";

export type TaskRisk = "low" | "medium" | "high";

export type TaskStatus =
  | "pending"
  | "in_progress"
  | "fixed"
  | "approved"
  | "rejected"
  | "needs_approval"
  | "failed"
  | "skipped";

export type AgentName =
  | "scanner"
  | "analyzer"
  | "fixer"
  | "reviewer"
  | "report"
  | "orchestrator"
  | "scheduler";

export interface NightCrewConfig {
  readonly targetRepoPath: string;
  readonly protectedBranch: string;
  readonly branchPrefix: string;
  readonly useWorktree: boolean;
  readonly runsDir: string;
  readonly checkpointsDir: string;
  readonly reportsDir: string;
  readonly memoryFile: string;
  readonly maxFixesPerCycle: number;
  readonly maxRetries: number;
  readonly maxDiffLines: number;
  readonly testCommand: string;
  readonly scanMaxFileBytes: number;
  readonly scanMaxComplexity: number;
  readonly tirionBin: string;
  readonly tirionTimeoutSeconds: number;
  readonly tirionPermissionMode: "fail-on-ask" | "allow-and-record" | "auto-approve-ask";
  readonly tirionAccess: "manual" | "workspace" | "auto" | "full";
  readonly tirionFormat: "text" | "jsonl" | "result-json";
  readonly tirionEnabled: boolean;
  readonly sonarqubeUrl: string;
  readonly sonarqubeToken?: string;
  readonly sonarqubeProjectKey?: string;
  readonly sonarqubeOrganization?: string;
  readonly sonarqubeScannerBin: string;
  readonly sonarqubeRunScanner: boolean;
  readonly githubApiUrl: string;
  readonly githubToken?: string;
  readonly githubOwner?: string;
  readonly githubRepo?: string;
  readonly scheduleIntervalMs: number;
  readonly scheduleDurationMs: number;
  readonly scheduleMaxCycles: number;
  readonly dashboardHost: string;
  readonly dashboardPort: number;
}

export interface CodeFinding {
  readonly id: string;
  readonly fingerprint: string;
  readonly source: IssueSource;
  readonly rule: string;
  readonly category: IssueCategory;
  readonly severity: Severity;
  readonly file: string;
  readonly line: number;
  readonly endLine?: number;
  readonly message: string;
  readonly snippet?: string;
  readonly complexity?: number;
  readonly duplicateOf?: string;
  readonly effortMinutes?: number;
  readonly detectedAt: string;
}

export interface SonarQualityGateCondition {
  readonly metricKey: string;
  readonly status: "OK" | "WARN" | "ERROR" | string;
  readonly comparator?: string;
  readonly errorThreshold?: string;
  readonly actualValue?: string;
}

export interface SonarQualityGateStatus {
  readonly status: "OK" | "WARN" | "ERROR" | "NONE" | "UNCONFIGURED" | "UNAVAILABLE";
  readonly checkedAt: string;
  readonly conditions: readonly SonarQualityGateCondition[];
  readonly message?: string;
}

export interface SonarSnapshot {
  readonly status: "ok" | "unconfigured" | "unavailable";
  readonly checkedAt: string;
  readonly projectKey?: string;
  readonly organization?: string;
  readonly url?: string;
  readonly issues: readonly CodeFinding[];
  readonly qualityGate: SonarQualityGateStatus;
  readonly scannerRan: boolean;
  readonly scannerExitCode?: number | null;
  readonly error?: string;
}

export interface SonarComparison {
  readonly beforeCount: number;
  readonly afterCount: number;
  readonly resolvedCount: number;
  readonly newCount: number;
  readonly persistingCount: number;
  readonly beforeGate: SonarQualityGateStatus["status"];
  readonly afterGate: SonarQualityGateStatus["status"];
  readonly resolvedFingerprints: readonly string[];
  readonly newFingerprints: readonly string[];
}

export interface ScanResult {
  readonly runId: string;
  readonly repoPath: string;
  readonly scannedAt: string;
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly findings: readonly CodeFinding[];
  readonly byCategory: Record<IssueCategory, number>;
  readonly bySeverity: Record<Severity, number>;
  readonly sonarqube: SonarSnapshot;
  readonly outputFile: string;
}

export interface DebtTask {
  readonly taskId: string;
  readonly fingerprint: string;
  readonly findingIds: readonly string[];
  readonly title: string;
  readonly description: string;
  readonly category: IssueCategory;
  readonly severity: Severity;
  readonly risk: TaskRisk;
  readonly impactScore: number;
  readonly priorityScore: number;
  readonly files: readonly string[];
  readonly primaryLine: number;
  readonly requiresHumanApproval: boolean;
  readonly status: TaskStatus;
  readonly attempts: number;
  readonly rule: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AnalysisResult {
  readonly runId: string;
  readonly analyzedAt: string;
  readonly totalFindings: number;
  readonly uniqueTasks: number;
  readonly duplicatesRemoved: number;
  readonly skippedAlreadyCompleted: number;
  readonly tasks: readonly DebtTask[];
  readonly queueFile: string;
}

export interface TirionExecutionResult {
  readonly executionId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly ok: boolean;
  readonly parsedResult?: Record<string, unknown>;
  readonly error?: string;
}

export interface FixRecord {
  readonly executionId: string;
  readonly taskId: string;
  readonly fingerprint: string;
  readonly status: "applied" | "failed" | "skipped" | "unavailable";
  readonly branch?: string;
  readonly worktreePath?: string;
  readonly baseBranch: string;
  readonly modifiedFiles: readonly string[];
  readonly diffSummary?: string;
  readonly tirion?: TirionExecutionResult;
  readonly commitSha?: string;
  readonly attempts: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly reason?: string;
}

export interface FixBatchResult {
  readonly runId: string;
  readonly completedAt: string;
  readonly records: readonly FixRecord[];
  readonly appliedCount: number;
  readonly failedCount: number;
  readonly skippedCount: number;
}

export interface TestRunResult {
  readonly command: string;
  readonly exitCode: number | null;
  readonly passed: boolean;
  readonly totalTests: number;
  readonly passedTests: number;
  readonly failedTests: number;
  readonly durationMs: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly executedAt: string;
}

export interface GitDiffSummary {
  readonly baseRef: string;
  readonly targetRef: string;
  readonly filesChanged: readonly string[];
  readonly insertions: number;
  readonly deletions: number;
  readonly diffText: string;
}

export interface ReviewDecision {
  readonly taskId: string;
  readonly fingerprint: string;
  readonly decision: "approved" | "rejected" | "needs_approval" | "skipped";
  readonly rationale: string;
  readonly issuesAddressed: boolean;
  readonly retryRecommended: boolean;
  readonly requiresHumanApproval: boolean;
  readonly protectedFilesTouched: readonly string[];
  readonly outOfScopeFiles: readonly string[];
  readonly testResult?: TestRunResult;
  readonly diff?: GitDiffSummary;
  readonly reviewedAt: string;
}

export interface ReviewBatchResult {
  readonly runId: string;
  readonly reviewedAt: string;
  readonly decisions: readonly ReviewDecision[];
  readonly approvedCount: number;
  readonly rejectedCount: number;
  readonly needsApprovalCount: number;
  readonly testsPassed: number;
  readonly testsFailed: number;
}

export interface ExecutionLogEntry {
  readonly timestamp: string;
  readonly executionId: string;
  readonly runId: string;
  readonly agent: AgentName;
  readonly action: string;
  readonly status: "started" | "succeeded" | "failed" | "skipped" | "recovered" | "warning";
  readonly taskId?: string;
  readonly durationMs?: number;
  readonly message: string;
  readonly metadata?: Record<string, unknown>;
}

export interface RecoveryEvent {
  readonly timestamp: string;
  readonly runId: string;
  readonly previousCheckpointId?: string;
  readonly checkpointPhase?: string;
  readonly superstep?: number;
  readonly completedNodeIds: readonly string[];
  readonly completedTaskIds: readonly string[];
  readonly nextNodeIds: readonly string[];
  readonly reason: string;
  readonly recovered: boolean;
}

export interface MorningReport {
  readonly reportId: string;
  readonly runId: string;
  readonly generatedAt: string;
  readonly repoPath: string;
  readonly protectedBranch: string;
  readonly status: "completed" | "partial" | "failed";
  readonly summary: {
    readonly totalDetected: number;
    readonly uniqueTasks: number;
    readonly duplicatesRemoved: number;
    readonly skippedCompleted: number;
    readonly fixed: number;
    readonly approved: number;
    readonly pending: number;
    readonly rejected: number;
    readonly needsApproval: number;
    readonly failed: number;
    readonly testsPassed: number;
    readonly testsFailed: number;
  };
  readonly sonarqube: {
    readonly before: SonarSnapshot;
    readonly after?: SonarSnapshot;
    readonly comparison?: SonarComparison;
  };
  readonly findings: readonly CodeFinding[];
  readonly tasks: readonly DebtTask[];
  readonly fixes: readonly FixRecord[];
  readonly reviews: readonly ReviewDecision[];
  readonly failedOperations: readonly ExecutionLogEntry[];
  readonly approvalQueue: readonly DebtTask[];
  readonly recoveryEvents: readonly RecoveryEvent[];
  readonly agentActivity: readonly ExecutionLogEntry[];
  readonly workflowRunId?: string;
  readonly orchestrationReceiptStatus?: string;
  readonly markdownPath: string;
  readonly jsonPath: string;
}

export interface SavedCheckpointEnvelope {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly workflowId: string;
  readonly workflowRunId: string;
  readonly savedAt: string;
  readonly completedTaskIds: readonly string[];
  readonly status: "running" | "waiting" | "failed" | "finished";
  readonly checkpoint: {
    readonly id: string;
    readonly phase: "after_superstep" | "waiting" | "failed" | "finished";
    readonly superstep: number;
    readonly createdAt: string;
    readonly completedNodeIds: readonly string[];
    readonly scheduledNodeIds: readonly string[];
    readonly matchedEdgeIds: readonly string[];
    readonly nextNodeIds: readonly string[];
    readonly state: Record<string, unknown>;
  };
}
