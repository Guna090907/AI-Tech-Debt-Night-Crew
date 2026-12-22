import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { NightCrewConfig } from "../types.js";

/**
 * Load simple KEY=VALUE lines from a `.env` file without overriding existing environment variables.
 */
export function loadDotEnv(envPath: string = resolve(process.cwd(), ".env")): number {
  if (!existsSync(envPath)) return 0;
  const raw = readFileSync(envPath, "utf8");
  let loaded = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith("\"") && value.endsWith("\"")) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
    loaded += 1;
  }
  return loaded;
}

function parseIntEnv(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const norm = value.trim().toLowerCase();
  if (norm === "true" || norm === "1" || norm === "yes") return true;
  if (norm === "false" || norm === "0" || norm === "no") return false;
  return fallback;
}

function optionalEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function loadConfig(overrides: Partial<NightCrewConfig> = {}, env: NodeJS.ProcessEnv = process.env): NightCrewConfig {
  const cwd = process.cwd();
  const permissionModeRaw = env.TIRION_PERMISSION_MODE ?? "fail-on-ask";
  const tirionPermissionMode =
    permissionModeRaw === "allow-and-record" || permissionModeRaw === "auto-approve-ask"
      ? permissionModeRaw
      : "fail-on-ask";

  const accessRaw = env.TIRION_ACCESS ?? "workspace";
  const tirionAccess =
    accessRaw === "manual" || accessRaw === "auto" || accessRaw === "full"
      ? accessRaw
      : "workspace";

  const formatRaw = env.TIRION_FORMAT ?? "result-json";
  const tirionFormat =
    formatRaw === "text" || formatRaw === "jsonl" ? formatRaw : "result-json";

  const runsDir = resolve(cwd, overrides.runsDir ?? env.RUNS_DIR ?? "./runs");
  const config: NightCrewConfig = {
    targetRepoPath: resolve(cwd, overrides.targetRepoPath ?? env.TARGET_REPO_PATH ?? "./tests/fixtures/demo-repo"),
    protectedBranch: overrides.protectedBranch ?? (env.PROTECTED_BRANCH || "main"),
    branchPrefix: overrides.branchPrefix ?? (env.BRANCH_PREFIX || "night-crew"),
    useWorktree: overrides.useWorktree ?? parseBoolEnv(env.USE_WORKTREE, false),
    runsDir,
    checkpointsDir: resolve(cwd, overrides.checkpointsDir ?? env.CHECKPOINTS_DIR ?? "./checkpoints"),
    reportsDir: resolve(cwd, overrides.reportsDir ?? env.REPORTS_DIR ?? "./reports"),
    memoryFile: resolve(cwd, overrides.memoryFile ?? env.MEMORY_FILE ?? resolve(runsDir, "omega-memory.json")),
    maxFixesPerCycle: overrides.maxFixesPerCycle ?? parseIntEnv(env.MAX_FIXES_PER_CYCLE, 3, 0, 50),
    maxRetries: overrides.maxRetries ?? parseIntEnv(env.MAX_RETRIES, 2, 0, 5),
    maxDiffLines: overrides.maxDiffLines ?? parseIntEnv(env.MAX_DIFF_LINES, 250, 10, 5000),
    testCommand: overrides.testCommand ?? (env.TEST_COMMAND || "npm test"),
    scanMaxFileBytes: overrides.scanMaxFileBytes ?? parseIntEnv(env.SCAN_MAX_FILE_BYTES, 262_144, 1024, 5_000_000),
    scanMaxComplexity: overrides.scanMaxComplexity ?? parseIntEnv(env.SCAN_MAX_COMPLEXITY, 12, 4, 100),
    tirionBin: overrides.tirionBin ?? (env.TIRION_BIN || "tirion"),
    tirionTimeoutSeconds: overrides.tirionTimeoutSeconds ?? parseIntEnv(env.TIRION_TIMEOUT_SECONDS, 180, 5, 1800),
    tirionPermissionMode: overrides.tirionPermissionMode ?? tirionPermissionMode,
    tirionAccess: overrides.tirionAccess ?? tirionAccess,
    tirionFormat: overrides.tirionFormat ?? tirionFormat,
    tirionEnabled: overrides.tirionEnabled ?? parseBoolEnv(env.TIRION_ENABLED, true),
    sonarqubeUrl: (overrides.sonarqubeUrl ?? env.SONARQUBE_URL ?? "https://sonarcloud.io").replace(/\/+$/, ""),
    sonarqubeToken: overrides.sonarqubeToken ?? optionalEnv(env.SONARQUBE_TOKEN),
    sonarqubeProjectKey: overrides.sonarqubeProjectKey ?? optionalEnv(env.SONARQUBE_PROJECT_KEY),
    sonarqubeOrganization: overrides.sonarqubeOrganization ?? optionalEnv(env.SONARQUBE_ORGANIZATION),
    sonarqubeScannerBin: overrides.sonarqubeScannerBin ?? (env.SONARQUBE_SCANNER_BIN || "sonar-scanner"),
    sonarqubeRunScanner: overrides.sonarqubeRunScanner ?? parseBoolEnv(env.SONARQUBE_RUN_SCANNER, false),
    githubApiUrl: (overrides.githubApiUrl ?? env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, ""),
    githubToken: overrides.githubToken ?? optionalEnv(env.GITHUB_TOKEN),
    githubOwner: overrides.githubOwner ?? optionalEnv(env.GITHUB_OWNER),
    githubRepo: overrides.githubRepo ?? optionalEnv(env.GITHUB_REPO),
    scheduleIntervalMs: overrides.scheduleIntervalMs ?? parseIntEnv(env.SCHEDULE_INTERVAL_MS, 900_000, 1000, 86_400_000),
    scheduleDurationMs: overrides.scheduleDurationMs ?? parseIntEnv(env.SCHEDULE_DURATION_MS, 21_600_000, 1000, 7 * 86_400_000),
    scheduleMaxCycles: overrides.scheduleMaxCycles ?? parseIntEnv(env.SCHEDULE_MAX_CYCLES, 24, 1, 10_000),
    dashboardHost: overrides.dashboardHost ?? (env.DASHBOARD_HOST || "127.0.0.1"),
    dashboardPort: overrides.dashboardPort ?? parseIntEnv(env.DASHBOARD_PORT, 4173, 0, 65535)
  };
  return config;
}
