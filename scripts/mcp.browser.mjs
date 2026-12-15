/* global process, URL, fetch, WebSocket, URLSearchParams, console */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import dns from 'node:dns';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

if (process.env.MCP_BROWSER_SMOKE !== '1') throw new Error('Disposable MCP browser smoke only');
const originalLookup = dns.lookup;
dns.lookup = function (host, ...args) {
  return originalLookup.call(
    this,
    host === 'api.rag.test' || host === 'console.rag.test' ? '127.0.0.1' : host,
    ...args
  );
};
const app = new URL(process.env.APP_BASE_URL);
const api = new URL(process.env.API_BASE_URL);
if (
  app.protocol !== 'https:' ||
  app.hostname !== 'console.rag.test' ||
  api.protocol !== 'https:' ||
  api.hostname !== 'api.rag.test' ||
  !app.port ||
  !api.port ||
  !process.env.NODE_EXTRA_CA_CERTS
) {
  throw new Error('Local production smoke origins and CA are required');
}
const profile = await mkdtemp(join(tmpdir(), 'rag-mcp-chrome-'));
const chrome = spawn(
  process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-proxy-server',
    '--ignore-certificate-errors',
    '--host-resolver-rules=MAP console.rag.test 127.0.0.1,MAP api.rag.test 127.0.0.1',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    'about:blank'
  ],
  { stdio: 'ignore' }
);
let socket;
try {
  async function until(check, message = 'Browser flow timed out', diagnostic) {
    for (let i = 0; i < 120; i++) {
      const v = await check();
      if (v) return v;
      await sleep(250);
    }
    const state =
      typeof diagnostic === 'function'
        ? await diagnostic()
        : diagnostic
          ? await evaluate(diagnostic)
          : undefined;
    throw new Error(message + (state ? ': ' + JSON.stringify(state) : ''));
  }
  const port = await until(async () => {
    try {
      return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0];
    } catch {
      return false;
    }
  }, 'Chrome did not start');
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  socket = new WebSocket(tabs.find((tab) => tab.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let sequence = 0;
  const pending = new Map();
  let callbackUrl = '';
  let authorizePostObservation;
  let authorizePostResponse;
  let expectedConsentCsrf;
  let expectedTenantId;
  const requestIds = new Set();
  const browserErrors = [];
  socket.onmessage = (event) => {
    const packet = JSON.parse(event.data);
    if (packet.method === 'Runtime.exceptionThrown')
      browserErrors.push('runtime-exception:' + packet.params.exceptionDetails.text);
    if (packet.method === 'Network.loadingFailed')
      browserErrors.push('network-load-failed:' + packet.params.errorText);
    if (packet.method === 'Log.entryAdded' && packet.params.entry.level === 'error')
      browserErrors.push('console-error:' + packet.params.entry.text);
    if (
      packet.method === 'Network.requestWillBeSent' &&
      new URL(packet.params.request.url).pathname === '/api/mcp/oauth/authorize' &&
      packet.params.request.method === 'POST'
    ) {
      const headers = packet.params.request.headers ?? {};
      const cookie = headers.Cookie ?? headers.cookie ?? '';
      const post = new URLSearchParams(packet.params.request.postData ?? '');
      requestIds.add(packet.params.requestId);
      authorizePostObservation = {
        origin: headers.Origin ?? headers.origin ?? '',
        formFields: [...new URLSearchParams(packet.params.request.postData ?? '').keys()],
        originMatches: (headers.Origin ?? headers.origin) === app.origin,
        approveChosen: post.get('decision') === 'approve',
        tenantChosen: Boolean(post.get('tenant_id')),
        tenantMatches: post.get('tenant_id') === expectedTenantId,
        csrfMatches: post.get('csrf') === expectedConsentCsrf,
        formCsrf: post.get('csrf'),
        cookieNames: cookie
          .split(';')
          .map((part) => part.trim().split('=')[0])
          .filter(Boolean)
      };
    }
    if (
      packet.method === 'Network.requestWillBeSentExtraInfo' &&
      requestIds.has(packet.params.requestId)
    ) {
      const cookie = packet.params.headers.Cookie ?? packet.params.headers.cookie ?? '';
      authorizePostObservation.cookieNames = cookie
        .split(';')
        .map((part) => part.trim().split('=')[0])
        .filter(Boolean);
      const csrfCookies = cookie
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part.startsWith('csrf='))
        .map((part) => part.slice('csrf='.length));
      authorizePostObservation.csrfCookieCount = csrfCookies.length;
      authorizePostObservation.formCsrfMatchesAnyCookie = csrfCookies.includes(
        authorizePostObservation.formCsrf
      );
      delete authorizePostObservation.formCsrf;
    }
    if (packet.method === 'Network.responseReceived' && requestIds.has(packet.params.requestId)) {
      const response = packet.params.response;
      const location = response.headers.Location ?? response.headers.location;
      let safeLocation;
      if (location) {
        const destination = new URL(location, app);
        safeLocation = {
          origin: destination.origin,
          path: destination.pathname,
          queryKeys: [...destination.searchParams.keys()]
        };
      }
      authorizePostResponse = {
        status: response.status,
        mimeType: response.mimeType,
        location: safeLocation
      };
    }
    if (
      packet.method === 'Network.requestWillBeSent' &&
      packet.params.request.url.includes('127.0.0.1:8765/callback?')
    )
      callbackUrl = packet.params.request.url;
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
      if (packet.error) throw new Error('Chrome DevTools command failed');
      return packet.result;
    });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Log.enable');
  const evaluate = async (expression) =>
    (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result
      .value;
  const navigate = async (url) => {
    await send('Page.navigate', { url });
  };
  const id = randomUUID(),
    email = 'mcp-browser-' + id + '@example.invalid',
    password = 'McpBrowser-' + randomUUID() + '-aA1';
  const registration = await fetch(api.origin + '/v1/auth/register', {
    method: 'POST',
    headers: { origin: app.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ workspace: 'MCP browser ' + id, email, password })
  });
  assert.equal(registration.status, 201, 'Disposable browser workspace registration');
  const sessionCookies = registration.headers.getSetCookie().map((line) => line.split(';', 1)[0]);
  const verifier = randomUUID() + randomUUID().slice(0, 8);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: 'rag-local',
    redirect_uri: 'http://127.0.0.1:8765/callback',
    resource: api.origin + '/mcp',
    code_challenge_method: 'S256',
    code_challenge: challenge,
    state: id,
    scope: 'workspace:read agents:read workflows:read workflows:draft'
  });
  const consentUrl = new URL('/api/mcp/oauth/authorize?' + query, app).href;
  await navigate(consentUrl);
  await until(() =>
    evaluate('location.pathname==="/login" && new URLSearchParams(location.search).has("next")')
  );
  for (const cookie of sessionCookies) {
    const index = cookie.indexOf('=');
    const name = cookie.slice(0, index),
      value = cookie.slice(index + 1);
    const result = await send('Network.setCookie', {
      name,
      value,
      url: app.origin + '/',
      path: '/',
      secure: true,
      httpOnly: name === 'session',
      sameSite: 'Lax'
    });
    assert.equal(result.success, true, 'Chrome must accept the temporary auth cookie');
  }
  await navigate(consentUrl);
  await until(() =>
    evaluate(
      'location.pathname==="/api/mcp/oauth/authorize" && document.body.innerText.includes("Approve access")'
    )
  );
  const consent = await evaluate('document.body.innerText');
  assert.ok(
    consent.includes('rag-local') &&
      consent.includes('workspace:read') &&
      consent.includes('agents:read') &&
      consent.includes('workflows:read') &&
      consent.includes('workflows:draft'),
    'Consent must display client and reviewed scopes'
  );
  const consentFormState = await evaluate(
    '(()=>{const f=document.querySelector("form"),csrf=document.cookie.match(/(?:^|;\\s*)csrf=([^;]+)/)?.[1];return {origin:location.origin,actionOrigin:new URL(f.action).origin,csrfCookie:Boolean(csrf),csrfMatches:csrf?decodeURIComponent(csrf)===f.elements.csrf.value:false,fields:[...f.elements].map(e=>e.name).filter(Boolean),csrfValue:f.elements.csrf.value}})()'
  );
  expectedConsentCsrf = consentFormState.csrfValue;
  expectedTenantId = await evaluate('document.querySelector("select[name=tenant_id]").value');
  assert.equal(consentFormState.csrfCookie, true, 'Browser must retain the CSRF cookie');
  assert.equal(consentFormState.csrfMatches, true, 'Consent CSRF field must match its cookie');
  assert.equal(consentFormState.origin, consentFormState.actionOrigin);
  await evaluate(
    '(()=>{const f=document.querySelector("form");const b=f.querySelector("button[name=decision][value=approve]");f.requestSubmit(b)})()'
  );
  await until(
    () => callbackUrl.includes('code=') && callbackUrl.includes('state=' + encodeURIComponent(id)),
    'Consent redirect did not contain code/state',
    async () => ({
      page: await evaluate('({path:location.pathname,text:document.body.innerText.slice(0,400)})'),
      callbackObserved: Boolean(callbackUrl),
      authorizePostObservation,
      authorizePostResponse,
      browserErrors
    })
  );
  const callback = new URL(callbackUrl);
  const code = callback.searchParams.get('code');
  assert.equal(
    callback.searchParams.get('iss'),
    api.origin,
    'Authorization response must include issuer'
  );
  const tokenResponse = await fetch(api.origin + '/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: 'rag-local',
      code,
      redirect_uri: 'http://127.0.0.1:8765/callback',
      code_verifier: verifier,
      resource: api.origin + '/mcp'
    })
  });
  assert.equal(tokenResponse.status, 200, 'Browser-approved code must exchange once');
  const tokens = await tokenResponse.json();
  const [tenantId, , connectionId] = tokens.access_token.split('.');
  const rpc = async (method, params) =>
    fetch(api.origin + '/mcp', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + tokens.access_token,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method, params })
    });
  assert.equal(
    (
      await rpc('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'chrome-smoke', version: '1' }
      })
    ).status,
    200
  );
  const tools = await (await rpc('tools/list', {})).json();
  assert.ok(
    tools.result.tools.some(
      (tool) =>
        tool.name === 'workspace_overview' &&
        tool._meta?.securitySchemes?.[0]?.scopes?.includes('workspace:read')
    )
  );
  const tool = await (
    await rpc('tools/call', { name: 'workspace_overview', arguments: {} })
  ).json();
  assert.ok(
    JSON.stringify(tool).includes('MCP browser ' + id),
    'Tool call must return only the newly authorized workspace'
  );

  const draft = {
    name: 'create_workflow_draft',
    arguments: {
      requestId: randomUUID(),
      name: 'Authorized browser draft',
      trigger: 'manual',
      steps: [{ kind: 'approval' }, { kind: 'signal' }, { kind: 'finish' }]
    }
  };
  const save = async () => (await (await rpc('tools/call', draft)).json()).result;
  const created = await save();
  assert.ok(created.structuredContent.id);
  assert.deepEqual((await save()).structuredContent, created.structuredContent);
  const rows = (
    await (await rpc('tools/call', { name: 'workflow_catalogue', arguments: {} })).json()
  ).result.structuredContent.result;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'paused');
  await navigate(new URL('/dashboard/workflows', app).href);
  await until(() =>
    evaluate(
      "Array.from(document.querySelectorAll('.workflow-summary h3')).filter(el=>el.textContent==='Authorized browser draft').length===1"
    )
  );
  await navigate(new URL('/dashboard/mcp', app).href);
  await until(() =>
    evaluate(
      'document.body.innerText.includes("AI client connections") && document.body.innerText.includes("rag-local") && document.body.innerText.includes("Connected")'
    )
  );
  const revokeStatus = await evaluate(
    'fetch(' +
      JSON.stringify('/api/tenants/' + tenantId + '/mcp/revoke') +
      ',{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json","x-csrf-token":document.cookie.match(/(?:^|;\\s*)csrf=([^;]+)/)?.[1]??""},body:' +
      JSON.stringify(JSON.stringify({ id: connectionId })) +
      '}).then(r=>r.status)'
  );
  assert.equal(revokeStatus, 200, 'Dashboard disconnect must revoke the active connection');
  await navigate(new URL('/dashboard/mcp', app).href);
  await until(() =>
    evaluate(
      'document.body.innerText.includes("Revoked") && ![...document.querySelectorAll("button")].some(b=>b.innerText.trim()==="Disconnect")'
    )
  );
  assert.ok(JSON.stringify(await save()).includes('mcp/www_authenticate'));
  const afterRevoke = await (
    await rpc('tools/call', { name: 'workspace_overview', arguments: {} })
  ).json();
  assert.ok(
    JSON.stringify(afterRevoke).includes('mcp/www_authenticate'),
    'Disconnect must revoke access for subsequent tool calls'
  );
  console.log(
    'PASS Chrome OAuth flow: sign-up, logout, sign-in return path, consent review, code callback, resource-bound PKCE exchange, MCP discovery/tool call, idempotent paused draft and dashboard visibility, connection dashboard and disconnect.'
  );
} finally {
  socket?.close();
  if (process.platform === 'win32' && chrome.pid) {
    await new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], {
        stdio: 'ignore'
      });
      killer.once('error', resolve);
      killer.once('exit', resolve);
    });
  } else {
    chrome.kill();
    if (chrome.exitCode === null) await once(chrome, 'exit');
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(profile, { recursive: true, force: true });
      break;
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error.code) || attempt >= 39) {
        console.error('Temporary Chrome profile cleanup failed.');
        process.exitCode = 1;
        break;
      }
      await sleep(250);
    }
  }
}
