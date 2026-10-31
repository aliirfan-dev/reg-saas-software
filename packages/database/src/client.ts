import { Pool, type PoolClient, type QueryResultRow } from 'pg';

export type TenantScope = { tenantId: string; userId: string };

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
  withUserScope<T>(userId: string, operation: (client: ScopedClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

export type ScopedClient = {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[]
  ): Promise<{ rows: T[] }>;
};

export function createDatabase(connectionString: string): Database {
  const pool = new Pool({ connectionString });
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

function scoped(client: PoolClient): ScopedClient {
  return {
    query: <T extends QueryResultRow = QueryResultRow>(text: string, values?: readonly unknown[]) =>
      query<T>(client, text, values)
  };
}

async function query<T extends QueryResultRow>(
  client: Pool | PoolClient,
  text: string,
  values?: readonly unknown[]
): Promise<{ rows: T[] }> {
  const result = values ? await client.query<T>(text, [...values]) : await client.query<T>(text);
  return { rows: result.rows };
}
