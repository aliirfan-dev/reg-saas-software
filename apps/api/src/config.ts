import { z } from 'zod';

const Schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_BASE_URL: z.string().url(),
  API_BASE_URL: z.string().url(),
  DATABASE_URL: z.string().min(1)
});
export type ApiConfig = z.infer<typeof Schema>;
export function loadConfig(env = process.env): ApiConfig {
  return Schema.parse(env);
}
