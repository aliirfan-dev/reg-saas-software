import { Client, Pool, type PoolClient, type QueryResultRow } from 'pg';

export type TenantScope = { tenantId: string; userId: string };

export type DocumentTransaction = <T>(
  operation: (client: ScopedClient) => Promise<T>
) => Promise<T>;

// Use the same key for worker ownership and short API scheduling transactions.
export const documentLockKey =
  "hashtextextended('document:' || $1::uuid::text || ':' || $2::uuid::text, 0)";

export type Database = {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[]
  ): Promise<{ rows: T[] }>;
  withTenantScope<T>(
    scope: TenantScope,
    operation: (client: ScopedClient) => Promise<T>
  ): Promise<T>;
  withTransaction<T>(operation: (client: ScopedClient) => Promise<T>): Promise<T>;
  withDocumentLock<T>(
    scope: TenantScope,
    documentId: string,
    operation: (transaction: DocumentTransaction) => Promise<T>
  ): Promise<T>;
  withUserScope<T>(userId: string, operation: (client: ScopedClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

export type ScopedClient = {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[]
  ): Promise<{ rows: T[] }>;
};

export function createDatabase(
  connectionString: string,
  limits: Pick<
    import('pg').PoolConfig,
    'connectionTimeoutMillis' | 'statement_timeout' | 'idle_in_transaction_session_timeout'
  > = {},
  onIdleError?: (error: Error) => void
): Database {
  const pool = new Pool({ connectionString, ...limits });
  if (onIdleError) {
    pool.on('error', onIdleError);
    pool.on('connect', (client) => client.on('error', onIdleError));
  }
  return {
    query: <T extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) =>
      query<T>(pool, text, values),
    async withTenantScope<T>(
      scope: TenantScope,
      operation: (client: ScopedClient) => Promise<T>
    ): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)",
          [scope.tenantId, scope.userId]
        );
        const result = await operation(scoped(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    async withTransaction<T>(operation: (client: ScopedClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await operation(scoped(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    async withDocumentLock(scope, documentId, operation) {
      // A dedicated session keeps waiting workers out of the pool used for metering.
      // Losing this session releases ownership and fences every subsequent document write.
      const client = new Client({ connectionString, keepAlive: true });
      client.on('error', () => {
        /* Pending and future queries reject on a disconnected session. */
      });
      await client.connect();
      try {
        await client.query('SELECT pg_advisory_lock(' + documentLockKey + ')', [
          scope.tenantId,
          documentId
        ]);
        return await operation(async (work) => {
          await client.query('BEGIN');
          try {
            await client.query(
              "SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)",
              [scope.tenantId, scope.userId]
            );
            const value = await work(scoped(client));
            await client.query('COMMIT');
            return value;
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          }
        });
      } finally {
        await client.end();
      }
    },
    async withUserScope<T>(
      userId: string,
      operation: (client: ScopedClient) => Promise<T>
    ): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
        const result = await operation(scoped(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end()
  };
}

function scoped(client: Client | PoolClient): ScopedClient {
  return {
    query: <T extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) =>
      query<T>(client, text, values)
  };
}

async function query<T extends QueryResultRow>(
  client: Pool | Client | PoolClient,
  text: string,
  values?: readonly unknown[]
): Promise<{ rows: T[] }> {
  const result = values ? await client.query<T>(text, [...values]) : await client.query<T>(text);
  return { rows: result.rows };
}
