import { spawn } from "node:child_process";
import type { NightCrewConfig, TirionExecutionResult } from "../types.js";
import { createExecutionId, nowIso } from "../utils/ids.js";
import { getRepoMutex } from "../utils/mutex.js";
import { redactSecrets, scrubChildEnv, validateRepoPath } from "../utils/security.js";

export interface TirionRunOptions {
  readonly prompt: string;
  readonly workspaceDir: string;
  readonly timeoutSeconds?: number;
  readonly permissionMode?: NightCrewConfig["tirionPermissionMode"];
  readonly access?: NightCrewConfig["tirionAccess"];
  readonly format?: NightCrewConfig["tirionFormat"];
  readonly ephemeral?: boolean;
  readonly extraArgs?: readonly string[];
  readonly maxOutputBytes?: number;
}

/**
 * Dedicated wrapper around the Tirion non-interactive CLI (`tirion --prompt ... --cd <workspace>`).
 * Enforces workspace validation, secret scrubbing, timeout termination, stdout/stderr capture,
 * exit code recording, and a per-workspace mutex lock to prevent concurrent conflicting edits.
 */
export class TirionService {
  readonly bin: string;
  readonly defaultTimeoutSeconds: number;
  readonly defaultPermissionMode: NightCrewConfig["tirionPermissionMode"];
  readonly defaultAccess: NightCrewConfig["tirionAccess"];
  readonly defaultFormat: NightCrewConfig["tirionFormat"];
  readonly enabled: boolean;

  constructor(config: Pick<
    NightCrewConfig,
    "tirionBin" | "tirionTimeoutSeconds" | "tirionPermissionMode" | "tirionAccess" | "tirionFormat" | "tirionEnabled"
  >) {
    this.bin = config.tirionBin;
    this.defaultTimeoutSeconds = config.tirionTimeoutSeconds;
    this.defaultPermissionMode = config.tirionPermissionMode;
    this.defaultAccess = config.tirionAccess;
    this.defaultFormat = config.tirionFormat;
    this.enabled = config.tirionEnabled;
  }

  async checkAvailable(timeoutMs: number = 10_000): Promise<{ available: boolean; version?: string; error?: string }> {
    if (!this.enabled) {
      return { available: false, error: "Tirion execution is disabled via TIRION_ENABLED=false." };
    }
    return new Promise((resolve) => {
      const child = spawn(this.bin, ["--version"], {
        env: scrubChildEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: process.platform === "win32" && this.bin.endsWith(".cmd")
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill("SIGTERM");
        resolve({ available: false, error: `Timed out checking ${this.bin} --version` });
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ available: false, error: err.message });
      });
      child.on("exit", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve({ available: true, version: stdout.trim() });
        } else {
          resolve({ available: false, error: stderr.trim() || `Exited with code ${code}` });
        }
      });
    });
  }

  buildArgs(options: TirionRunOptions): string[] {
    const safePrompt = redactSecrets(options.prompt);
    const timeoutSeconds = options.timeoutSeconds ?? this.defaultTimeoutSeconds;
    const permissionMode = options.permissionMode ?? this.defaultPermissionMode;
    const access = options.access ?? this.defaultAccess;
    const format = options.format ?? this.defaultFormat;

    const args = [
      "--prompt",
      safePrompt,
      "--cd",
      options.workspaceDir,
      "--format",
      format,
      "--access",
      access,
      "--prompt-permission-mode",
      permissionMode,
      "--timeout",
      String(timeoutSeconds)
    ];

    if (options.ephemeral) {
      args.push("--ephemeral");
    }
    if (options.extraArgs && options.extraArgs.length > 0) {
      args.push(...options.extraArgs);
    }
    return args;
  }

  async runPrompt(options: TirionRunOptions): Promise<TirionExecutionResult> {
    const executionId = createExecutionId("tirion");
    const cwd = validateRepoPath(options.workspaceDir);
    const startedAt = nowIso();
    const startMs = Date.now();

    if (!this.enabled) {
      return {
        executionId,
        command: this.bin,
        args: [],
        cwd,
        startedAt,
        endedAt: nowIso(),
        durationMs: 0,
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: "",
        stderr: "",
        ok: false,
        error: "Tirion execution is disabled via TIRION_ENABLED=false."
      };
    }

    const args = this.buildArgs({ ...options, workspaceDir: cwd });
    const timeoutMs = (options.timeoutSeconds ?? this.defaultTimeoutSeconds) * 1000 + 5_000;
    const maxBytes = options.maxOutputBytes ?? 512_000;

    return getRepoMutex(cwd).runExclusive(
      () =>
        new Promise<TirionExecutionResult>((resolve) => {
          let stdout = "";
          let stderr = "";
          let timedOut = false;
          let settled = false;

          const child = spawn(this.bin, args, {
            cwd,
            env: scrubChildEnv(),
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
            shell: process.platform === "win32" && this.bin.endsWith(".cmd")
          });

          const finish = (
            exitCode: number | null,
            signal: NodeJS.Signals | null,
            error?: string
          ): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const endedAt = nowIso();
            const safeStdout = redactSecrets(stdout);
            const safeStderr = redactSecrets(stderr);
            let parsedResult: Record<string, unknown> | undefined;
            if ((options.format ?? this.defaultFormat) === "result-json" && safeStdout.trim()) {
              try {
                const candidate = JSON.parse(safeStdout) as unknown;
                if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
                  parsedResult = candidate as Record<string, unknown>;
                }
              } catch {
                // Keep raw stdout when CLI emits non-JSON diagnostics.
              }
            }
            resolve({
              executionId,
              command: this.bin,
              args: args.map((a, idx) => (args[idx - 1] === "--prompt" ? `<prompt:${a.length} chars>` : a)),
              cwd,
              startedAt,
              endedAt,
              durationMs: Date.now() - startMs,
              exitCode,
              signal,
              timedOut,
              stdout: safeStdout,
              stderr: safeStderr,
              ok: !timedOut && !error && exitCode === 0,
              ...(parsedResult ? { parsedResult } : {}),
              ...(error ? { error: redactSecrets(error) } : {})
            });
          };

          const timer = setTimeout(() => {
            timedOut = true;
            try {
              child.kill("SIGTERM");
            } catch {
              // Ignore if already exited.
            }
            setTimeout(() => {
              if (!settled) {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // Ignore if already exited.
                }
              }
            }, 3_000).unref();
          }, timeoutMs);

          child.stdout.on("data", (chunk: Buffer) => {
            if (stdout.length < maxBytes) {
              stdout += chunk.toString("utf8").slice(0, maxBytes - stdout.length);
            }
          });
          child.stderr.on("data", (chunk: Buffer) => {
            if (stderr.length < maxBytes) {
              stderr += chunk.toString("utf8").slice(0, maxBytes - stderr.length);
            }
          });
          child.on("error", (err) => {
            finish(null, null, `Failed to spawn ${this.bin}: ${err.message}`);
          });
          child.on("close", (code, signal) => {
            finish(
              code,
              signal,
              timedOut ? `Tirion process exceeded timeout (${timeoutMs} ms)` : undefined
            );
          });
        })
    );
  }
}
