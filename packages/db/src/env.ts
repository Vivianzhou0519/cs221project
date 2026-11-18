import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Repo root, resolved from this file so scripts work from any cwd. */
export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../..");

/** Load <repo>/.env without overriding variables already set (e.g. by vitest). */
export function loadEnv() {
  const path = join(REPO_ROOT, ".env");
  if (!existsSync(path)) return;
  const before = { ...process.env };
  process.loadEnvFile(path);
  for (const [k, v] of Object.entries(before)) process.env[k] = v;
  // Empty values in .env should read as unset.
  for (const [k, v] of Object.entries(process.env)) if (v === "") delete process.env[k];
}

/** True when the calling module is the process entry point (handles spaces in paths). */
export function isMain(metaUrl: string) {
  return !!process.argv[1] && fileURLToPath(metaUrl) === process.argv[1];
}
