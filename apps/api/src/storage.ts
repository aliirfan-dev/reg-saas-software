import { fromHttp } from '@aws-sdk/credential-provider-http';
import type { PrivateObjectStorage } from '@rag/rag';
import type { ApiConfig } from './config.js';
import { LocalPrivateStorage } from './local-storage.js';
import { S3PrivateStorage } from './s3-storage.js';

function validCredentialField(value: string | undefined): boolean {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function ecsTaskCredentials(relativeUri: string | undefined) {
  // ECS injects the task-specific path at startup, after offline manifest validation.
  if (!relativeUri) throw new Error('Missing AWS_CONTAINER_CREDENTIALS_RELATIVE_URI');
  const acquire = fromHttp({
    awsContainerCredentialsRelativeUri: relativeUri,
    // Bind all source options so the provider never reads alternate URIs or tokens from process.env.
    awsContainerCredentialsFullUri: '',
    awsContainerAuthorizationToken: '',
    awsContainerAuthorizationTokenFile: ''
  });
  return async () => {
    try {
      const credentials = await acquire();
      if (
        validCredentialField(credentials.accessKeyId) &&
        validCredentialField(credentials.secretAccessKey) &&
        validCredentialField(credentials.sessionToken) &&
        credentials.expiration &&
        credentials.expiration.getTime() > Date.now()
      )
        return credentials;
    } catch {
      // Endpoint error payloads may include sensitive values.
    }
    throw new Error('ECS task credentials unavailable');
  };
}

/** Selects one private store for both HTTP upload/delete paths and the worker. */
export function createPrivateStorage(config: ApiConfig): PrivateObjectStorage {
  if (config.STORAGE_DRIVER === 'local') return new LocalPrivateStorage(config.LOCAL_STORAGE_PATH);
  return new S3PrivateStorage(config.S3_BUCKET!, {
    region: config.S3_REGION!,
    ...(config.S3_CREDENTIAL_MODE === 'static'
      ? {
          credentials: {
            accessKeyId: config.S3_ACCESS_KEY_ID!,
            secretAccessKey: config.S3_SECRET_ACCESS_KEY!
          }
        }
      : { ignoreConfiguredEndpointUrls: true }),
    ...(config.S3_CREDENTIAL_MODE === 'ecs-task-role'
      ? { credentials: ecsTaskCredentials(config.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) }
      : {}),
    ...(config.S3_ENDPOINT ? { endpoint: config.S3_ENDPOINT } : {}),
    ...(config.S3_FORCE_PATH_STYLE === undefined
      ? {}
      : { forcePathStyle: config.S3_FORCE_PATH_STYLE === 'true' })
  });
}
