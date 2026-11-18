import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { apiKeys, users, type DbOrTx, type User } from "@pooled/db";

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/** Create an API key; the plaintext is returned once and only its hash is stored. */
export async function createApiKey(db: DbOrTx, userId: string, label = "default"): Promise<string> {
  const key = `pk_${randomBytes(24).toString("base64url")}`;
  await db.insert(apiKeys).values({ userId, keyHash: hashApiKey(key), label });
  return key;
}

export async function userForApiKey(db: DbOrTx, key: string | undefined | null): Promise<User | null> {
  if (!key) return null;
  const [row] = await db
    .select({ user: users })
    .from(apiKeys)
    .innerJoin(users, eq(apiKeys.userId, users.id))
    .where(and(eq(apiKeys.keyHash, hashApiKey(key)), isNull(apiKeys.revokedAt)));
  return row?.user ?? null;
}
