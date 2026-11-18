import { runMigrations } from "@pooled/db";

export default async function setup() {
  await runMigrations(process.env.TEST_DATABASE_URL ?? "postgres://localhost:5432/pooled_test");
}
