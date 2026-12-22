import { spawn } from "node:child_process";
import type {
  CodeFinding,
  IssueCategory,
  NightCrewConfig,
  Severity,
  SonarComparison,
  SonarQualityGateCondition,
  SonarQualityGateStatus,
  SonarSnapshot
} from "../types.js";
import { createFingerprint, nowIso } from "../utils/ids.js";
import { redactSecrets, scrubChildEnv } from "../utils/security.js";

interface SonarApiIssue {
  key: string;
  rule: string;
  severity?: string;
  component?: string;
  line?: number;
  message?: string;
  type?: string;
  effort?: string;
}

interface SonarApiIssuesResponse {
  issues?: SonarApiIssue[];
  total?: number;
}

interface SonarApiQualityGateResponse {
  projectStatus?: {
    status?: string;
    conditions?: Array<{
      metricKey: string;
      status: string;
      comparator?: string;
      errorThreshold?: string;
      actualValue?: string;
    }>;
  };
}

function mapSonarSeverity(raw?: string): Severity {
  switch ((raw ?? "").toUpperCase()) {
    case "BLOCKER":
      return "critical";
    case "CRITICAL":
      return "high";
    case "MAJOR":
      return "medium";
    default:
      return "low";
  }
}

function mapSonarCategory(raw?: string): IssueCategory {
  switch ((raw ?? "").toUpperCase()) {
    case "BUG":
      return "bug";
    case "VULNERABILITY":
    case "SECURITY_HOTSPOT":
      return "vulnerability";
    default:
      return "code_smell";
  }
}

function parseEffortMinutes(effort?: string): number | undefined {
  if (!effort) return undefined;
  let minutes = 0;
  const h = /(\d+)h/.exec(effort);
  const m = /(\d+)min/.exec(effort);
  if (h) minutes += Number.parseInt(h[1] ?? "0", 10) * 60;
  if (m) minutes += Number.parseInt(m[1] ?? "0", 10);
  return minutes > 0 ? minutes : undefined;
}

export class SonarQubeService {
  readonly baseUrl: string;
  readonly token?: string;
  readonly projectKey?: string;
  readonly organization?: string;
  readonly scannerBin: string;
  readonly runScannerEnabled: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(
    config: Pick<
      NightCrewConfig,
      | "sonarqubeUrl"
      | "sonarqubeToken"
      | "sonarqubeProjectKey"
      | "sonarqubeOrganization"
      | "sonarqubeScannerBin"
      | "sonarqubeRunScanner"
    >,
    fetchImpl: typeof fetch = fetch
  ) {
    this.baseUrl = config.sonarqubeUrl.replace(/\/+$/, "");
    this.token = config.sonarqubeToken;
    this.projectKey = config.sonarqubeProjectKey;
    this.organization = config.sonarqubeOrganization;
    this.scannerBin = config.sonarqubeScannerBin;
    this.runScannerEnabled = config.sonarqubeRunScanner;
    this.fetchImpl = fetchImpl;
  }

  isConfigured(): boolean {
    return Boolean(this.token && this.projectKey);
  }

  private authHeaders(): Record<string, string> {
    const basic = Buffer.from(`${this.token ?? ""}:`).toString("base64");
    return {
      Authorization: `Basic ${basic}`,
      Accept: "application/json"
    };
  }

  async runScanner(repoPath: string, timeoutMs: number = 300_000): Promise<{ ran: boolean; exitCode: number | null; stdout: string; stderr: string; error?: string }> {
    if (!this.runScannerEnabled) {
      return { ran: false, exitCode: null, stdout: "", stderr: "" };
    }
    if (!this.isConfigured()) {
      return {
        ran: false,
        exitCode: null,
        stdout: "",
        stderr: "",
        error: "SonarQube scanner skipped: SONARQUBE_TOKEN or SONARQUBE_PROJECT_KEY missing."
      };
    }

    const args = [
      `-Dsonar.host.url=${this.baseUrl}`,
      `-Dsonar.projectKey=${this.projectKey}`
    ];
    if (this.organization) {
      args.push(`-Dsonar.organization=${this.organization}`);
    }

    return new Promise((resolve) => {
      const child = spawn(this.scannerBin, args, {
        cwd: repoPath,
        env: { ...scrubChildEnv(), SONAR_TOKEN: this.token },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGTERM");
        resolve({
          ran: true,
          exitCode: null,
          stdout: redactSecrets(stdout),
          stderr: redactSecrets(stderr),
          error: `sonar-scanner timed out after ${timeoutMs} ms`
        });
      }, timeoutMs);

      child.stdout.on("data", (c: Buffer) => {
        stdout += c.toString("utf8");
      });
      child.stderr.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ran: false,
          exitCode: null,
          stdout: "",
          stderr: "",
          error: `Failed to execute ${this.scannerBin}: ${err.message}`
        });
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          ran: true,
          exitCode: code,
          stdout: redactSecrets(stdout),
          stderr: redactSecrets(stderr)
        });
      });
    });
  }

  async fetchIssues(): Promise<CodeFinding[]> {
    if (!this.isConfigured()) {
      return [];
    }
    const url = new URL(`${this.baseUrl}/api/issues/search`);
    url.searchParams.set("componentKeys", this.projectKey ?? "");
    url.searchParams.set("resolved", "false");
    url.searchParams.set("ps", "100");
    if (this.organization) {
      url.searchParams.set("organization", this.organization);
    }

    const response = await this.fetchImpl(url, { headers: this.authHeaders() });
    if (!response.ok) {
      throw new Error(`SonarQube issues API returned HTTP ${response.status}`);
    }
    const data = (await response.json()) as SonarApiIssuesResponse;
    const detectedAt = nowIso();
    return (data.issues ?? []).map((issue) => {
      const file = (issue.component ?? "").replace(/^[^:]+:/, "");
      const line = issue.line ?? 1;
      const fingerprint = createFingerprint(["sonarqube", issue.rule, file, line, issue.message ?? ""]);
      return {
        id: `sonar-${issue.key}`,
        fingerprint,
        source: "sonarqube",
        rule: issue.rule,
        category: mapSonarCategory(issue.type),
        severity: mapSonarSeverity(issue.severity),
        file,
        line,
        message: redactSecrets(issue.message ?? issue.rule),
        effortMinutes: parseEffortMinutes(issue.effort),
        detectedAt
      };
    });
  }

  async fetchQualityGate(): Promise<SonarQualityGateStatus> {
    const checkedAt = nowIso();
    if (!this.isConfigured()) {
      return {
        status: "UNCONFIGURED",
        checkedAt,
        conditions: [],
        message: "SONARQUBE_TOKEN and SONARQUBE_PROJECT_KEY are not set."
      };
    }

    const url = new URL(`${this.baseUrl}/api/qualitygates/project_status`);
    url.searchParams.set("projectKey", this.projectKey ?? "");
    const response = await this.fetchImpl(url, { headers: this.authHeaders() });
    if (!response.ok) {
      return {
        status: "UNAVAILABLE",
        checkedAt,
        conditions: [],
        message: `SonarQube quality gate API returned HTTP ${response.status}`
      };
    }
    const data = (await response.json()) as SonarApiQualityGateResponse;
    const rawStatus = (data.projectStatus?.status ?? "NONE").toUpperCase();
    const status: SonarQualityGateStatus["status"] =
      rawStatus === "OK" || rawStatus === "WARN" || rawStatus === "ERROR" || rawStatus === "NONE"
        ? rawStatus
        : "UNAVAILABLE";
    const conditions: SonarQualityGateCondition[] = (data.projectStatus?.conditions ?? []).map((c) => ({
      metricKey: c.metricKey,
      status: c.status,
      comparator: c.comparator,
      errorThreshold: c.errorThreshold,
      actualValue: c.actualValue
    }));
    return { status, checkedAt, conditions };
  }

  async collectSnapshot(repoPath: string, runAnalysis: boolean = false): Promise<SonarSnapshot> {
    const checkedAt = nowIso();
    if (!this.isConfigured()) {
      return {
        status: "unconfigured",
        checkedAt,
        url: this.baseUrl,
        issues: [],
        qualityGate: {
          status: "UNCONFIGURED",
          checkedAt,
          conditions: [],
          message: "SonarQube Cloud credentials are not configured in environment variables."
        },
        scannerRan: false
      };
    }

    let scannerRan = false;
    let scannerExitCode: number | null | undefined;
    try {
      if (runAnalysis && this.runScannerEnabled) {
        const scan = await this.runScanner(repoPath);
        scannerRan = scan.ran;
        scannerExitCode = scan.exitCode;
      }
      const [issues, qualityGate] = await Promise.all([
        this.fetchIssues(),
        this.fetchQualityGate()
      ]);
      return {
        status: "ok",
        checkedAt,
        projectKey: this.projectKey,
        organization: this.organization,
        url: this.baseUrl,
        issues,
        qualityGate,
        scannerRan,
        ...(scannerExitCode !== undefined ? { scannerExitCode } : {})
      };
    } catch (error) {
      return {
        status: "unavailable",
        checkedAt,
        projectKey: this.projectKey,
        organization: this.organization,
        url: this.baseUrl,
        issues: [],
        qualityGate: {
          status: "UNAVAILABLE",
          checkedAt,
          conditions: [],
          message: redactSecrets(error instanceof Error ? error.message : String(error))
        },
        scannerRan,
        ...(scannerExitCode !== undefined ? { scannerExitCode } : {}),
        error: redactSecrets(error instanceof Error ? error.message : String(error))
      };
    }
  }

  compareSnapshots(before: SonarSnapshot, after: SonarSnapshot): SonarComparison {
    const beforeSet = new Set(before.issues.map((i) => i.fingerprint));
    const afterSet = new Set(after.issues.map((i) => i.fingerprint));
    const resolvedFingerprints = [...beforeSet].filter((fp) => !afterSet.has(fp));
    const newFingerprints = [...afterSet].filter((fp) => !beforeSet.has(fp));
    const persistingCount = [...beforeSet].filter((fp) => afterSet.has(fp)).length;

    return {
      beforeCount: before.issues.length,
      afterCount: after.issues.length,
      resolvedCount: resolvedFingerprints.length,
      newCount: newFingerprints.length,
      persistingCount,
      beforeGate: before.qualityGate.status,
      afterGate: after.qualityGate.status,
      resolvedFingerprints,
      newFingerprints
    };
  }
}
