import type { NightCrewConfig } from "../types.js";
import { redactSecrets } from "../utils/security.js";

export interface GitHubRepoStatus {
  readonly status: "ok" | "unconfigured" | "unavailable";
  readonly fullName?: string;
  readonly defaultBranch?: string;
  readonly private?: boolean;
  readonly htmlUrl?: string;
  readonly error?: string;
}

export interface PullRequestDraft {
  readonly title: string;
  readonly head: string;
  readonly base: string;
  readonly body: string;
  readonly draft: true;
}

/**
 * Optional GitHub REST integration. Read-only inspection and draft PR metadata creation.
 * Never merges pull requests or modifies protected branches.
 */
export class GitHubService {
  readonly apiUrl: string;
  readonly token?: string;
  readonly owner?: string;
  readonly repo?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(
    config: Pick<NightCrewConfig, "githubApiUrl" | "githubToken" | "githubOwner" | "githubRepo">,
    fetchImpl: typeof fetch = fetch
  ) {
    this.apiUrl = config.githubApiUrl.replace(/\/+$/, "");
    this.token = config.githubToken;
    this.owner = config.githubOwner;
    this.repo = config.githubRepo;
    this.fetchImpl = fetchImpl;
  }

  isConfigured(): boolean {
    return Boolean(this.token && this.owner && this.repo);
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token ?? ""}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ai-tech-debt-night-crew"
    };
  }

  async getRepositoryStatus(): Promise<GitHubRepoStatus> {
    if (!this.isConfigured()) {
      return { status: "unconfigured" };
    }
    try {
      const res = await this.fetchImpl(`${this.apiUrl}/repos/${this.owner}/${this.repo}`, {
        headers: this.headers()
      });
      if (!res.ok) {
        return { status: "unavailable", error: `GitHub API returned HTTP ${res.status}` };
      }
      const data = (await res.json()) as {
        full_name?: string;
        default_branch?: string;
        private?: boolean;
        html_url?: string;
      };
      return {
        status: "ok",
        fullName: data.full_name,
        defaultBranch: data.default_branch,
        private: data.private,
        htmlUrl: data.html_url
      };
    } catch (err) {
      return {
        status: "unavailable",
        error: redactSecrets(err instanceof Error ? err.message : String(err))
      };
    }
  }

  buildDraftPullRequest(input: {
    taskId: string;
    title: string;
    branch: string;
    baseBranch: string;
    summary: string;
  }): PullRequestDraft {
    return {
      title: `[Night Crew] ${input.title}`,
      head: input.branch,
      base: input.baseBranch,
      draft: true,
      body: [
        `Automated technical-debt fix proposal for task \`${input.taskId}\`.`,
        "",
        "## Summary",
        redactSecrets(input.summary),
        "",
        "> Human review and approval are required before merging. Night Crew never auto-merges."
      ].join("\n")
    };
  }
}
