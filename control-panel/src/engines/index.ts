import type { EngineName } from "../meta.js";
import { mongoEngine } from "./mongo.js";
import { postgresEngine } from "./postgres.js";
import { redisEngine } from "./redis.js";
import type { Engine } from "./types.js";

export const engines: Record<EngineName, Engine> = {
  postgres: postgresEngine,
  mongo: mongoEngine,
  redis: redisEngine,
};

export async function closeEngines(): Promise<void> {
  await Promise.allSettled(Object.values(engines).map((e) => e.close()));
}
