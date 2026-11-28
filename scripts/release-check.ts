import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { checkRelease } from '../apps/api/src/release-check.js';
const paths = process.argv.slice(2);
if (paths.length !== 4)
  throw new Error('Supply four protected environment files in web, API, worker, migration order');
const [web, api, worker, migration] = await Promise.all(
  paths.map(async (path) => parseEnv(await readFile(path, 'utf8')))
);
checkRelease(web!, api!, worker!, migration!);
console.info('Production role configuration is consistent. No services were contacted.');
