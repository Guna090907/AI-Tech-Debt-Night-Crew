import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeJsonFileGuarded } from "@future-agi/omega-core";
import type {
  CodeFinding,
  IssueCategory,
  NightCrewConfig,
  ScanResult,
  Severity
} from "../types.js";
import type { SonarQubeService } from "../services/sonarqube-service.js";
import type { ExecutionLog } from "../storage/execution-log.js";
import { createFingerprint, nowIso } from "../utils/ids.js";
import {
  isAllowedSourceFile,
  isExcludedDir,
  isSecretFile,
  normalizeRelPath,
  redactSecrets,
  validateRepoPath
} from "../utils/security.js";

const DUPLICATE_WINDOW = 5;
const CODE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|java|go|rs)$/i;

interface LineHit {
  file: string;
  line: number;
  endLine: number;
}

export class ScannerAgent {
  constructor(
    private readonly config: NightCrewConfig,
    private readonly sonar: SonarQubeService,
    private readonly log?: ExecutionLog
  ) {}

  async scan(runId: string, repoPathOverride?: string): Promise<ScanResult> {
    const started = Date.now();
    const repoPath = validateRepoPath(repoPathOverride ?? this.config.targetRepoPath);
    const scannedAt = nowIso();

    this.log?.record({
      runId,
      agent: "scanner",
      action: "scan.start",
      status: "started",
      message: `Scanning repository ${repoPath}`
    });

    const files: string[] = [];
    let filesSkipped = 0;

    const walk = (dir: string): void => {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (isExcludedDir(entry.name)) {
            filesSkipped += 1;
            continue;
          }
          walk(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const rel = normalizeRelPath(repoPath, full);
        if (isSecretFile(rel) || !isAllowedSourceFile(full)) {
          filesSkipped += 1;
          continue;
        }
        const stat = statSync(full);
        if (stat.size > this.config.scanMaxFileBytes) {
          filesSkipped += 1;
          continue;
        }
        files.push(full);
      }
    };

    walk(repoPath);
    files.sort();

    const findings: CodeFinding[] = [];
    const windowMap = new Map<string, LineHit[]>();

    for (const fullPath of files) {
      const rel = normalizeRelPath(repoPath, fullPath);
      if (!CODE_EXTENSIONS.test(rel)) continue;
      const content = readFileSync(fullPath, "utf8");
      const lines = content.split(/\r?\n/);

      findings.push(...this.scanLineSmellsAndBugs(rel, lines, scannedAt));
      findings.push(...this.scanComplexFunctions(rel, lines, scannedAt));
      this.collectDuplicateWindows(rel, lines, windowMap);
    }

    findings.push(...this.buildDuplicateFindings(windowMap, scannedAt));

    const sonarqube = await this.sonar.collectSnapshot(repoPath, this.config.sonarqubeRunScanner);
    if (sonarqube.issues.length > 0) {
      findings.push(...sonarqube.issues);
    }

    const byCategory: Record<IssueCategory, number> = {
      bug: 0,
      vulnerability: 0,
      code_smell: 0,
      duplication: 0,
      complexity: 0,
      maintainability: 0
    };
    const bySeverity: Record<Severity, number> = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0
    };

    for (const f of findings) {
      byCategory[f.category] += 1;
      bySeverity[f.severity] += 1;
    }

    const runDir = join(this.config.runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const outputFile = join(runDir, "scan-findings.json");

    const result: ScanResult = {
      runId,
      repoPath,
      scannedAt,
      filesScanned: files.length,
      filesSkipped,
      findings,
      byCategory,
      bySeverity,
      sonarqube,
      outputFile
    };

    writeJsonFileGuarded(outputFile, result, 2);

    this.log?.record({
      runId,
      agent: "scanner",
      action: "scan.complete",
      status: "succeeded",
      durationMs: Date.now() - started,
      message: `Scanned ${files.length} files, found ${findings.length} issues (SonarQube: ${sonarqube.status})`,
      metadata: {
        filesScanned: files.length,
        filesSkipped,
        findingsCount: findings.length,
        sonarqubeStatus: sonarqube.status,
        qualityGate: sonarqube.qualityGate.status
      }
    });

    return result;
  }

  private scanLineSmellsAndBugs(relPath: string, lines: readonly string[], detectedAt: string): CodeFinding[] {
    const out: CodeFinding[] = [];
    const add = (
      rule: string,
      category: IssueCategory,
      severity: Severity,
      lineNum: number,
      message: string,
      snippet: string,
      effortMinutes: number
    ): void => {
      const safeSnippet = redactSecrets(snippet.trim().slice(0, 140));
      const fingerprint = createFingerprint(["static", rule, relPath, safeSnippet]);
      out.push({
        id: `find-${fingerprint}`,
        fingerprint,
        source: "static",
        rule,
        category,
        severity,
        file: relPath,
        line: lineNum,
        message,
        snippet: safeSnippet,
        effortMinutes,
        detectedAt
      });
    };

    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i] ?? "";
      const lineNum = i + 1;
      const trimmed = raw.trim();
      if (!trimmed) continue;

      // Hardcoded secret literal
      if (
        !relPath.includes(".example") &&
        /(?:api[_-]?key|secret|password|token)\s*[:=]\s*["'][A-Za-z0-9_\-]{12,}["']/i.test(trimmed) &&
        !trimmed.startsWith("//") &&
        !trimmed.startsWith("*")
      ) {
        add(
          "security/hardcoded-secret",
          "vulnerability",
          "critical",
          lineNum,
          "Possible hardcoded secret or credential literal detected.",
          trimmed,
          20
        );
      }

      // Dynamic code execution
      if (/\b(eval\s*\(|new\s+Function\s*\()/.test(trimmed) && !trimmed.startsWith("//")) {
        add(
          "security/no-eval",
          "vulnerability",
          "high",
          lineNum,
          "Avoid eval() or new Function() due to code-injection and maintainability risks.",
          trimmed,
          15
        );
      }

      // Loose equality bug risk
      if (/(?<![=!])==(?!=)|(?<!=)!=(?!=)/.test(trimmed) && !trimmed.startsWith("//") && !/["'`].*(==|!=).*["'`]/.test(trimmed)) {
        add(
          "bug/loose-equality",
          "bug",
          "medium",
          lineNum,
          "Use strict equality (=== / !==) instead of loose equality (== / !=).",
          trimmed,
          5
        );
      }

      // Empty catch block (single-line or immediately closed on next non-empty line)
      if (/catch\s*(\([^)]*\))?\s*\{\s*\}/.test(trimmed)) {
        add(
          "bug/empty-catch",
          "bug",
          "high",
          lineNum,
          "Empty catch block swallows errors silently.",
          trimmed,
          10
        );
      } else if (/catch\s*(\([^)]*\))?\s*\{\s*$/.test(trimmed)) {
        let nextIdx = i + 1;
        while (nextIdx < lines.length && !(lines[nextIdx] ?? "").trim()) {
          nextIdx += 1;
        }
        if ((lines[nextIdx] ?? "").trim() === "}") {
          add(
            "bug/empty-catch",
            "bug",
            "high",
            lineNum,
            "Empty catch block swallows errors silently.",
            trimmed,
            10
          );
        }
      }

      // var usage
      if (/^\s*var\s+[A-Za-z_$]/.test(raw)) {
        add(
          "smell/no-var",
          "code_smell",
          "low",
          lineNum,
          "Replace function-scoped `var` with block-scoped `const` or `let`.",
          trimmed,
          5
        );
      }

      // Explicit TypeScript `any`
      if (/\.(ts|tsx|mts|cts)$/.test(relPath) && /:\s*any\b|\bas\s+any\b/.test(trimmed) && !trimmed.startsWith("//")) {
        add(
          "smell/no-explicit-any",
          "code_smell",
          "medium",
          lineNum,
          "Avoid explicit `any` type; use a concrete type or `unknown`.",
          trimmed,
          10
        );
      }

      // console.log / debugger
      if (/\bdebugger\s*;?/.test(trimmed) && !trimmed.startsWith("//")) {
        add(
          "bug/no-debugger",
          "bug",
          "medium",
          lineNum,
          "Remove stray `debugger` statement.",
          trimmed,
          5
        );
      } else if (/\bconsole\.log\s*\(/.test(trimmed) && !trimmed.startsWith("//") && !relPath.includes("test")) {
        add(
          "smell/no-console-log",
          "code_smell",
          "low",
          lineNum,
          "Replace stray console.log with structured logging or remove debug output.",
          trimmed,
          5
        );
      }

      // TODO / FIXME / HACK comments
      const todoMatch = /\/\/\s*(TODO|FIXME|HACK|XXX)\b[:\s]*(.*)/i.exec(trimmed);
      if (todoMatch) {
        const tag = (todoMatch[1] ?? "TODO").toUpperCase();
        add(
          "maintainability/todo-comment",
          "maintainability",
          tag === "FIXME" || tag === "HACK" ? "medium" : "low",
          lineNum,
          `Unresolved ${tag} comment: ${(todoMatch[2] ?? "").trim() || "follow-up needed"}.`,
          trimmed,
          15
        );
      }
    }

    return out;
  }

  private scanComplexFunctions(relPath: string, lines: readonly string[], detectedAt: string): CodeFinding[] {
    const out: CodeFinding[] = [];
    const funcRegex = /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/;
    const methodRegex = /^\s*(?:export\s+)?(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*(?::\s*[^=]+)?=>\s*\{/;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const fnMatch = funcRegex.exec(line) ?? methodRegex.exec(line);
      if (!fnMatch) continue;
      const fnName = fnMatch[1] ?? "anonymous";

      let depth = 0;
      let started = false;
      let endIdx = i;
      let complexity = 1;
      for (let j = i; j < lines.length; j += 1) {
        const cur = lines[j] ?? "";
        for (const ch of cur) {
          if (ch === "{") {
            depth += 1;
            started = true;
          } else if (ch === "}") {
            depth -= 1;
          }
        }
        const branches = cur.match(/\b(if|else\s+if|for|while|case|catch)\b|&&|\|\||\?/g);
        if (branches) complexity += branches.length;
        if (started && depth === 0) {
          endIdx = j;
          break;
        }
      }

      const fnLines = endIdx - i + 1;
      if (complexity >= this.config.scanMaxComplexity || fnLines > 60) {
        const severity: Severity =
          complexity >= this.config.scanMaxComplexity + 8 || fnLines > 100 ? "high" : "medium";
        const fingerprint = createFingerprint(["static", "complexity/high-complexity", relPath, fnName]);
        out.push({
          id: `find-${fingerprint}`,
          fingerprint,
          source: "static",
          rule: "complexity/high-complexity",
          category: "complexity",
          severity,
          file: relPath,
          line: i + 1,
          endLine: endIdx + 1,
          complexity,
          effortMinutes: Math.max(15, complexity * 2),
          message: `Function "${fnName}" has high complexity (score=${complexity}, lines=${fnLines}). Consider decomposing it.`,
          snippet: line.trim().slice(0, 140),
          detectedAt
        });
      }
    }

    return out;
  }

  private collectDuplicateWindows(
    relPath: string,
    lines: readonly string[],
    windowMap: Map<string, LineHit[]>
  ): void {
    const normalized: Array<{ lineNum: number; text: string }> = [];
    for (let i = 0; i < lines.length; i += 1) {
      const cleaned = (lines[i] ?? "")
        .replace(/\/\/.*$/, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!cleaned || cleaned === "{" || cleaned === "}" || cleaned === ");" || cleaned.startsWith("import ")) {
        continue;
      }
      normalized.push({ lineNum: i + 1, text: cleaned });
    }

    if (normalized.length < DUPLICATE_WINDOW) return;
    for (let i = 0; i <= normalized.length - DUPLICATE_WINDOW; i += 1) {
      const slice = normalized.slice(i, i + DUPLICATE_WINDOW);
      const block = slice.map((s) => s.text).join("\n");
      if (block.length < 80) continue;
      const hash = createFingerprint(["dup", block]);
      const hits = windowMap.get(hash) ?? [];
      hits.push({
        file: relPath,
        line: slice[0]?.lineNum ?? 1,
        endLine: slice[slice.length - 1]?.lineNum ?? 1
      });
      windowMap.set(hash, hits);
    }
  }

  private buildDuplicateFindings(windowMap: Map<string, LineHit[]>, detectedAt: string): CodeFinding[] {
    const out: CodeFinding[] = [];
    const reportedKeys = new Set<string>();

    for (const [hash, hits] of windowMap.entries()) {
      if (hits.length < 2) continue;
      const primary = hits[0]!;
      const secondary = hits[1]!;
      if (primary.file === secondary.file && Math.abs(primary.line - secondary.line) < DUPLICATE_WINDOW) {
        continue;
      }
      const pairKey = `${primary.file}:${secondary.file}:${hash}`;
      if (reportedKeys.has(pairKey)) continue;
      reportedKeys.add(pairKey);

      const fingerprint = createFingerprint(["static", "duplication/code-block", primary.file, secondary.file, hash]);
      out.push({
        id: `find-${fingerprint}`,
        fingerprint,
        source: "static",
        rule: "duplication/code-block",
        category: "duplication",
        severity: "medium",
        file: secondary.file,
        line: secondary.line,
        endLine: secondary.endLine,
        duplicateOf: `${primary.file}:${primary.line}`,
        effortMinutes: 20,
        message: `Duplicated ${DUPLICATE_WINDOW}+ line block also found at ${primary.file}:${primary.line}-${primary.endLine}.`,
        detectedAt
      });
    }

    return out;
  }
}
