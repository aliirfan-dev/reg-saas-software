import type { Database } from '@rag/database';
export async function assertRuntimeRole(db: Pick<Database, 'query'>) {
  try {
    const result = await db.query(
      `SELECT NOT EXISTS (
         SELECT FROM pg_roles r
         WHERE pg_has_role(current_user, r.oid, 'MEMBER') AND (
           r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
           OR r.oid IN (SELECT relowner FROM pg_class WHERE oid IN
             ('public.documents'::regclass, 'public.schema_migrations'::regclass))
           OR has_table_privilege(r.oid, 'public.schema_migrations', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
           OR has_any_column_privilege(r.oid, 'public.schema_migrations', 'SELECT,INSERT,UPDATE,REFERENCES')
         )
       ) AS safe`
    );
    if (result.rows[0]?.safe === true) return;
  } catch {
    /* Connection errors may include secret material. */
  }
  throw new Error('Production database runtime role check failed');
}
