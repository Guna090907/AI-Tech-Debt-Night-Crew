import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AgentName, ExecutionLogEntry } from "../types.js";
import { createExecutionId, nowIso } from "../utils/ids.js";
import { redactSecrets } from "../utils/security.js";

function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(token|secret|password|api[_-]?key|authorization)/i.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v);
      }
    }
    return out;
  }
  return value;
}

export class ExecutionLog {
  readonly filePath: string;

  constructor(runsDir: string, fileName: string = "execution-log.jsonl") {
    this.filePath = join(runsDir, fileName);
    mkdirSync(dirname(this.filePath), { recursive: true });
  }

  record(entry: {
    runId: string;
    agent: AgentName;
    action: string;
    status: ExecutionLogEntry["status"];
    message: string;
    executionId?: string;
    taskId?: string;
    durationMs?: number;
    metadata?: Record<string, unknown>;
  }): ExecutionLogEntry {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const safe: ExecutionLogEntry = {
      timestamp: nowIso(),
      executionId: entry.executionId ?? createExecutionId(entry.agent),
      runId: entry.runId,
      agent: entry.agent,
      action: entry.action,
      status: entry.status,
      ...(entry.taskId ? { taskId: entry.taskId } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
      message: redactSecrets(entry.message),
      ...(entry.metadata ? { metadata: sanitizeValue(entry.metadata) as Record<string, unknown> } : {})
    };
    appendFileSync(this.filePath, `${JSON.stringify(safe)}\n`, "utf8");
    return safe;
  }

  readAll(filter?: { runId?: string; agent?: AgentName; status?: ExecutionLogEntry["status"]; limit?: number }): ExecutionLogEntry[] {
    if (!existsSync(this.filePath)) return [];
    const lines = readFileSync(this.filePath, "utf8").split(/\r?\n/).filter(Boolean);
    const items: ExecutionLogEntry[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as ExecutionLogEntry;
        if (filter?.runId && parsed.runId !== filter.runId) continue;
        if (filter?.agent && parsed.agent !== filter.agent) continue;
        if (filter?.status && parsed.status !== filter.status) continue;
        items.push(parsed);
      } catch {
        // Ignore truncated trailing line written during a hard kill.
      }
    }
    if (filter?.limit !== undefined && filter.limit > 0) {
      return items.slice(-filter.limit);
    }
    return items;
  }
}
