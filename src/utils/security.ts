import { existsSync, realpathSync, statSync } from "node:fs";
import { extname, relative, resolve, sep } from "node:path";

export const ALLOWED_EXTENSIONS = new Set<string>([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".py",
  ".java",
  ".go",
  ".rs",
  ".json",
  ".css",
  ".html"
]);

export const EXCLUDED_DIRS = new Set<string>([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".output",
  ".cache",
  ".scannerwork",
  ".tirion",
  ".omega",
  "out",
  "vendor",
  "__pycache__"
]);

const SECRET_FILENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /id_rsa/i,
  /id_ed25519/i,
  /credentials\.json$/i,
  /secrets?\.(json|ya?ml|toml|env)$/i,
  /\.npmrc$/i,
  /\.pypirc$/i
];

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /ghp_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /AIza[0-9A-Za-z\-_]{25,}/g,
  /squ_[A-Za-z0-9]{20,}/g,
  /sqp_[A-Za-z0-9]{20,}/g,
  /sqa_[A-Za-z0-9]{20,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /(Bearer\s+)[A-Za-z0-9._\-]{16,}/gi,
  /((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;]{8,}/gi
];

const SENSITIVE_ENV_KEY =
  /(TOKEN|SECRET|PASSWORD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH|COOKIE|ACCESS_KEY|SESSION)/i;

export function isExcludedDir(name: string): boolean {
  return EXCLUDED_DIRS.has(name);
}

export function isSecretFile(relativeOrBaseName: string): boolean {
  const normalized = relativeOrBaseName.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  if (base.toLowerCase() === ".env.example") return false;
  return SECRET_FILENAME_PATTERNS.some((re) => re.test(base));
}

export function isAllowedSourceFile(filePath: string): boolean {
  if (isSecretFile(filePath)) return false;
  const ext = extname(filePath).toLowerCase();
  return ALLOWED_EXTENSIONS.has(ext);
}

export function validateRepoPath(repoPath: string): string {
  const resolved = resolve(repoPath);
  if (!existsSync(resolved)) {
    throw new Error(`Repository path does not exist: ${resolved}`);
  }
  const real = realpathSync(resolved);
  const stats = statSync(real);
  if (!stats.isDirectory()) {
    throw new Error(`Repository path is not a directory: ${real}`);
  }
  return real;
}

export function assertInsideRepo(repoRoot: string, candidatePath: string): string {
  const root = realpathSync(resolve(repoRoot));
  const resolved = resolve(root, candidatePath);
  const rel = relative(root, resolved);
  if (rel.startsWith("..") || rel.includes(`..${sep}`) || rel === "..") {
    throw new Error(`Path escapes repository root: ${candidatePath}`);
  }
  if (existsSync(resolved)) {
    const real = realpathSync(resolved);
    const realRel = relative(root, real);
    if (realRel.startsWith("..") || realRel === "..") {
      throw new Error(`Symlink escapes repository root: ${candidatePath}`);
    }
    return real;
  }
  return resolved;
}

export function normalizeRelPath(repoRoot: string, filePath: string): string {
  return relative(repoRoot, filePath).replace(/\\/g, "/");
}

export function isProtectedOrRiskyFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").toLowerCase();
  if (isSecretFile(norm)) return true;
  if (norm.startsWith(".git/") || norm.startsWith(".github/workflows/")) return true;
  if (norm === "package-lock.json" || norm === "yarn.lock" || norm === "pnpm-lock.yaml") return true;
  if (norm.includes("migration") || norm.includes("schema.sql") || norm.includes("dockerfile")) return true;
  return false;
}

export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, (match, prefix?: string) => {
      if (prefix && match.startsWith(prefix)) {
        return `${prefix}[REDACTED]`;
      }
      return "[REDACTED]";
    });
  }
  return out;
}

export function scrubChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_KEY.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

export function sanitizeBranchSegment(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "task";
}
