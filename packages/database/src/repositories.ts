import type { ScopedClient } from './client.js';

export type TenantDocument = {
  id: string;
  tenant_id: string;
  filename: string;
  status: string;
};

/** All tenant data access accepts a ScopedClient created by withTenantScope. */
export class DocumentRepository {
  async findById(client: ScopedClient, id: string): Promise<TenantDocument | null> {
    const result = await client.query<TenantDocument>(
      'SELECT id, tenant_id, filename, status FROM documents WHERE id = $1 AND tenant_id = app_tenant_id() AND deleted_at IS NULL',
      [id]
    );
    return result.rows[0] ?? null;
  }

  async list(client: ScopedClient): Promise<TenantDocument[]> {
    const result = await client.query<TenantDocument>(
      'SELECT id, tenant_id, filename, status FROM documents WHERE tenant_id = app_tenant_id() AND deleted_at IS NULL ORDER BY created_at DESC'
    );
    return result.rows;
  }

  async markDeleting(client: ScopedClient, id: string): Promise<boolean> {
    const result = await client.query<{ id: string }>(
      "UPDATE documents SET status = 'deleting', updated_at = now() WHERE id = $1 AND tenant_id = app_tenant_id() AND deleted_at IS NULL RETURNING id",
      [id]
    );
    return result.rows.length === 1;
  }
}
