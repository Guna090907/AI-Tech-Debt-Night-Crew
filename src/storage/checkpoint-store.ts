import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CorruptStoreFileError,
  readJsonFileOrQuarantine,
  readJsonFileSoft,
  writeFileAtomicSync,
  writeJsonFileGuarded
} from "@future-agi/omega-core";
import type { AgentWorkflowCheckpoint } from "@future-agi/omega-core";
import type { RecoveryEvent, SavedCheckpointEnvelope } from "../types.js";
import { nowIso } from "../utils/ids.js";

export interface CheckpointReadResult {
  readonly envelope?: SavedCheckpointEnvelope;
  readonly corruption?: CorruptStoreFileError;
}

/**
 * Crash-safe atomic checkpoint persistence built on @future-agi/omega-core's
 * atomic-json-file primitives (temp sibling + fsync + rename + corrupt quarantine).
 */
export class CheckpointStore {
  readonly dir: string;
  readonly latestFile: string;
  readonly historyFile: string;
  readonly recoveryFile: string;
  readonly completedTasksFile: string;

  constructor(checkpointsDir: string) {
    this.dir = checkpointsDir;
    this.latestFile = join(this.dir, "latest.json");
    this.historyFile = join(this.dir, "history.jsonl");
    this.recoveryFile = join(this.dir, "recovery.jsonl");
    this.completedTasksFile = join(this.dir, "completed-tasks.json");
    mkdirSync(this.dir, { recursive: true });
  }

  runCheckpointPath(runId: string): string {
    const safeId = runId.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(this.dir, `${safeId}.json`);
  }

  save(input: {
    runId: string;
    workflowId: string;
    workflowRunId: string;
    checkpoint: AgentWorkflowCheckpoint;
    completedTaskIds?: readonly string[];
    status?: SavedCheckpointEnvelope["status"];
  }): SavedCheckpointEnvelope {
    mkdirSync(this.dir, { recursive: true });
    const existingTasks = this.getCompletedTaskIds();
    const mergedTasks = Array.from(new Set([...existingTasks, ...(input.completedTaskIds ?? [])]));
    const status: SavedCheckpointEnvelope["status"] =
      input.status ??
      (input.checkpoint.phase === "finished"
        ? "finished"
        : input.checkpoint.phase === "failed"
          ? "failed"
          : input.checkpoint.phase === "waiting"
            ? "waiting"
            : "running");

    const envelope: SavedCheckpointEnvelope = {
      schemaVersion: 1,
      runId: input.runId,
      workflowId: input.workflowId,
      workflowRunId: input.workflowRunId,
      savedAt: nowIso(),
      completedTaskIds: mergedTasks,
      status,
      checkpoint: {
        id: input.checkpoint.id,
        phase: input.checkpoint.phase,
        superstep: input.checkpoint.superstep,
        createdAt: input.checkpoint.createdAt,
        completedNodeIds: [...input.checkpoint.completedNodeIds],
        scheduledNodeIds: [...input.checkpoint.scheduledNodeIds],
        matchedEdgeIds: [...input.checkpoint.matchedEdgeIds],
        nextNodeIds: [...input.checkpoint.nextNodeIds],
        state: input.checkpoint.state as Record<string, unknown>
      }
    };

    const runPath = this.runCheckpointPath(input.runId);
    writeJsonFileGuarded(runPath, envelope, 2);
    writeJsonFileGuarded(this.latestFile, envelope, 2);
    if (input.completedTaskIds && input.completedTaskIds.length > 0) {
      this.saveCompletedTaskIds(mergedTasks);
    }

    appendFileSync(
      this.historyFile,
      `${JSON.stringify({
        savedAt: envelope.savedAt,
        runId: envelope.runId,
        workflowRunId: envelope.workflowRunId,
        checkpointId: envelope.checkpoint.id,
        phase: envelope.checkpoint.phase,
        superstep: envelope.checkpoint.superstep,
        completedNodeIds: envelope.checkpoint.completedNodeIds,
        nextNodeIds: envelope.checkpoint.nextNodeIds,
        completedTaskCount: mergedTasks.length
      })}\n`,
      "utf8"
    );

    return envelope;
  }

  loadLatest(): CheckpointReadResult {
    const res = readJsonFileSoft(this.latestFile);
    if (res.corruption) {
      return { corruption: res.corruption };
    }
    if (!res.value || !isValidEnvelope(res.value)) {
      return {};
    }
    return { envelope: res.value };
  }

  loadByRunId(runId: string): SavedCheckpointEnvelope | undefined {
    const target = this.runCheckpointPath(runId);
    const raw = readJsonFileOrQuarantine(target);
    if (!raw || !isValidEnvelope(raw)) return undefined;
    return raw;
  }

  listCheckpoints(): SavedCheckpointEnvelope[] {
    if (!existsSync(this.dir)) return [];
    const files = readdirSync(this.dir).filter(
      (f) => f.endsWith(".json") && f !== "latest.json" && f !== "completed-tasks.json" && !f.includes(".corrupt-")
    );
    const results: SavedCheckpointEnvelope[] = [];
    for (const file of files) {
      const res = readJsonFileSoft(join(this.dir, file));
      if (res.value && isValidEnvelope(res.value)) {
        results.push(res.value);
      }
    }
    return results.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
  }

  getCompletedTaskIds(): string[] {
    const res = readJsonFileSoft(this.completedTasksFile);
    if (!res.value || !Array.isArray((res.value as { taskIds?: unknown }).taskIds)) {
      return [];
    }
    return (res.value as { taskIds: string[] }).taskIds.filter((x) => typeof x === "string");
  }

  markTaskCompleted(taskId: string): string[] {
    const ids = Array.from(new Set([...this.getCompletedTaskIds(), taskId]));
    this.saveCompletedTaskIds(ids);
    return ids;
  }

  private saveCompletedTaskIds(taskIds: readonly string[]): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileAtomicSync(
      this.completedTasksFile,
      `${JSON.stringify({ updatedAt: nowIso(), taskIds: [...taskIds] }, null, 2)}\n`
    );
  }

  recordRecovery(event: Omit<RecoveryEvent, "timestamp">): RecoveryEvent {
    mkdirSync(this.dir, { recursive: true });
    const full: RecoveryEvent = {
      timestamp: nowIso(),
      ...event
    };
    appendFileSync(this.recoveryFile, `${JSON.stringify(full)}\n`, "utf8");
    return full;
  }

  readRecoveryHistory(limit?: number): RecoveryEvent[] {
    if (!existsSync(this.recoveryFile)) return [];
    const lines = readFileSync(this.recoveryFile, "utf8").split(/\r?\n/).filter(Boolean);
    const events: RecoveryEvent[] = [];
    for (const line of lines) {
      try {
        events.push(JSON.parse(line) as RecoveryEvent);
      } catch {
        // Ignore truncated trailing line after crash.
      }
    }
    return limit && limit > 0 ? events.slice(-limit) : events;
  }

  readHistory(limit?: number): Array<Record<string, unknown>> {
    if (!existsSync(this.historyFile)) return [];
    const lines = readFileSync(this.historyFile, "utf8").split(/\r?\n/).filter(Boolean);
    const items: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        items.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore truncated trailing line after crash.
      }
    }
    return limit && limit > 0 ? items.slice(-limit) : items;
  }
}

function isValidEnvelope(value: unknown): value is SavedCheckpointEnvelope {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v.schemaVersion !== 1 || typeof v.runId !== "string" || !v.checkpoint || typeof v.checkpoint !== "object") {
    return false;
  }
  const cp = v.checkpoint as Record<string, unknown>;
  return (
    typeof cp.id === "string" &&
    typeof cp.phase === "string" &&
    typeof cp.superstep === "number" &&
    Array.isArray(cp.completedNodeIds) &&
    Array.isArray(cp.nextNodeIds) &&
    Boolean(cp.state && typeof cp.state === "object")
  );
}
