import { join } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb } from "./client";
import { isMain, loadEnv, REPO_ROOT } from "./env";

export async function runMigrations(url?: string) {
  const { db, close } = createDb(url);
  try {
    await migrate(db, { migrationsFolder: join(REPO_ROOT, "packages/db/migrations") });
  } finally {
    await close();
  }
}

if (isMain(import.meta.url)) {
  loadEnv();
  const urls = [process.env.DATABASE_URL, process.env.TEST_DATABASE_URL].filter(Boolean) as string[];
  for (const url of urls) {
    await runMigrations(url);
    console.log(`migrated ${url.replace(/:\/\/[^@]*@/, "://***@")}`);
  }
}
