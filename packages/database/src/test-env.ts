import { loadRootEnv } from './migration-paths.js';

await loadRootEnv(import.meta.url);
