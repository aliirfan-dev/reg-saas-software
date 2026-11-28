import assert from 'node:assert/strict';
import { URL } from 'node:url';
import process from 'node:process';
import console from 'node:console';
const { fetch, WebSocket } = globalThis;
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

// Run against the local acceptance servers. Leave identifiable trial workspaces intact.
const dbUrl = new URL(process.env.MIGRATION_DATABASE_URL);
const web = new URL(process.env.APP_BASE_URL),
  api = new URL(process.env.API_BASE_URL);
if (
  !dbUrl.pathname.startsWith('/rag_acceptance_') ||
  ![dbUrl, web, api].every((u) => ['localhost', '127.0.0.1'].includes(u.hostname))
)
  throw new Error('Local acceptance environment required');
const db = new pg.Client({ connectionString: dbUrl.href });
const profile = await mkdtemp(join(tmpdir(), 'signup-chrome-'));
const browser = spawn(
  process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  [
    '--headless=new',
    '--remote-debugging-port=0',
    '--disable-gpu',
    '--no-first-run',
    '--user-data-dir=' + profile,
    'about:blank'
  ],
  { stdio: 'ignore' }
);
let socket;
async function until(check) {
  for (let i = 0; i < 120; i++) {
    const value = await check();
    if (value) return value;
    await sleep(250);
  }
  throw new Error('Browser assertion timed out');
}
try {
  await db.connect();
  const port = await until(async () => {
    try {
      return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0];
    } catch {
      return false;
    }
  });
  const tabs = await (await fetch('http://localhost:' + port + '/json/list')).json();
  socket = new WebSocket(tabs.find((tab) => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let sequence = 0;
  const pending = new Map();
  socket.onmessage = (event) => {
    const packet = JSON.parse(event.data);
    if (packet.id) {
      pending.get(packet.id)?.(packet);
      pending.delete(packet.id);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      pending.set(++sequence, resolve);
      socket.send(JSON.stringify({ id: sequence, method, params }));
    }).then((packet) => {
      if (packet.error) throw new Error('Chrome command failed');
      return packet.result;
    });
  const evaluate = async (expression) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result
      .value;
  const signupPath = new URL('/register', web).href;
  const id = randomUUID(),
    email = 'signup-acceptance-' + id + '@example.invalid',
    password = randomUUID();
  const fill = async () => {
    await until(() =>
      evaluate(
        'document.querySelector("input[name=workspace]")!==null && document.querySelector("form button:enabled")!==null'
      )
    );
    await evaluate(
      '(()=>{const form=document.querySelector("form");for(const [k,v] of Object.entries(' +
        JSON.stringify({ workspace: 'Signup acceptance ' + id, email, password }) +
        '))form.elements[k].value=v;form.requestSubmit()})()'
    );
  };
  await send('Page.navigate', { url: signupPath });
  await until(() => evaluate('document.querySelector("form")!==null'));
  assert.equal(await evaluate('document.querySelector("form").checkValidity()'), false);
  await fill();
  await until(() =>
    evaluate(
      'location.pathname==="/dashboard" && document.body.innerText.includes("CLIENT DASHBOARD")'
    )
  );
  await send('Page.reload');
  await until(() => evaluate('document.body.innerText.includes("CLIENT DASHBOARD")'));
  const rows = await db.query(
    "SELECT u.password_hash LIKE '$argon2id$%' AS hashed,u.is_super_admin,m.role,t.status FROM users u JOIN tenant_memberships m ON m.user_id=u.id JOIN tenants t ON t.id=m.tenant_id WHERE u.email=$1 AND t.name=$2",
    [email, 'Signup acceptance ' + id]
  );
  assert.deepEqual(rows.rows, [
    { hashed: true, is_super_admin: false, role: 'client_owner', status: 'trial' }
  ]);
  const cookies = (await send('Network.getCookies', { urls: [web.href] })).cookies;
  assert.ok(cookies.some((c) => c.name === 'session' && c.httpOnly));
  assert.ok(cookies.some((c) => c.name === 'csrf'));
  await send('Page.navigate', { url: signupPath });
  await fill();
  await until(() =>
    evaluate('document.querySelector("[role=alert]")?.textContent.includes("Unable to create")')
  );
  const invalid = await fetch(new URL('/v1/auth/register', api), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ workspace: 'Invalid', email, password: 'short' })
  });
  assert.equal(invalid.status, 400);
  console.log(
    'PASS Chrome signup: validation, trial owner creation, Argon2id, session cookies, redirect, persistence and duplicate rejection'
  );
} finally {
  socket?.close();
  browser.kill();
  await db.end();
}
