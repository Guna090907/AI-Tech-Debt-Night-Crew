import { createHash, randomUUID } from "node:crypto";

export function nowIso(): string {
  return new Date().toISOString();
}

export function createRunId(prefix: string = "run"): string {
  const stamp = nowIso().replace(/[:.]/g, "-");
  const suffix = randomUUID().slice(0, 8);
  return `${prefix}-${stamp}-${suffix}`;
}

export function createExecutionId(prefix: string = "exec"): string {
  return `${prefix}-${randomUUID().slice(0, 12)}`;
}

export function createFingerprint(parts: readonly (string | number | undefined)[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(String(part ?? ""));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

export function createTaskId(fingerprint: string): string {
  return `task-${fingerprint.slice(0, 12)}`;
}
