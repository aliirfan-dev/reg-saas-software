import { createDatabase } from '@rag/database';
import { assertRuntimeRole } from '../release-check.js';
import { processBillingSchedule } from './schedule.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const db = createDatabase(process.env.DATABASE_URL);
try {
  await assertRuntimeRole(db);
  const result = await processBillingSchedule(db, Number(process.env.BILLING_NOTICE_DAYS ?? 7));
  console.log(JSON.stringify({ event: 'billing.schedule', ...result }));
  if (result.conflicts) process.exitCode = 1;
} catch {
  console.error(
    'Billing schedule failed; retry after checking database availability and subscription history.'
  );
  process.exitCode = 1;
} finally {
  await db.close();
}
