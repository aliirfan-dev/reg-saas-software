import { isIP } from 'node:net';
import { modelPricing } from './model-pricing.js';
import { serviceSettings, proxyPeers } from '../../../packages/shared/src/release.js';
import { z } from 'zod';

const Schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_BASE_URL: z.string().url(),
    API_BASE_URL: z.string().url(),
    DATABASE_URL: z.string().min(1),
    API_BIND_HOST: z
      .string()
      .refine((v) => isIP(v) > 0)
      .optional(),
    API_PORT: z.coerce.number().int().min(1).max(65535).optional(),
    TRUSTED_PROXY_IPS: z.string().optional().transform(proxyPeers),
    QUEUE_URL: z.string().url().optional(),
    STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
    LOCAL_STORAGE_PATH: z.string().min(1).optional(),
    S3_CREDENTIAL_MODE: z.enum(['static', 'default-chain', 'ecs-task-role']).default('static'),
    AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: z.string().optional(),
    S3_ENDPOINT: z.string().url().optional(),
    S3_REGION: z.string().min(1).optional(),
    S3_BUCKET: z.string().min(1).optional(),
    S3_ACCESS_KEY_ID: z.string().min(1).optional(),
    S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).optional()
  })
  .superRefine((value, context) => {
    if (value.STORAGE_DRIVER !== 's3') return;
    const required =
      value.S3_CREDENTIAL_MODE === 'static'
        ? (['S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const)
        : (['S3_REGION', 'S3_BUCKET'] as const);
    for (const key of required) {
      if (!value[key]?.trim())
        context.addIssue({ code: 'custom', path: [key], message: 'Required for S3 storage' });
    }
    if (
      value.S3_CREDENTIAL_MODE === 'ecs-task-role' &&
      value.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI !== undefined &&
      !/^\/v2\/credentials\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
        value.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI
      )
    ) {
      context.addIssue({
        code: 'custom',
        path: ['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'],
        message: 'Expected ECS task credential path'
      });
    }
    if (value.S3_ENDPOINT) {
      let endpoint: URL;
      try {
        endpoint = new URL(value.S3_ENDPOINT);
      } catch {
        return;
      }
      if (
        !['http:', 'https:'].includes(endpoint.protocol) ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash ||
        (value.NODE_ENV === 'production' && endpoint.protocol !== 'https:')
      )
        context.addIssue({
          code: 'custom',
          path: ['S3_ENDPOINT'],
          message: 'Use a plain HTTP(S) endpoint; production requires HTTPS'
        });
    }
  });
export type ApiConfig = z.infer<typeof Schema>;
export function loadConfig(env = process.env): ApiConfig {
  const result = Schema.safeParse(env);
  modelPricing(env.PROVIDER_PRICING_USD_MICROS_PER_MILLION);
  if (!result.success)
    throw new Error(
      'Invalid configuration: ' +
        result.error.issues.map((issue) => issue.path.join('.')).join(', ')
    );
  if (result.data.STORAGE_DRIVER === 's3' && result.data.S3_CREDENTIAL_MODE !== 'static') {
    for (const name of Object.keys(env)) {
      if (
        env[name] !== undefined &&
        ([
          'S3_ENDPOINT',
          'S3_ACCESS_KEY_ID',
          'S3_SECRET_ACCESS_KEY',
          'S3_SESSION_TOKEN',
          'AWS_ACCESS_KEY_ID',
          'AWS_SECRET_ACCESS_KEY',
          'AWS_SESSION_TOKEN',
          'AWS_SECURITY_TOKEN',
          'AWS_PROFILE',
          'AWS_DEFAULT_PROFILE',
          'AWS_SHARED_CREDENTIALS_FILE',
          'AWS_CONFIG_FILE'
        ].includes(name) ||
          (result.data.S3_CREDENTIAL_MODE === 'ecs-task-role' &&
            [
              'AWS_CONTAINER_CREDENTIALS_FULL_URI',
              'AWS_CONTAINER_AUTHORIZATION_TOKEN',
              'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
              'AWS_WEB_IDENTITY_TOKEN_FILE',
              'AWS_ROLE_ARN',
              'AWS_ROLE_SESSION_NAME',
              'AWS_EC2_METADATA_SERVICE_ENDPOINT',
              'AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE'
            ].includes(name)) ||
          /^AWS_ENDPOINT_URL(?:_|$)/.test(name))
      )
        throw new Error('Invalid configuration: ' + name);
    }
  }
  if (result.data.NODE_ENV === 'production') serviceSettings(env);
  return result.data;
}
