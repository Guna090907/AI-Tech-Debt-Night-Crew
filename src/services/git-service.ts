import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { GitDiffSummary } from "../types.js";
import { isProtectedOrRiskyFile, sanitizeBranchSegment, validateRepoPath } from "../utils/security.js";

export interface GitCommandResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export class GitService {
  readonly repoPath: string;
  readonly protectedBranch: string;

  constructor(repoPath: string, protectedBranch: string = "main") {
    this.repoPath = validateRepoPath(repoPath);
    this.protectedBranch = protectedBranch;
  }

  private exec(args: readonly string[], cwd: string = this.repoPath): GitCommandResult {
    const res = spawnSync("git", [...args], {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true
    });
    return {
      ok: res.status === 0,
      exitCode: res.status,
      stdout: (res.stdout ?? "").trim(),
      stderr: (res.stderr ?? "").trim()
    };
  }

  isGitRepository(): boolean {
    const res = this.exec(["rev-parse", "--is-inside-work-tree"]);
    return res.ok && res.stdout === "true";
  }

  getCurrentBranch(cwd: string = this.repoPath): string {
    const res = this.exec(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
    if (!res.ok) return "";
    return res.stdout;
  }

  getHeadSha(cwd: string = this.repoPath): string | undefined {
    const res = this.exec(["rev-parse", "HEAD"], cwd);
    return res.ok && res.stdout ? res.stdout : undefined;
  }

  isClean(cwd: string = this.repoPath): boolean {
    const res = this.exec(["status", "--porcelain"], cwd);
    return res.ok && res.stdout.length === 0;
  }

  assertNotOnProtectedBranch(cwd: string = this.repoPath): void {
    const current = this.getCurrentBranch(cwd);
    if (!current || current === this.protectedBranch || current === "HEAD") {
      throw new Error(
        `Refusing to modify protected or detached branch "${current || "unknown"}" (protected: "${this.protectedBranch}").`
      );
    }
  }

  hasBranch(branchName: string): boolean {
    const res = this.exec(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
    return res.ok;
  }

  buildBranchName(prefix: string, runId: string, taskId: string): string {
    return `${sanitizeBranchSegment(prefix)}/${sanitizeBranchSegment(runId)}/${sanitizeBranchSegment(taskId)}`;
  }

  createIsolatedBranch(branchName: string, baseBranch?: string): { branch: string; baseRef: string } {
    const base = baseBranch ?? this.getCurrentBranch();
    if (!base || base === "HEAD") {
      throw new Error("Cannot determine base branch to fork from.");
    }
    if (branchName === this.protectedBranch) {
      throw new Error(`Cannot create fix branch matching protected branch "${this.protectedBranch}".`);
    }
    if (this.hasBranch(branchName)) {
      const checkout = this.exec(["checkout", branchName]);
      if (!checkout.ok) {
        throw new Error(`Failed to switch to existing branch ${branchName}: ${checkout.stderr}`);
      }
      return { branch: branchName, baseRef: base };
    }
    const res = this.exec(["checkout", "-b", branchName, base]);
    if (!res.ok) {
      throw new Error(`Failed to create isolated branch ${branchName} from ${base}: ${res.stderr}`);
    }
    return { branch: branchName, baseRef: base };
  }

  createWorktree(
    branchName: string,
    worktreesRoot: string,
    baseBranch?: string
  ): { branch: string; baseRef: string; worktreePath: string } {
    const base = baseBranch ?? this.getCurrentBranch();
    if (!base || base === "HEAD") {
      throw new Error("Cannot determine base branch for worktree.");
    }
    if (branchName === this.protectedBranch) {
      throw new Error(`Cannot create worktree branch matching protected branch "${this.protectedBranch}".`);
    }
    mkdirSync(worktreesRoot, { recursive: true });
    const dirName = sanitizeBranchSegment(branchName.replace(/\//g, "-"));
    const worktreePath = resolve(worktreesRoot, dirName);
    if (existsSync(worktreePath)) {
      return { branch: branchName, baseRef: base, worktreePath };
    }
    const args = this.hasBranch(branchName)
      ? ["worktree", "add", worktreePath, branchName]
      : ["worktree", "add", "-b", branchName, worktreePath, base];
    const res = this.exec(args);
    if (!res.ok) {
      throw new Error(`Failed to create worktree ${worktreePath}: ${res.stderr}`);
    }
    return { branch: branchName, baseRef: base, worktreePath };
  }

  removeWorktree(worktreePath: string): void {
    const res = this.exec(["worktree", "remove", "--force", worktreePath]);
    if (!res.ok && existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true });
      this.exec(["worktree", "prune"]);
    }
  }

  checkoutBranch(branchName: string, cwd: string = this.repoPath): void {
    const res = this.exec(["checkout", branchName], cwd);
    if (!res.ok) {
      throw new Error(`Failed to checkout ${branchName}: ${res.stderr}`);
    }
  }

  getChangedFiles(cwd: string = this.repoPath): string[] {
    const res = this.exec(["status", "--porcelain"], cwd);
    if (!res.ok || !res.stdout) return [];
    const files: string[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      let pathPart = line.slice(3).trim();
      const arrow = pathPart.indexOf(" -> ");
      if (arrow >= 0) pathPart = pathPart.slice(arrow + 4);
      pathPart = pathPart.replace(/^"|"$/g, "").replace(/\\/g, "/");
      if (pathPart) files.push(pathPart);
    }
    return files;
  }

  commitAllSafe(message: string, cwd: string = this.repoPath): { committed: boolean; sha?: string; files: string[] } {
    this.assertNotOnProtectedBranch(cwd);
    const changed = this.getChangedFiles(cwd);
    const safeFiles = changed.filter((f) => !isProtectedOrRiskyFile(f));
    if (safeFiles.length === 0) {
      return { committed: false, files: [] };
    }
    const addRes = this.exec(["add", "--", ...safeFiles], cwd);
    if (!addRes.ok) {
      throw new Error(`git add failed: ${addRes.stderr}`);
    }
    const commitRes = this.exec(["commit", "-m", message], cwd);
    if (!commitRes.ok) {
      throw new Error(`git commit failed: ${commitRes.stderr || commitRes.stdout}`);
    }
    return { committed: true, sha: this.getHeadSha(cwd), files: safeFiles };
  }

  getDiff(baseRef: string, targetRef: string = "HEAD", cwd: string = this.repoPath): GitDiffSummary {
    const numstat = this.exec(["diff", "--numstat", `${baseRef}...${targetRef}`], cwd);
    const diffRes = this.exec(["diff", `${baseRef}...${targetRef}`], cwd);
    const filesChanged: string[] = [];
    let insertions = 0;
    let deletions = 0;
    if (numstat.ok && numstat.stdout) {
      for (const line of numstat.stdout.split(/\r?\n/)) {
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const add = Number.parseInt(parts[0] ?? "0", 10);
        const del = Number.parseInt(parts[1] ?? "0", 10);
        if (Number.isFinite(add)) insertions += add;
        if (Number.isFinite(del)) deletions += del;
        const file = (parts[2] ?? "").replace(/\\/g, "/");
        if (file) filesChanged.push(file);
      }
    }
    return {
      baseRef,
      targetRef,
      filesChanged,
      insertions,
      deletions,
      diffText: diffRes.ok ? diffRes.stdout : ""
    };
  }

  /**
   * Utility for tests / standalone fixtures to safely initialize a local git repo on `main`.
   */
  initFixtureRepo(userName: string = "Night Crew Fixture", userEmail: string = "fixture@example.com"): void {
    const init = this.exec(["init", "-b", this.protectedBranch]);
    if (!init.ok) {
      this.exec(["init"]);
      this.exec(["checkout", "-b", this.protectedBranch]);
    }
    this.exec(["config", "user.name", userName]);
    this.exec(["config", "user.email", userEmail]);
    this.exec(["add", "."]);
    this.exec(["commit", "-m", "chore: initial fixture commit"]);
  }
}

export function listProtectedBranchRiskFiles(files: readonly string[]): string[] {
  return files.filter((f) => isProtectedOrRiskyFile(f));
}
