/* global process, fetch, WebSocket, console, URL, Buffer */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID, createHmac } from 'node:crypto';
import dns from 'node:dns';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';

if (process.env.MEMORY_BROWSER_SMOKE !== '1')
  throw new Error('Disposable memory browser acceptance only');
const originalLookup = dns.lookup;
dns.lookup = function (host, ...args) {
  return originalLookup.call(
    this,
    host === 'api.rag.test' || host === 'console.rag.test' ? '127.0.0.1' : host,
    ...args
  );
};
const app = new URL(process.env.APP_BASE_URL ?? '');
const api = new URL(process.env.API_BASE_URL ?? '');
if (
  app.protocol !== 'https:' ||
  app.hostname !== 'console.rag.test' ||
  api.protocol !== 'https:' ||
  api.hostname !== 'api.rag.test' ||
  !process.env.NODE_EXTRA_CA_CERTS
)
  throw new Error('Local production smoke origins and CA are required');

const chromePath =
  process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const profile = await mkdtemp(join(tmpdir(), 'rag-memory-chrome-'));
const screenshots = resolve(
  process.env.MEMORY_ACCEPTANCE_SCREENSHOTS ?? join(tmpdir(), 'rag-memory-acceptance')
);
await mkdir(screenshots, { recursive: true });
const chrome = spawn(
  chromePath,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-proxy-server',
    '--ignore-certificate-errors',
    '--host-resolver-rules=MAP console.rag.test 127.0.0.1,MAP api.rag.test 127.0.0.1,MAP site.rag.test 127.0.0.1',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    'about:blank'
  ],
  { stdio: 'ignore' }
);
let socket;
try {
  async function until(check, message = 'Chrome memory acceptance timed out', diagnostic) {
    for (let i = 0; i < 120; i++) {
      const result = await check();
      if (result) return result;
      await sleep(250);
    }
    const details = diagnostic ? await diagnostic() : undefined;
    throw new Error(message + (details ? ': ' + JSON.stringify(details) : ''));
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
  const browserErrors = [];
  let lastMemoryResponse;
  const memoryRequestIds = new Set();
  const entries = new Set();
  let recordedEntries = 0;
  const workflowRequestIds = new Set();
  let lastWorkflowResponse;
  socket.onmessage = (event) => {
    const packet = JSON.parse(event.data);
    if (
      packet.method === 'Network.requestWillBeSent' &&
      packet.params.request.method === 'POST' &&
      new URL(packet.params.request.url).pathname.endsWith('/workspace-entry')
    )
      entries.add(packet.params.requestId);
    if (
      packet.method === 'Network.responseReceived' &&
      entries.has(packet.params.requestId) &&
      packet.params.response.status === 200
    )
      recordedEntries++;
    if (packet.method === 'Runtime.exceptionThrown')
      browserErrors.push(packet.params.exceptionDetails.text);
    if (
      packet.method === 'Network.requestWillBeSent' &&
      ['POST', 'PATCH', 'DELETE'].includes(packet.params.request.method) &&
      /\/memories(?:\/[a-z0-9-]+)?$/i.test(new URL(packet.params.request.url).pathname)
    ) {
      memoryRequestIds.add(packet.params.requestId);
    }
    if (
      packet.method === 'Network.requestWillBeSent' &&
      packet.params.request.method === 'POST' &&
      new URL(packet.params.request.url).pathname.endsWith('/workflows/save')
    )
      workflowRequestIds.add(packet.params.requestId);
    if (
      packet.method === 'Network.responseReceived' &&
      memoryRequestIds.has(packet.params.requestId)
    )
      lastMemoryResponse = {
        status: packet.params.response.status,
        mimeType: packet.params.response.mimeType,
        url: new URL(packet.params.response.url).pathname
      };
    if (
      packet.method === 'Network.responseReceived' &&
      workflowRequestIds.has(packet.params.requestId)
    )
      lastWorkflowResponse = {
        status: packet.params.response.status,
        url: new URL(packet.params.response.url).pathname,
        mimeType: packet.params.response.mimeType,
        requestId: packet.params.requestId
      };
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
      if (packet.error) throw new Error('Chrome DevTools command failed: ' + method);
      return packet.result;
    });
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Network.enable');
  await send('Page.setLifecycleEventsEnabled', { enabled: true });
  let dialogOpen = false;
  socket.addEventListener('message', (event) => {
    const packet = JSON.parse(event.data);
    if (packet.method === 'Page.javascriptDialogOpening') dialogOpen = true;
  });
  const evaluate = async (expression) =>
    (
      await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true
      })
    ).result.value;
  const navigate = async (url) => {
    const navigation = await send('Page.navigate', { url });
    if (navigation.errorText) throw new Error('Chrome navigation failed: ' + navigation.errorText);
    if (navigation.loaderId) {
      await until(async () => {
        const frame = (await send('Page.getFrameTree')).frameTree.frame;
        return (
          frame.loaderId === navigation.loaderId &&
          (await evaluate('document.readyState === "complete"'))
        );
      });
    } else {
      await until(() => evaluate('document.readyState === "complete"'));
    }
  };
  const id = randomUUID();
  const email = 'memory-browser-' + id + '@example.invalid';
  const password = 'Memory-' + randomUUID() + '-aA1';
  const registration = await fetch(api.origin + '/v1/auth/register', {
    method: 'POST',
    headers: { origin: app.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ workspace: 'Memory browser ' + id, email, password })
  });
  assert.ok([200, 201].includes(registration.status), 'Disposable fixture registration');
  const sessionCookies = registration.headers.getSetCookie().map((line) => line.split(';', 1)[0]);
  const cookieHeader = sessionCookies.join('; ');
  const cookieValue = (name) =>
    sessionCookies.find((cookie) => cookie.startsWith(name + '='))?.slice(name.length + 1);
  assert.ok(cookieValue('csrf'), 'Registration should issue CSRF proof');
  const meResponse = await fetch(api.origin + '/v1/me', { headers: { cookie: cookieHeader } });
  assert.equal(meResponse.status, 200);
  const identity = await meResponse.json();
  const tenantId = identity.memberships[0]?.tenantId;
  assert.ok(tenantId, 'Registration should assign a workspace');

  // Use a checked loopback-only disposable DB connection for fixture setup. It avoids brittle
  // shell/PowerShell quoting and API rate limits while leaving product operations to Chrome.
  const databaseUrl = new URL(process.env.MEMORY_SMOKE_DATABASE_URL ?? '');
  assert.equal(databaseUrl.protocol, 'postgresql:');
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(databaseUrl.hostname));
  assert.equal(databaseUrl.pathname, '/web_smoke');
  const { Pool } = await import('pg');
  const fixturePool = new Pool({ connectionString: databaseUrl.href, max: 1 });
  const fixtureClient = await fixturePool.connect();
  let browserChatProviderId;
  try {
    await fixtureClient.query('BEGIN');
    await fixtureClient.query(
      "SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)",
      [tenantId, identity.userId]
    );
    await fixtureClient.query(
      `INSERT INTO agent_memories(tenant_id,memory_scope,owner_user_id,title,content,expires_at,consented_by,created_by)
       SELECT app_tenant_id(),'user',app_user_id(),
              'Pagination fixture '||lpad(g::text,3,'0'),
              'Browser fixture content '||g::text,
              now()+interval '30 days',app_user_id(),app_user_id()
         FROM generate_series(0,100) AS g`
    );
    await fixtureClient.query(
      "INSERT INTO support_agents(tenant_id,name,token_hash,scope) SELECT app_tenant_id(),label,encode(digest(gen_random_uuid()::text,'sha256'),'hex'),permission FROM (VALUES('Invoice reviewer','billing:read'),('Case reviewer','tickets:read'),('Case responder','tickets:escalate'),('Success reviewer','health:read'),('Pipeline reviewer','crm:read')) AS agents(label,permission)"
    );
    await fixtureClient.query(
      "INSERT INTO support_tickets(tenant_id,opened_by,request_id,subject,description,category) VALUES(app_tenant_id(),app_user_id(),gen_random_uuid(),'Escalation fixture','Browser acceptance','technical')"
    );
    await fixtureClient.query(
      "INSERT INTO leads(tenant_id,name,consented_at,created_at) SELECT app_tenant_id(),'Browser prospect '||g,now(),now()-g*interval '1 minute' FROM generate_series(1,21) g"
    );
    const provider = await fixtureClient.query(
      "INSERT INTO provider_credentials(tenant_id,kind,provider,model,encrypted_secret,encryption_key_id) VALUES(app_tenant_id(),'chat','gemini','browser-fixture-model',decode('00','hex'),'aes-256-gcm-v1') RETURNING id"
    );
    browserChatProviderId = provider.rows[0].id;
    await fixtureClient.query('COMMIT');
  } catch (error) {
    await fixtureClient.query('ROLLBACK');
    throw error;
  } finally {
    fixtureClient.release();
    await fixturePool.end();
  }

  for (const cookie of sessionCookies) {
    const equal = cookie.indexOf('=');
    const name = cookie.slice(0, equal);
    const value = cookie.slice(equal + 1);
    const result = await send('Network.setCookie', {
      name,
      value,
      url: app.origin + '/',
      path: '/',
      secure: true,
      httpOnly: name === 'session',
      sameSite: 'Lax'
    });
    assert.equal(result.success, true, 'Chrome must accept the temporary account cookie');
  }
  await navigate(new URL('/dashboard/memory', app).href);
  await until(() => evaluate('document.body.innerText.includes("Persistent memory")'));
  await until(() => evaluate('document.querySelectorAll(".memory-row").length === 100'));
  assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);

  const screenshot = async (width, height, name, mobile = false, scrollTarget) => {
    await send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile,
      screenWidth: width,
      screenHeight: height
    });
    if (scrollTarget)
      await evaluate(
        `document.querySelector(${JSON.stringify(scrollTarget)})?.scrollIntoView({block:"start"})`
      );
    await until(() => evaluate('document.documentElement.scrollWidth <= innerWidth'));
    const { data } = await send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: false
    });
    await writeFile(join(screenshots, name), Buffer.from(data, 'base64'));
  };
  await screenshot(1440, 1000, 'memory-1440.png');
  await screenshot(768, 1024, 'memory-768.png');
  await screenshot(390, 844, 'memory-390.png', true);
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
    screenWidth: 1440,
    screenHeight: 1000
  });
  await evaluate(
    `(()=>{const original=window.fetch.bind(window);window.__memoryPageResult=null;window.fetch=async(...args)=>{const response=await original(...args);if(String(args[0]).includes('/memories?'))window.__memoryPageResult={status:response.status,url:String(args[0]),body:await response.clone().text()};return response}})()`
  );

  await send('Page.bringToFront');
  // Server markup can appear before React attaches the pagination handler.
  // Wait for this specific control to hydrate, then use the real pointer.
  await until(
    () =>
      evaluate(
        `(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('Load more memories'));return !!b && Object.keys(b).some(k=>k.startsWith('__reactProps$') && typeof b[k]?.onClick==='function')})()`
      ),
    'Pagination did not hydrate',
    async () => ({
      errors: browserErrors.length,
      state: await evaluate(
        `({ready:document.readyState, rows:document.querySelectorAll('.memory-row').length, scripts:performance.getEntriesByType('resource').filter(e=>e.initiatorType==='script').length})`
      )
    })
  );
  await evaluate(
    'new Promise((resolve)=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))'
  );
  const moreButton = await evaluate(
    `(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent.includes('Load more memories'));if(!b)throw Error('pagination control missing');b.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const r=b.getBoundingClientRect();const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {x:r.x+r.width/2,y:r.y+r.height/2,disabled:b.disabled,hit:hit?.closest('button')===b,rect:{x:r.x,y:r.y,width:r.width,height:r.height},viewport:{width:innerWidth,height:innerHeight}}})()`
  );
  assert.equal(moreButton.disabled, false, 'Pagination control is enabled');
  assert.equal(moreButton.hit, true, 'Chrome pointer location resolves to the pagination button');
  await send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: moreButton.x,
    y: moreButton.y,
    button: 'left'
  });
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: moreButton.x,
    y: moreButton.y,
    button: 'left',
    clickCount: 1
  });
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: moreButton.x,
    y: moreButton.y,
    button: 'left',
    clickCount: 1
  });
  await until(
    () => evaluate('document.querySelectorAll(".memory-row").length === 101'),
    'Memory load-more did not append the second page',
    () =>
      evaluate(
        '({rows:document.querySelectorAll(".memory-row").length,error:document.querySelector("[role=alert]")?.innerText,button:[...document.querySelectorAll("button")].find(x=>x.textContent.includes("Load more"))?.innerText,result:window.__memoryPageResult})'
      )
  );
  // The fixture has 101 records; the browser confirms the second page appends exactly one row.
  const paginated = await evaluate('document.querySelectorAll(".memory-row").length');
  assert.equal(paginated, 101, 'Load-more appends the remaining record');
  const moreStatus = await evaluate('document.body.innerText.includes("Load more memories")');
  assert.equal(moreStatus, false, 'No extra page after all 101 rows are loaded');

  const fill = async (selector, value) => {
    const expression = `(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('missing '+${JSON.stringify(selector)});const p=e instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(p,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`;
    assert.equal(await evaluate(expression), true);
  };
  await fill('input[required]:not([type="datetime-local"])', 'Browser acceptance preference');
  await fill('textarea[required]', 'The browser acceptance fixture prefers concise answers.');
  await evaluate('(()=>document.querySelector("input[type=checkbox][required]").click())()');
  await evaluate(
    '(()=>{const f=[...document.querySelectorAll("form")].find(x=>x.querySelector("textarea[required]"));f.querySelector("button[type=submit],button:not([type])").click()})()'
  );
  await until(
    () => evaluate('!!document.querySelector(".success,[role=alert]")'),
    'Memory create did not finish',
    () =>
      evaluate(
        '({notice:document.querySelector(".success")?.innerText,error:document.querySelector("[role=alert]")?.innerText,title:document.querySelector("input[required]:not([type=datetime-local])")?.value,content:document.querySelector("textarea[required]")?.value,expires:document.querySelector("input[type=datetime-local]")?.value,consent:document.querySelector("input[type=checkbox][required]")?.checked,disabled:document.querySelector("button[type=submit],button:not([type])")?.disabled})'
      )
  );
  const saveState = await evaluate(
    '({text:document.body.innerText.slice(0,1600),success:[...document.querySelectorAll(".success")].map(e=>e.innerText),alerts:[...document.querySelectorAll("[role=alert]")].map(e=>e.innerText),title:document.querySelector("input[required]:not([type=datetime-local])")?.value,consent:document.querySelector("input[type=checkbox][required]")?.checked})'
  );
  assert.ok(
    saveState.success.some((message) => message.includes('Memory saved')),
    'The browser form should persist an approved memory: ' + JSON.stringify(saveState.alerts)
  );
  assert.equal(
    await evaluate('document.body.innerText.includes("Browser acceptance preference")'),
    true
  );

  await fill('input[type="search"]', 'Browser acceptance preference');
  await evaluate(
    '(()=>[...document.querySelectorAll("form")].find(f=>f.querySelector("input[type=search]")).requestSubmit())()'
  );
  await until(() => evaluate('document.querySelectorAll(".memory-row").length === 1'));
  await evaluate(
    'window.scrollTo(0,document.querySelector(".table").getBoundingClientRect().top+window.scrollY)'
  );
  await screenshot(1440, 1000, 'memory-list-1440.png');
  await screenshot(768, 1024, 'memory-list-768.png');
  await screenshot(390, 844, 'memory-list-390.png', true);
  await evaluate(
    '(()=>[...document.querySelectorAll(".memory-row button")].find(b=>b.textContent.trim()==="Edit").click())()'
  );
  await fill(
    'input[required]:not([type="datetime-local"])',
    'Edited browser acceptance preference'
  );
  await evaluate(
    '(()=>{document.querySelector("input[type=checkbox][required]").click();const f=[...document.querySelectorAll("form")].find(x=>x.querySelector("textarea[required]"));f.querySelector("button[type=submit],button:not([type])").click()})()'
  );
  await until(
    () => evaluate('document.body.innerText.includes("Memory updated")'),
    'Memory edit did not complete',
    async () => ({
      ...(await evaluate(
        '({error:document.querySelector("[role=alert]")?.innerText,title:document.querySelector("input[required]:not([type=datetime-local])")?.value,expires:document.querySelector("input[type=datetime-local]")?.value,consent:document.querySelector("input[type=checkbox][required]")?.checked})'
      )),
      response: lastMemoryResponse
    })
  );
  assert.equal(
    await evaluate('document.body.innerText.includes("Edited browser acceptance preference")'),
    true
  );
  const deleteClick = evaluate(
    '(()=>[...document.querySelectorAll(".memory-row button")].find(b=>b.textContent.trim()==="Delete").click())()'
  );
  await until(() => dialogOpen);
  await send('Page.handleJavaScriptDialog', { accept: true });
  await deleteClick;
  await until(() => evaluate('document.body.innerText.includes("Memory deleted")'));
  assert.equal(
    await evaluate('document.body.innerText.includes("Edited browser acceptance preference")'),
    false
  );

  const foreignId = randomUUID();
  const otherRegistration = await fetch(api.origin + '/v1/auth/register', {
    method: 'POST',
    headers: { origin: app.origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      workspace: 'Memory isolation ' + foreignId,
      email: `memory-isolation-${foreignId}@example.invalid`,
      password: 'Isolation-' + randomUUID() + '-zA3'
    })
  });
  assert.ok([200, 201].includes(otherRegistration.status));
  const otherCookies = otherRegistration.headers
    .getSetCookie()
    .map((line) => line.split(';', 1)[0]);
  const otherIdentity = await (
    await fetch(api.origin + '/v1/me', { headers: { cookie: otherCookies.join('; ') } })
  ).json();
  const otherTenant = otherIdentity.memberships[0]?.tenantId;
  assert.ok(otherTenant && otherTenant !== tenantId);
  const denied = await evaluate(
    `fetch(${JSON.stringify(`/api/tenants/${otherTenant}/memories`)},{credentials:'same-origin'}).then(r=>r.status)`
  );
  assert.equal(denied, 403, 'A browser session cannot list another tenant memories');

  const chatbots = await fetch(api.origin + `/v1/tenants/${tenantId}/chatbots`, {
    headers: { cookie: cookieHeader }
  });
  assert.equal(chatbots.status, 200);
  let bots = await chatbots.json();
  if (!bots.length) {
    const created = await fetch(api.origin + `/v1/tenants/${tenantId}/chatbots`, {
      method: 'POST',
      headers: {
        origin: app.origin,
        cookie: cookieHeader,
        'x-csrf-token': cookieValue('csrf'),
        'content-type': 'application/json'
      },
      body: JSON.stringify({ name: 'Memory consent acceptance' })
    });
    if (created.ok) bots = [await created.json()];
  }
  assert.ok(bots.length, 'Assistant creation must succeed');
  const clickControl = async (label) => {
    await until(() =>
      evaluate(
        `[...document.querySelectorAll("button,a")].some(b=>b.textContent.trim()===${JSON.stringify(label)}&&!b.disabled)`
      )
    );
    assert.equal(
      await evaluate(
        `(()=>{const el=[...document.querySelectorAll("button,a")].find(b=>b.textContent.trim()===${JSON.stringify(label)}&&!b.disabled);el.click();return true})()`
      ),
      true
    );
  };
  const hasText = (value) =>
    until(
      () => evaluate(`document.body.innerText.includes(${JSON.stringify(value)})`),
      'Missing visible text: ' + value
    );
  {
    const settingsPath = new URL('/dashboard/chatbots', app).href;
    await navigate(settingsPath);
    await until(() => evaluate('document.body.innerText.includes("Chatbots")'));
    await evaluate(
      "(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Edit settings').click())()"
    );
    await until(() => evaluate('document.body.innerText.includes("Edit assistant")'));
    await evaluate(
      'document.querySelector("#assistant-settings-title")?.scrollIntoView({block:"start"})'
    );
    await screenshot(1440, 1000, 'chatbot-settings-1440.png', false, '#assistant-settings-title');
    await screenshot(768, 1024, 'chatbot-settings-768.png', false, '#assistant-settings-title');
    await screenshot(390, 844, 'chatbot-settings-390.png', true, '#assistant-settings-title');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: 1440,
      screenHeight: 1000
    });
    const editedName = bots[0].name + ' browser edit';
    const editedWelcome = 'Browser-persisted welcome message';
    const editedLanguage = 'fr-CA';
    await fill(
      'section[aria-labelledby="assistant-settings-title"] input[maxlength="120"]',
      editedName
    );
    await fill(
      'section[aria-labelledby="assistant-settings-title"] input[maxlength="500"]',
      editedWelcome
    );
    await fill(
      'section[aria-labelledby="assistant-settings-title"] input[maxlength="32"]',
      editedLanguage
    );
    await evaluate(
      "(()=>{const e=document.querySelector('select[name=responseStyle]');if(!e)throw Error('response style field missing');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e,'concise');e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()"
    );
    await evaluate(
      "(()=>{const e=document.querySelector('select[name=chatProviderCredentialId]');if(!e)throw Error('chat provider field missing');Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e," +
        JSON.stringify(browserChatProviderId) +
        ");e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true})()"
    );
    await evaluate(
      "(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Save assistant settings').click())()"
    );
    await until(() => evaluate('document.body.innerText.includes("Assistant settings saved.")'));
    const verificationPool = new Pool({ connectionString: databaseUrl.href, max: 1 });
    const verificationClient = await verificationPool.connect();
    try {
      await verificationClient.query('BEGIN');
      await verificationClient.query(
        "SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)",
        [tenantId, identity.userId]
      );
      const saved = await verificationClient.query(
        'SELECT name,welcome_message,language,response_style,chat_provider_credential_id FROM chatbots WHERE id=$1 AND tenant_id=app_tenant_id()',
        [bots[0].id]
      );
      assert.deepEqual(
        saved.rows[0],
        {
          name: editedName,
          welcome_message: editedWelcome,
          language: editedLanguage,
          response_style: 'concise',
          chat_provider_credential_id: browserChatProviderId
        },
        'The browser save persisted every chatbot setting in the isolated PostgreSQL database'
      );
      await verificationClient.query(
        `INSERT INTO usage_records(tenant_id,chatbot_id,kind,outcome,provider,model,input_tokens,output_tokens,estimated_cost_micros,duration_ms)
         VALUES(app_tenant_id(),$1,'chat','succeeded','browser-fixture','fixture',12,8,1234,80),
               (app_tenant_id(),$1,'embedding','failed','browser-fixture','fixture',3,0,234,220)`,
        [bots[0].id]
      );
      await verificationClient.query('COMMIT');
    } catch (error) {
      await verificationClient.query('ROLLBACK');
      throw error;
    } finally {
      verificationClient.release();
      await verificationPool.end();
    }
    await navigate(settingsPath);
    await until(
      () => evaluate('document.body.innerText.includes(' + JSON.stringify(editedName) + ')'),
      'Reloaded chatbot list did not show the saved name',
      async () => ({
        url: await evaluate('location.href'),
        body: (await evaluate('document.body.innerText')).slice(0, 1600),
        chatbotNames: await evaluate(
          '[...document.querySelectorAll(".table b")].map(x=>x.innerText)'
        ),
        editor: await evaluate('document.querySelector("#assistant-settings-title")?.innerText'),
        browserErrors
      })
    );
    await evaluate(
      "(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Edit settings').click())()"
    );
    await until(() => evaluate('document.body.innerText.includes("Edit assistant")'));
    const persistedSettings = await evaluate(
      '(()=>({name:document.querySelector(\'section[aria-labelledby="assistant-settings-title"] input[maxlength="120"]\')?.value,welcome:document.querySelector(\'section[aria-labelledby="assistant-settings-title"] input[maxlength="500"]\')?.value,language:document.querySelector(\'section[aria-labelledby="assistant-settings-title"] input[maxlength="32"]\')?.value,responseStyle:document.querySelector("select[name=responseStyle]")?.value,chatProviderCredentialId:document.querySelector("select[name=chatProviderCredentialId]")?.value,overflow:document.documentElement.scrollWidth>innerWidth}))()'
    );
    assert.deepEqual(
      persistedSettings,
      {
        name: editedName,
        welcome: editedWelcome,
        language: editedLanguage,
        responseStyle: 'concise',
        chatProviderCredentialId: browserChatProviderId,
        overflow: false
      },
      'All assistant settings persist after a browser reload without horizontal overflow'
    );
    bots[0].name = editedName;
    const controls = [
      { label: 'Workspace memory', key: 'workspace_memory_enabled', notice: 'Workspace memory' },
      { label: 'Personal memory', key: 'personal_memory_enabled', notice: 'Personal memory' },
      {
        label: 'Opt-in extraction',
        key: 'auto_memory_capture_enabled',
        notice: 'Opt-in memory extraction'
      }
    ];
    for (const control of controls) {
      await navigate(settingsPath);
      const current = bots[0][control.key] === true;
      const label = `${control.label}: ${current ? 'On' : 'Off'}`;
      const visible = await evaluate('document.body.innerText');
      assert.ok(visible.includes(label), `${control.label} setting is visible`);
      await evaluate(
        `(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)}).click())()`
      );
      await until(
        () =>
          evaluate(
            `document.body.innerText.includes(${JSON.stringify(`${control.notice} ${current ? 'disabled' : 'enabled'} for ${bots[0].name}.`)})`
          ),
        `${control.label} setting update was not acknowledged`
      );
      await navigate(settingsPath);
      const persisted = await evaluate('document.body.innerText');
      assert.ok(
        persisted.includes(`${control.label}: ${current ? 'Off' : 'On'}`),
        `${control.label} setting persists after refresh`
      );
      bots[0][control.key] = !current;
    }
    await navigate(new URL(`/dashboard/chatbots/${bots[0].id}/diagnostics`, app).href);
    await until(() => evaluate('document.body.innerText.includes("Execution analytics")'));
    const analyticsText = await evaluate('document.body.innerText');
    assert.ok(analyticsText.includes('23 recorded tokens'));
    assert.ok(analyticsText.includes('150 ms average'));
    assert.ok(analyticsText.includes('1,468 recorded cost estimate'));
    await screenshot(1440, 1000, 'agent-analytics-1440.png');
    await screenshot(768, 1024, 'agent-analytics-768.png');
    await screenshot(390, 844, 'agent-analytics-390.png', true);
    for (const width of [1440, 768, 390]) {
      const height = width === 768 ? 1024 : width === 390 ? 844 : 1000;
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width === 390,
        screenWidth: width,
        screenHeight: height
      });
      assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true);
    }
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 1000,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: 1440,
      screenHeight: 1000
    });
    await navigate(new URL('/dashboard/memory', app).href);
    const instructionsPath = new URL(`/dashboard/chatbots/${bots[0].id}/instructions`, app).href;
    await navigate(instructionsPath);
    await until(() => evaluate('document.body.innerText.includes("Assistant instructions")'));
    const draftText = 'Browser-persisted owner instruction draft';
    await fill('textarea', draftText);
    await evaluate(
      `(()=>[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Save draft').click())()`
    );
    await until(() => evaluate('document.body.innerText.includes("Draft saved.")'));
    await navigate(instructionsPath);
    await until(() =>
      evaluate(`document.querySelector('textarea')?.value===${JSON.stringify(draftText)}`)
    );
    await screenshot(1440, 1000, 'agent-builder-1440.png');
    await screenshot(768, 1024, 'agent-builder-768.png');
    await screenshot(390, 844, 'agent-builder-390.png', true);
    await evaluate('(()=>document.querySelector("form.botform").requestSubmit())()');
    await until(() => evaluate('document.body.innerText.includes("Instructions published.")'));
    assert.equal(
      await evaluate('document.querySelector("textarea")?.value'),
      draftText,
      'Publishing applies the saved draft'
    );
    assert.equal(
      await evaluate('document.body.innerText.includes("Saved draft v")'),
      false,
      'Publishing removes the owner draft'
    );
    const historyPath = `/api/tenants/${tenantId}/chatbots/${bots[0].id}/revisions`;
    const beforeRollback = await evaluate(
      `fetch(${JSON.stringify(historyPath)}).then(r=>r.json())`
    );
    const rollbackTarget = beforeRollback.versions.find(
      (version) => version.configuration && version.revision < beforeRollback.versions[0].revision
    );
    assert.ok(rollbackTarget, 'a previous full configuration revision is available');
    await evaluate(
      `(()=>{window.confirm=()=>true;const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()===${JSON.stringify(`Restore version ${rollbackTarget.revision}`)});if(!b)throw Error('configuration restore control missing');b.closest('details').open=true;b.click();return true})()`
    );
    await until(() =>
      evaluate('document.body.innerText.includes("Previous assistant version restored.")')
    );
    const afterRollback = await evaluate(`fetch(${JSON.stringify(historyPath)}).then(r=>r.json())`);
    assert.deepEqual(
      afterRollback.versions[0].configuration,
      rollbackTarget.configuration,
      'Chrome restored the saved configuration and recorded a new revision'
    );
    await navigate(settingsPath);
    await evaluate('window.confirm=()=>true');
    await clickControl('Archive assistant');
    await hasText('Assistant archived.');
    await navigate(settingsPath);
    await hasText('Restore assistant');
    assert.equal(await evaluate('document.body.innerText.includes("Edit settings")'), false);
    await screenshot(1440, 1000, 'assistant-archive-1440.png', false, '.table');
    await screenshot(768, 1024, 'assistant-archive-768.png', false, '.table');
    await screenshot(390, 844, 'assistant-archive-390.png', true, '.table');
    await clickControl('Restore assistant');
    await hasText('Assistant restored.');
    await navigate(settingsPath);
    await hasText('Disabled');
    await clickControl('Enable');
    const source = await fetch(api.origin + `/v1/tenants/${tenantId}/knowledge-sources`, {
      method: 'POST',
      headers: {
        origin: app.origin,
        cookie: cookieHeader,
        'x-csrf-token': cookieValue('csrf'),
        'content-type': 'application/json'
      },
      body: JSON.stringify({ name: 'Chrome retrieval fixture', chatbotId: bots[0].id })
    });
    assert.equal(source.status, 201);
    const sourceId = (await source.json()).id;
    await navigate(settingsPath);
    await clickControl('Test assistant');
    await until(
      () =>
        evaluate(
          `[...document.querySelectorAll("select")].some(el=>el.value===${JSON.stringify(bots[0].id)})`
        ),
      'Test link did not select the restored assistant'
    );
    await until(
      () =>
        evaluate(
          `document.querySelector('select[name=sourceId] option[value="${sourceId}"]')!==null`
        ),
      'Expected assigned knowledge source'
    );
    assert.equal(
      await evaluate(
        `(()=>{const el=document.querySelector('select[name=sourceId]');el.closest('details').open=true;el.value="${sourceId}";el.dispatchEvent(new Event('change',{bubbles:true}));return true})()`
      ),
      true
    );
    await until(() =>
      evaluate('document.querySelector("details fieldset input[type=checkbox]")?.disabled===true')
    );
    await fill('form.composer textarea', 'Which passage matches?');
    await screenshot(1440, 1000, 'retrieval-1440.png', false, 'form.composer');
    await screenshot(768, 1024, 'retrieval-768.png', false, 'form.composer');
    await screenshot(390, 844, 'retrieval-390.png', true, 'form.composer');
    await clickControl('Ask chatbot');
    await until(
      () => evaluate('document.body.innerText.includes("Configure an embedding model")'),
      'Expected missing embedding configuration',
      () => evaluate('document.querySelector("p.notice")?.innerText')
    );
  }

  await navigate(new URL('/dashboard/workflows', app).href);
  await until(() => evaluate('document.body.innerText.includes("Workflow steps")'));
  const choosePolicy =
    '[...document.querySelectorAll("select")].find(el=>el.querySelector("option[value=review]"))';
  assert.equal(await evaluate(`(${choosePolicy}).value`), 'deny');
  await evaluate(
    `(()=>{const el=${choosePolicy};el.value="review";el.dispatchEvent(new Event('change',{bubbles:true}))})()`
  );
  await hasText('Workspace updated.');
  await navigate(new URL('/dashboard/workflows', app).href);
  await hasText('Workflow steps');
  assert.equal(await evaluate(`(${choosePolicy}).value`), 'review');
  await clickControl('Add assistant');
  const workflowName = 'Chrome visual workflow ' + randomUUID().slice(0, 8);
  await fill('form.stack input[maxlength="100"]', workflowName);
  await evaluate(
    '(()=>[...document.querySelectorAll(".workflow-add button")].find(b=>b.textContent.trim()==="Add condition").click())()'
  );
  await fill('fieldset.workflow-builder input[required]', 'refund');
  await evaluate(
    `(()=>{const original=window.fetch.bind(window);window.__workflowResult=null;window.fetch=async(...args)=>{const response=await original(...args);if(String(args[0]).includes('/workflows/save'))window.__workflowResult={status:response.status,body:await response.clone().text()};return response}})()`
  );
  await evaluate('(()=>document.querySelector("form.stack").requestSubmit())()');
  await until(
    () => evaluate(`document.body.innerText.includes(${JSON.stringify(workflowName)})`),
    'Visual workflow did not save',
    async () => {
      const page = await evaluate(
        '({alert:document.querySelector("[role=alert]")?.innerText,notice:document.querySelector("[role=status]")?.innerText,nodes:document.querySelectorAll(".workflow-node").length,result:window.__workflowResult})'
      );
      if (!lastWorkflowResponse) return page;
      const response = await send('Network.getResponseBody', {
        requestId: lastWorkflowResponse.requestId
      }).catch((error) => ({ error: String(error) }));
      const request = await send('Network.getRequestPostData', {
        requestId: lastWorkflowResponse.requestId
      }).catch(() => null);
      return {
        ...page,
        workflowStatus: lastWorkflowResponse.status,
        workflowUrl: lastWorkflowResponse.url,
        workflowMimeType: lastWorkflowResponse.mimeType,
        workflowError: response?.body ?? null,
        workflowBodyError: response?.error ?? null,
        workflowRequest: request?.postData ?? null
      };
    }
  );
  await evaluate(
    `(()=>{const row=[...document.querySelectorAll('.workflow-summary')].find(x=>x.querySelector('h3')?.textContent===${JSON.stringify(workflowName)});if(!row)throw Error('saved workflow row missing');[...row.querySelectorAll('button')].find(b=>b.textContent.trim()==='Edit').click()})()`
  );
  await until(() => evaluate('document.querySelectorAll(".workflow-node").length === 4'));
  await screenshot(1440, 1000, 'workflow-1440.png');
  await screenshot(768, 1024, 'workflow-768.png');
  await screenshot(390, 844, 'workflow-390.png', true);
  await evaluate(
    `(()=>[...document.querySelectorAll(".workflow-summary button")].find(b=>b.textContent.trim()==="Enable").click())()`
  );
  await until(() => evaluate('document.body.innerText.includes("Queue run")'));
  await fill('input[name="question"]', 'Acceptance-only queued workflow');
  await evaluate('(()=>document.querySelector("input[name=question]").form.requestSubmit())()');
  await until(() => evaluate('document.body.innerText.includes("queued · step 1")'));
  const workflowListResponse = await fetch(api.origin + `/v1/tenants/${tenantId}/workflows`, {
    headers: { cookie: cookieHeader }
  });
  assert.equal(workflowListResponse.status, 200);
  const workflowData = await workflowListResponse.json();
  const acceptedRun = workflowData.runs[0];
  assert.ok(acceptedRun?.id, 'The queued workflow run is persisted');
  const runMetricsPool = new Pool({ connectionString: databaseUrl.href, max: 1 });
  const runMetricsClient = await runMetricsPool.connect();
  try {
    await runMetricsClient.query('BEGIN');
    await runMetricsClient.query(
      "SELECT set_config('app.tenant_id',$1,true),set_config('app.user_id',$2,true)",
      [tenantId, identity.userId]
    );
    await runMetricsClient.query(
      `INSERT INTO usage_records(tenant_id,chatbot_id,agent_run_id,kind,outcome,provider,model,input_tokens,output_tokens,estimated_cost_micros,duration_ms)
       VALUES(app_tenant_id(),$1,$2,'chat','succeeded','browser-fixture','fixture',5,8,250,120),
             (app_tenant_id(),$1,$2,'embedding','failed','browser-fixture','fixture',2,0,0,180)`,
      [bots[0].id, acceptedRun.id]
    );
    await runMetricsClient.query('COMMIT');
  } catch (error) {
    await runMetricsClient.query('ROLLBACK');
    throw error;
  } finally {
    runMetricsClient.release();
    await runMetricsPool.end();
  }
  await evaluate(
    '(()=>[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Refresh status").click())()'
  );
  await until(() =>
    evaluate(
      `(()=>{const row=[...document.querySelectorAll('.workflow-summary')].find(x=>x.innerText.includes(${JSON.stringify('queued · step 1')}));return row?.innerText.includes('2 provider requests')&&row?.innerText.includes('15 recorded tokens')})()`
    )
  );
  assert.equal(
    await evaluate(
      `(()=>{const row=[...document.querySelectorAll('.workflow-summary')].find(x=>x.innerText.includes(${JSON.stringify('queued · step 1')}));return row?.innerText.includes('150 ms average')&&row?.innerText.includes('250 recorded cost estimate · micros')&&row?.innerText.includes('1 provider failure')})()`
    ),
    true,
    'Execution metrics reflect the run-scoped provider receipts'
  );
  await screenshot(1440, 1000, 'workflow-execution-1440.png', false, '#recent-executions');
  await screenshot(768, 1024, 'workflow-execution-768.png', false, '#recent-executions');
  await screenshot(390, 844, 'workflow-execution-390.png', true, '#recent-executions');
  await evaluate(
    '(()=>[...document.querySelectorAll(".workflow-summary button")].find(b=>b.textContent.trim()==="Cancel run").click())()'
  );
  await until(() => evaluate('document.body.innerText.includes("cancelled · step 1")'));
  await fill('input[name="question"]', 'Review pending assistant task');
  await clickControl('Queue run');
  await hasText('queued · step 1');
  const { createDatabase } = await import('../packages/database/src/index.ts');
  const { tickTenant } = await import('../apps/api/src/workflow-runtime.ts');
  const localDb = createDatabase(databaseUrl.href);
  let unexpectedCalls = 0;
  const tick = () =>
    tickTenant(localDb, tenantId, {
      answer: async () => {
        unexpectedCalls++;
        throw Error('No provider call authorized in browser test');
      }
    });
  try {
    await tick();
    await clickControl('Refresh status');
    await clickControl('Approve next step');
    await hasText('queued · step 2');
    await tick();
    await clickControl('Refresh status');
    await hasText('Approve assistant call');
    await hasText('Review pending assistant task');
    await screenshot(1440, 1000, 'assistant-policy-1440.png', false, '#recent-executions');
    await screenshot(768, 1024, 'assistant-policy-768.png', false, '#recent-executions');
    await screenshot(390, 844, 'assistant-policy-390.png', true, '#recent-executions');
    await clickControl('Approve assistant call');
    await hasText('queued · step 2');
    await clickControl('Cancel run');
    await hasText('cancelled · step 2');
    assert.equal(unexpectedCalls, 0);
  } finally {
    await localDb.close();
  }
  await evaluate('window.confirm=()=>true');
  await clickControl('Archive');
  await clickControl('Restore as paused');
  await hasText('paused · version 1');
  await navigate(new URL('/dashboard/workflows', app).href);
  await clickControl('New retrieval test');
  await hasText('Saved question');
  const caseName = 'Acceptance retrieval ' + randomUUID().slice(0, 8);
  await fill('form.stack input[maxlength="100"]', caseName);
  await fill('[name=testPrompt]', 'How long is the return window?');
  await fill('[name=expectedText]', '30 days');
  await fill('[name=expectedSource]', 'returns.pdf');
  await screenshot(1440, 1000, 'evaluation-1440.png', false, 'fieldset.workflow-builder');
  await screenshot(768, 1024, 'evaluation-768.png', false, 'fieldset.workflow-builder');
  await screenshot(390, 844, 'evaluation-390.png', true, 'fieldset.workflow-builder');
  await clickControl('Save paused version');
  await hasText(caseName);
  await navigate(new URL('/dashboard/workflows', app).href);
  await hasText(caseName);
  const caseRow = `[...document.querySelectorAll('.workflow-summary')].find(x=>x.querySelector('h3')?.textContent===${JSON.stringify(caseName)})`;
  await until(() =>
    evaluate(
      `(()=>{const b=[...${caseRow}.querySelectorAll('button')].find(b=>b.textContent.trim()==='Enable');if(!b)return false;b.click();return true})()`
    )
  );
  await hasText('Run retrieval test');
  assert.equal(
    await evaluate(`${caseRow}.querySelector('textarea[readonly]')?.value`),
    'How long is the return window?'
  );
  await clickControl('Run retrieval test');
  await hasText('queued · step 1');
  const checkDb = createDatabase(databaseUrl.href);
  try {
    await tickTenant(checkDb, tenantId, {
      answer: async () => {
        unexpectedCalls++;
        throw Error('Expected approval before evaluation');
      }
    });
    assert.equal(unexpectedCalls, 0);
    await clickControl('Refresh status');
    await hasText('Approve assistant call');
    await until(() =>
      evaluate(
        "document.querySelector('#recent-executions blockquote')?.innerText==='How long is the return window?'"
      )
    );
    await clickControl('Cancel run');
    await until(() => evaluate("!document.querySelector('#recent-executions blockquote')"));

    await navigate(new URL('/dashboard/workflows', app).href);
    await clickControl('New retrieval test');
    await hasText('Saved question');
    const another = 'Second ' + caseName;
    await fill('form.stack input[maxlength="100"]', another);
    await fill('[name=testPrompt]', 'Can I return a product?');
    await fill('[name=expectedText]', '30 days');
    await fill('[name=expectedSource]', 'returns.pdf');
    await clickControl('Save paused version');
    await hasText(another);
    await until(() =>
      evaluate(
        "(()=>{const x=[...document.querySelectorAll('.workflow-summary')].find(x=>x.querySelector('h3')?.textContent===" +
          JSON.stringify(another) +
          ");const b=[...x.querySelectorAll('button')].find(b=>b.textContent.trim()==='Enable'&&!b.disabled);if(!b)return false;b.click();return true})()"
      )
    );
    await hasText('Queue selected tests');
    await until(() =>
      evaluate("document.querySelectorAll('#evaluation-batch input:enabled').length===2")
    );
    await evaluate(
      "document.querySelectorAll('#evaluation-batch input').forEach(x=>x.click());window.confirm=()=>false"
    );
    await clickControl('Queue selected tests');
    await evaluate('window.confirm=()=>true');
    await clickControl('Queue selected tests');
    await hasText('Submitted 2 tests');
    await until(() =>
      evaluate("document.querySelectorAll('#recent-executions article strong').length>=2")
    );
    for (const width of [1440, 768, 390])
      await screenshot(
        width,
        width === 390 ? 844 : 1024,
        'batch-' + width + '.png',
        width === 390,
        '#evaluation-batch'
      );
    for (const count of [2, 1, 0]) {
      await until(() =>
        evaluate(
          "[...document.querySelectorAll('#recent-executions button')].filter(b=>b.textContent.trim()==='Cancel run').length===" +
            count
        )
      );
      if (count) await clickControl('Cancel run');
    }
  } finally {
    await checkDb.close();
  }
  await navigate(new URL('/dashboard/chatbots', app).href);
  await hasText('Create chatbot');
  await evaluate('window.confirm=()=>true');
  await clickControl('Delete');
  await hasText('This assistant has linked knowledge');
  await fill('form.botform input[maxlength="120"]', 'Chrome policy assistant');
  await evaluate(
    `(()=>{const el=document.querySelector('[name=assistantTemplate]');el.value="2";el.dispatchEvent(new Event('change',{bubbles:true}))})()`
  );
  await hasText('Answer from policy text only.');
  await clickControl('Create chatbot');
  await hasText('Assistant created.');
  await clickControl('Duplicate settings');
  await hasText('Chrome policy assistant (copy)');
  const copies = await (
    await fetch(api.origin + `/v1/tenants/${tenantId}/chatbots`, {
      headers: { cookie: cookieHeader }
    })
  ).json();
  const copy = copies.find((x) => x.name === 'Chrome policy assistant (copy)');
  assert.equal(copy.is_active, false);
  assert.equal(copy.response_style, 'concise');
  assert.match(copy.instructions, /Answer from policy text only/);
  await clickControl('Delete');
  await hasText('Assistant deleted.');
  await navigate(new URL('/dashboard/chatbots', app).href);
  await hasText('Chrome policy assistant');
  assert.equal(
    await evaluate('document.body.innerText.includes("Chrome policy assistant (copy)")'),
    false
  );

  const openAccess = async () => {
    await navigate(new URL('/dashboard/support', app).href);
    await hasText('External support agent access');
    await evaluate("document.querySelector('details.panel:has(article strong) summary').click()");
    await hasText('Invoice reviewer');
    await hasText('Case reviewer');
    await hasText('Success reviewer');
  };
  await openAccess();
  await evaluate('window.confirm=()=>true');
  await evaluate(
    "[...document.querySelectorAll('details.panel article')].find(row=>row.innerText.includes('Invoice reviewer')).querySelector('button').click()"
  );
  await hasText('One billing:read request authorized.');
  await clickControl('Hide and discard');
  await openAccess();
  await hasText('Revoke grant');
  assert.equal(
    await evaluate("document.querySelectorAll('details.panel input[type=password]').length"),
    0
  );
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'grants-' + width + '.png',
      width === 390,
      'details.panel:has(article strong)'
    );
  await clickControl('Revoke grant');
  await hasText('Access revoked.');
  await hasText('No pending grants.');
  await evaluate(
    "(()=>{const e=document.querySelector('details.panel select[name=target]');e.selectedIndex=1;e.dispatchEvent(new Event('change',{bubbles:true}));window.confirm=()=>true})()"
  );
  await clickControl('Authorize one escalation');
  await hasText('One tickets:escalate request authorized.');
  await clickControl('Hide and discard');
  await openAccess();
  await hasText('Revoke grant');
  assert.ok(
    await evaluate(
      "!![...document.querySelectorAll('details.panel article')].find(a=>a.innerText.includes('Ticket ') && a.innerText.includes('tickets:escalate') && a.innerText.includes('Revoke grant'))"
    )
  );
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'escalation-' + width + '.png',
      width === 390,
      'details.panel article:has(select[name=target])'
    );
  await clickControl('Revoke grant');
  await hasText('No pending grants.');
  await evaluate('window.confirm=()=>true');
  await evaluate(
    "[...document.querySelectorAll('details.panel article')].find(row=>row.innerText.includes('Pipeline reviewer')).querySelector('button').click()"
  );
  await hasText('One crm:read request authorized.');
  await clickControl('Hide and discard');
  await openAccess();
  await hasText('Revoke grant');
  await hasText('Lead counts by stage, due follow-ups and demo conversions. No contacts or notes.');
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'crm-consent-' + width + '.png',
      width === 390,
      'details.panel article:has(button[type=button])'
    );
  await clickControl('Revoke grant');
  await hasText('No pending grants.');
  for (const path of ['/dashboard', '/dashboard/workspace']) {
    const prior = recordedEntries;
    await navigate(new URL(path, app).href);
    await until(() => recordedEntries > prior, 'Workspace entry was not recorded');
  }
  await hasText('First recorded');
  await hasText('First saved assistant reply pending');
  assert.equal(
    await evaluate(
      "Array.from(document.querySelectorAll('#setup a')).filter(a=>new URL(a.href).searchParams.get('tenant')===" +
        JSON.stringify(tenantId) +
        ').length'
    ),
    7
  );
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'setup-' + width + '.png',
      width === 390,
      '#setup'
    );
  for (const [path, title] of [
    ['chatbots', 'Chatbots'],
    ['knowledge-base', 'Knowledge base'],
    ['playground', 'RAG playground']
  ]) {
    await navigate(new URL('/dashboard/' + path + '?tenant=' + otherTenant, app).href);
    await hasText('No tenant workspace is assigned.');
    await navigate(new URL('/dashboard/' + path + '?tenant=' + tenantId, app).href);
    await hasText(title);
    await until(() => evaluate('document.documentElement.scrollWidth <= innerWidth'));
  }
  await navigate(new URL('/dashboard/workspace/health', app).href);
  await hasText('Sessions observed in 30 days · 1');
  await hasText('2 measured · median 100 ms · p95 118 ms');
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'observations-' + width + '.png',
      width === 390,
      '#observations'
    );
  await hasText('Plan capacity');
  await hasText('Storage (bytes)');
  await hasText('Requests');
  await hasText('Tokens');
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'capacity-' + width + '.png',
      width === 390,
      'section.panel:has(dl.stack)'
    );
  await navigate(new URL('/dashboard/webhooks', app).href);
  await hasText('Signed webhooks');
  await until(() =>
    evaluate(
      "!!document.querySelector('select[name=event] option[value=\"support.escalated\"]') || [...document.querySelectorAll('select[name=event] option')].some(o=>o.value==='support.escalated')"
    )
  );
  await fill('input[name=endpoint]', 'https://example.com/escalations');
  await evaluate(
    "(()=>{const e=document.querySelector('select[name=event]');e.value='support.escalated';e.dispatchEvent(new Event('change',{bubbles:true}))})()"
  );
  await clickControl('Subscribe');
  await clickControl('Dismiss key');
  await hasText('support.escalated · Enabled');
  await evaluate('window.confirm=()=>true');
  await clickControl('Pause');
  await hasText('support.escalated · Paused');
  const watched = [
    'lead.follow_up_due',
    'document.indexed',
    'document.failed',
    'run.awaiting_approval',
    'usage.rate_limited',
    'quota.tokens_reached',
    'run.signal'
  ];
  for (const action of watched) {
    await fill('input[name=endpoint]', 'https://example.com/' + action);
    await evaluate(
      "(()=>{const e=document.querySelector('select[name=event]');e.value=" +
        JSON.stringify(action) +
        ";e.dispatchEvent(new Event('change',{bubbles:true}))})()"
    );
    await clickControl('Subscribe');
    await clickControl('Dismiss key');
    await hasText(action + ' · Enabled');
  }
  await navigate(app.origin + '/dashboard/webhooks');
  for (const action of watched) await hasText(action + ' · Enabled');
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'events-' + width + '.png',
      width === 390,
      'form.stack'
    );
  if (process.env.SMOKE_SETTLEMENT_KEY) {
    const pool = new Pool({ connectionString: databaseUrl.href, max: 1 });
    const c = await pool.connect();
    try {
      await c.query(
        "INSERT INTO plans(name,billing_interval,amount_cents,currency) VALUES('Browser checkout fixture','monthly',1750,'USD')"
      );
      const workspaceUrl = new URL('/dashboard/workspace', app).href;
      await navigate(workspaceUrl);
      await hasText('Business profile');
      await evaluate(
        "document.querySelector('details:has(input[name=contactPhone]) summary').click()"
      );
      await fill('input[name=contactPhone]', '+12025550101');
      await clickControl('Save business profile');
      await hasText('Send SMS code');
      await c.query('LISTEN smoke_phone');
      let sms;
      c.once('notification', (m) => {
        sms = JSON.parse(m.payload).code;
      });
      await evaluate("document.querySelector('input[name=smsConsent]').click()");
      await clickControl('Send SMS code');
      await hasText('Code sent.');
      await until(() => !!sms, 'No fixture SMS');
      await fill('input[name=smsCode]', sms);
      await clickControl('Verify phone');
      await hasText('Phone verified on');
      await navigate(workspaceUrl);
      await hasText('Phone verified on');
      await hasText('workspace phone verified');
      await hasText('customer profile updated');
      for (const width of [1440, 768, 390])
        await screenshot(
          width,
          width === 390 ? 844 : 1024,
          'phone-' + width + '.png',
          width === 390,
          'details:has(input[name=contactPhone])'
        );
      const billing = new URL('/dashboard/billing', app).href;
      await navigate(billing);
      await hasText('Compare plan capacity and pricing');
      await evaluate("document.querySelector('details:has(input[name=currency]) summary').click()");
      await fill('input[name=currency]', 'USD');
      await clickControl('Compare plans');
      await hasText('Browser checkout fixture');
      await evaluate('window.confirm=()=>true');
      await clickControl('Continue to checkout');
      await until(
        () => evaluate("location.hash==='#checkout-fixture'"),
        'Hosted checkout redirect missing'
      );
      await navigate(billing);
      await hasText('Checkout history');
      await hasText('pending');
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const { rows } = await c.query(
        "SELECT id FROM billing_checkouts WHERE tenant_id=app_tenant_id() AND state='pending'"
      );
      assert.equal(rows.length, 1);
      assert.equal(
        (await c.query('SELECT id FROM subscriptions WHERE tenant_id=app_tenant_id()')).rows.length,
        0
      );
      await c.query('COMMIT');
      const payload = JSON.stringify({
        eventId: randomUUID(),
        state: 'confirmed',
        tenantId,
        checkoutId: rows[0].id,
        externalId: rows[0].id,
        gateway: 'sandbox:smoke',
        money: { currency: 'USD', minorUnits: 1750 }
      });
      const response = await fetch(api.origin + '/v1/billing/settlement', {
        method: 'POST',
        headers: {
          signature: createHmac('sha256', process.env.SMOKE_SETTLEMENT_KEY)
            .update(payload)
            .digest('hex')
        },
        body: payload
      });
      assert.equal(response.status, 200);
      await navigate(billing);
      await hasText('settled');
      await hasText('active');
      await hasText('Download receipt for invoice');
      await navigate(workspaceUrl);
      await hasText('checkout settled');
      await hasText('payment recorded');
      for (const width of [1440, 768, 390])
        await screenshot(
          width,
          width === 390 ? 844 : 1024,
          'history-' + width + '.png',
          width === 390,
          '#history'
        );
      await navigate(billing);
      await hasText('Download receipt for invoice');
      const receipt = await evaluate(
        "fetch(document.querySelector('a[download^=receipt]').href).then(r=>r.json())"
      );
      assert.equal(receipt.received_minor, 1750);
      for (const width of [1440, 768, 390])
        await screenshot(
          width,
          width === 390 ? 844 : 1024,
          'checkout-' + width + '.png',
          width === 390,
          'section.panel:has(a[download^=receipt])'
        );
    } finally {
      c.release(true);
      await pool.end();
    }
  }
  if (process.env.SMOKE_SETTLEMENT_KEY) {
    await navigate(app.origin + '/dashboard/workflows?tenant=' + tenantId);
    await hasText('Workflow steps');
    await clickControl('Add signed notification');
    await hasText('Queue a signed run.signal event');
    await fill('form.stack input[maxlength="100"]', 'Signed handoff fixture');
    await clickControl('Save paused version');
    await hasText('Signed handoff fixture');
    await navigate(app.origin + '/dashboard/workflows?tenant=' + tenantId);
    await hasText('Signed handoff fixture');
    await evaluate(
      "Array.from(document.querySelectorAll('.workflow-summary')).find(row=>row.querySelector('h3')?.textContent==='Signed handoff fixture').querySelectorAll('button').forEach(b=>{if(b.textContent.trim()==='Edit')b.click()})"
    );
    await hasText('Queue a signed run.signal event');
    assert.equal(
      await evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Add signed notification').disabled"
      ),
      true
    );
    for (const width of [1440, 768, 390])
      await screenshot(
        width,
        width === 390 ? 844 : 1024,
        'signal-' + width + '.png',
        width === 390,
        '.workflow-node:nth-child(2)'
      );
    const demoDb = createDatabase(databaseUrl.href);
    try {
      const { handleDemos } = await import('../apps/api/src/prospect-demos.ts');
      const sender = { tenantId: otherTenant, userId: otherIdentity.userId };
      const receiver = { tenantId, userId: identity.userId };
      const leadId = (
        await demoDb.withTenantScope(sender, (c) =>
          c.query(
            'INSERT INTO leads(tenant_id,email,consented_at) VALUES(app_tenant_id(),$1,now()) RETURNING id',
            [email]
          )
        )
      ).rows[0].id;
      const offer = await handleDemos(
        demoDb,
        sender,
        'create',
        { leadId, website: 'https://docs.example.com/guide', days: 1, consent: true },
        async () => {
          throw Error('Unexpected conversion');
        },
        async (url) => ({ url, title: 'Browser demonstration' })
      );
      assert.equal(offer.status, 201);
      const { code, id: demoId } = await offer.json();
      await demoDb.withTenantScope(receiver, (c) =>
        c.query(
          'INSERT INTO workspace_email_verification(tenant_id,user_id,email,challenge_id,expires_at,verified_at) VALUES(app_tenant_id(),app_user_id(),$1,gen_random_uuid(),now(),now()) ON CONFLICT(tenant_id,user_id) DO UPDATE SET verified_at=now()',
          [email]
        )
      );
      await navigate(app.origin + '/dashboard/demos?tenant=' + tenantId);
      await hasText('Redeem a demo');
      await fill('form input[type=password]', code);
      await clickControl('Preview assistant');
      await hasText('Ask about Browser demonstration.');
      assert.equal(await evaluate("!!document.querySelector('#website-import')"), false);
      await clickControl('Create assistant in this workspace');
      await hasText('Destination: Browser demonstration');
      assert.equal(
        await evaluate("document.querySelector('#website-import input[name=url]').readOnly"),
        true
      );
      assert.equal(await evaluate("!!document.querySelector('#website-import select')"), false);
      await evaluate(
        "document.querySelectorAll('#website-import input[type=checkbox]').forEach(e=>e.click())"
      );
      await clickControl('Preview website');
      await hasText('2 pages ready for review');
      await clickControl('Import this page');
      await hasText('Queued for indexing. Check the knowledge base.');
      const docs = (scope) =>
        demoDb.withTenantScope(scope, (c) =>
          c.query(
            'SELECT b.is_active,d.filename FROM knowledge_sources k JOIN documents d ON d.tenant_id=k.tenant_id AND d.knowledge_source_id=k.id JOIN chatbots b ON b.id=k.chatbot_id AND b.tenant_id=k.tenant_id WHERE k.chatbot_id=$1 AND k.tenant_id=app_tenant_id()',
            [demoId]
          )
        );
      assert.deepEqual((await docs(receiver)).rows, [
        { is_active: false, filename: 'docs.example.com-guide.txt' }
      ]);
      assert.equal((await docs(sender)).rows.length, 0);
      for (const width of [1440, 768, 390])
        await screenshot(
          width,
          width === 390 ? 844 : 1024,
          'demo-import-' + width + '.png',
          width === 390,
          '#website-import'
        );
    } finally {
      await demoDb.close();
    }
    await navigate(app.origin + '/dashboard/knowledge-base?tenant=' + tenantId);
    await hasText('Import website text');
    await fill('#website-import input[name=url]', 'https://docs.example.com/guide');
    await evaluate(
      "document.querySelectorAll('#website-import input[type=checkbox]').forEach(e=>e.click())"
    );
    await clickControl('Preview website');
    await hasText('2 pages ready for review');
    assert.equal(
      await evaluate("document.querySelector('#website-import textarea').value"),
      'Guide\nReturns'
    );
    assert.equal(
      await evaluate("document.querySelectorAll('#website-import textarea')[1].value"),
      'Returns are accepted for fourteen days.'
    );
    await evaluate("document.querySelectorAll('#website-import article button')[1].click()");
    await hasText('Queued for indexing.');
    await hasText('docs.example.com-returns.txt');
    for (const width of [1440, 768, 390])
      await screenshot(
        width,
        width === 390 ? 844 : 1024,
        'import-' + width + '.png',
        width === 390,
        '#website-import'
      );
    await navigate(app.origin + '/dashboard/chatbots?tenant=' + tenantId);
    await hasText('Widget settings');
    await evaluate(
      "Array.from(document.querySelectorAll('.table button')).find(b=>b.textContent.trim()==='Widget settings'&&b.closest('section').querySelector('a[href*=playground]')).click()"
    );
    await hasText('Save allowed domains');
    const site = 'https://site.rag.test:' + Number(process.env.SMOKE_SITE_PORT);
    await fill(
      '.widget-settings textarea',
      'https://docs.example.com\n' + site + '\n' + app.origin
    );
    await clickControl('Save allowed domains');
    await hasText('Allowed domains saved.');
    const widgetBot = await evaluate(
      "document.querySelector('.embed-snippet').innerText.split('data-bot=\\\"')[1].split('\\\"')[0]"
    );
    await fill('#widget-check input', 'https://docs.example.com/' + widgetBot);
    await clickControl('Check installation');
    await hasText('Matching script found.');
    for (const width of [1440, 768, 390])
      await screenshot(
        width,
        width === 390 ? 844 : 1024,
        'installation-' + width + '.png',
        width === 390,
        '#widget-check'
      );
    await fill('#widget-runtime input', site + '/' + widgetBot);
    await clickControl('Start browser check');
    await hasText('Open your site within five minutes');
    await clickControl('Refresh startup status');
    await hasText('No report yet');
    const probeUrl = await evaluate("document.querySelector('#widget-runtime a').href");
    assert.equal(new URL(probeUrl).origin, site);
    const probe = await send('Target.createTarget', { url: probeUrl, background: true });
    await evaluate(
      "(()=>{const t=document.createElement('template');t.innerHTML=document.querySelector('.embed-snippet').innerText;const s=document.createElement('script');for(const a of t.content.firstChild.attributes)s.setAttribute(a.name,a.value);document.body.append(s)})()"
    );
    const shadow =
      "Array.from(document.body.children).find(n=>n.shadowRoot?.querySelector('#toggle'))?.shadowRoot";
    await until(
      () => evaluate(shadow + ".querySelector('#log')?.childElementCount>0"),
      'Widget greeting was not loaded'
    );
    await sleep(700);
    await until(async () => {
      await clickControl('Refresh startup status');
      await sleep(450);
      return evaluate(
        "document.querySelector('#widget-runtime').innerText.includes('Widget startup reported')"
      );
    }, 'No startup observation');
    await send('Target.closeTarget', { targetId: probe.targetId });
    for (const width of [1440, 768, 390])
      await screenshot(
        width,
        width === 390 ? 844 : 1024,
        'startup-' + width + '.png',
        width === 390,
        '#widget-runtime'
      );
    await evaluate(shadow + ".querySelector('#toggle').click()");
    await screenshot(390, 844, 'widget-live-390.png', true);
    await evaluate(shadow + ".querySelector('#toggle').click()");
  }
  // Separate disposable operator, never elevate the customer session.
  const colleague = randomUUID() + '@example.invalid';
  const adminPool = new Pool({ connectionString: databaseUrl.href, max: 1 });
  const operator = 'agent-operator-' + randomUUID() + '@example.invalid';
  const pass = randomUUID();
  try {
    const { hashPassword } = await import('../packages/security/src/passwords.ts');
    await adminPool.query(
      'INSERT INTO users(email,password_hash,is_super_admin) VALUES($1,$2,true)',
      [operator, await hashPassword(pass)]
    );
    await adminPool.query(
      'INSERT INTO users(email,password_hash,is_super_admin) VALUES($1,$2,true)',
      [colleague, await hashPassword(randomUUID())]
    );
  } finally {
    await adminPool.end();
  }
  const adminLogin = await fetch(api.origin + '/v1/auth/login', {
    method: 'POST',
    headers: { origin: app.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ email: operator, password: pass })
  });
  assert.ok(adminLogin.ok);
  for (const line of adminLogin.headers.getSetCookie()) {
    const [name, value] = line.split(';')[0].split('=');
    assert.ok(
      (
        await send('Network.setCookie', {
          name,
          value,
          url: app.origin + '/',
          path: '/',
          secure: true,
          httpOnly: name === 'session',
          sameSite: 'Lax'
        })
      ).success
    );
  }
  const operatorUrl = new URL('/dashboard/support?tenant=' + tenantId, app).href;
  await navigate(operatorUrl);
  await hasText('External support agent access');
  await evaluate("document.querySelector('details.panel:has(article strong) summary').click()");
  await hasText('Issue credential');
  await fill('details.panel input[name=name]', 'Acceptance operator');
  await evaluate(
    "(()=>{const s=document.querySelector('details.panel select[name=scope]');s.value='usage:read';s.dispatchEvent(new Event('change',{bubbles:true}))})()"
  );
  await clickControl('Issue credential');
  await hasText('Credential created.');
  await clickControl('Hide and discard');
  await hasText('Acceptance operator · usage:read');
  await evaluate('window.confirm=()=>true');
  await clickControl('Rotate credential');
  await clickControl('Hide and discard');
  await hasText('Replaces ');
  await navigate(operatorUrl);
  await evaluate("document.querySelector('details.panel:has(article strong) summary').click()");
  await hasText('Acceptance operator · Revoked');
  assert.equal(
    await evaluate("document.querySelectorAll('details.panel input[type=password]').length"),
    0
  );
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'rotation-' + width + '.png',
      width === 390,
      'details.panel:has(article strong)'
    );
  await evaluate('window.confirm=()=>true');
  await clickControl('Revoke agent');
  await hasText('Access revoked.');
  await until(() =>
    evaluate("!document.body.innerText.includes('Acceptance operator · usage:read')")
  );
  await clickControl('Escalation fixture');
  await hasText('Update routing');
  await evaluate(
    "(()=>{const s=document.querySelector('select[name=assignment]');s.value='assign';s.dispatchEvent(new Event('change',{bubbles:true}))})()"
  );
  await until(() => evaluate("!!document.querySelector('input[name=operator]')"));
  await fill('input[name=operator]', colleague);
  await clickControl('Update routing');
  await hasText('Assigned operator · ' + colleague);
  await navigate(await evaluate('location.href'));
  await hasText('Assigned operator · ' + colleague);
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'routing-' + width + '.png',
      width === 390,
      'section.panel:has(select[name=assignment])'
    );
  const caseUrl = await evaluate('location.href');
  await navigate(app.origin + '/dashboard/product-knowledge?edit=1');
  await hasText('Create article');
  await fill('input[name=slug]', 'smoke-guide');
  await fill('input[name=title]', 'Indexing checklist');
  await fill('textarea[name=body]', 'Inspect the processing status before retrying.');
  await evaluate(
    "(()=>{const e=document.querySelector('select[name=state]');e.value='published';e.dispatchEvent(new Event('change',{bubbles:true}))})()"
  );
  dialogOpen = false;
  const publish = clickControl('Save revision');
  await until(() => dialogOpen, 'Expected publication confirmation');
  await send('Page.handleJavaScriptDialog', { accept: true });
  await publish;
  await hasText('Revision history');
  await navigate(caseUrl);
  await hasText('Link to case');
  await fill('input[name=guides]', 'checklist');
  await clickControl('Search guides');
  await until(() =>
    evaluate(
      "location.search.includes('guides=checklist') && document.readyState==='complete' && !!document.querySelector('select[name=guide] option[value=smoke-guide]')"
    )
  );
  await evaluate(
    "(()=>{const e=document.querySelector('select[name=guide]');e.value='smoke-guide';e.dispatchEvent(new Event('change',{bubbles:true}))})()"
  );
  await clickControl('Link to case');
  await hasText('Guide linked.');
  for (const pair of sessionCookies) {
    const [name, value] = pair.split('=');
    assert.ok(
      (
        await send('Network.setCookie', {
          name,
          value,
          url: app.origin + '/',
          path: '/',
          secure: true,
          httpOnly: name === 'session',
          sameSite: 'Lax'
        })
      ).success
    );
  }
  await navigate(caseUrl);
  await hasText('Indexing checklist');
  assert.equal(
    await evaluate("!!document.querySelector('select[name=guide],select[name=assignment]')"),
    false
  );
  await evaluate(
    "Array.from(document.querySelectorAll('summary')).find(e=>e.textContent==='Recent case activity').click()"
  );
  await hasText('guide linked');
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'guides-' + width + '.png',
      width === 390,
      '#guides'
    );
  await clickControl('Indexing checklist');
  await hasText('Inspect the processing status before retrying.');
  await navigate(app.origin + '/dashboard/leads');
  await hasText('Next leads');
  await evaluate("document.querySelector('#scoring summary').click()");
  for (const [k, v] of Object.entries({ need: '40', budget: '30', authority: '20', timing: '10' }))
    await fill('#scoring input[name=' + k + ']', v);
  await clickControl('Save scoring');
  await hasText('Scoring policy · version 1');
  await clickControl('Next leads');
  await hasText('Browser prospect 21');
  await fill('textarea[name=notes]', 'Review onboarding');
  await fill('input[name=followUp]', '2020-01-01');
  await evaluate("document.querySelector('.table select[name=status]').value='qualified'");
  await evaluate(
    "document.querySelector('.table form details summary').click();document.querySelector('input[value=need]').click();document.querySelector('input[value=budget]').click()"
  );
  await clickControl('Save lead');
  await hasText('Lead saved.');
  await hasText('Recent changes');
  await fill('input[name=q]', 'prospect 21');
  await evaluate("document.querySelector('select[name=follow]').value='due'");
  await clickControl('Filter leads');
  await until(() =>
    evaluate(
      "location.search.includes('follow=due')&&document.readyState==='complete'&&document.querySelector('textarea[name=notes]')?.value==='Review onboarding'"
    )
  );
  await hasText('Browser prospect 21');
  assert.equal(
    await evaluate("document.querySelector('.table select[name=status]').value"),
    'qualified'
  );
  await evaluate("document.querySelector('.table summary').click()");
  await hasText('Follow-up 2020-01-01');
  await hasText('Lead score · 70/100');
  await evaluate("document.querySelector('.table form details summary').click()");
  await hasText('Budget confirmed · 30 pts');
  for (const width of [1440, 768, 390])
    await screenshot(
      width,
      width === 390 ? 844 : 1024,
      'leads-' + width + '.png',
      width === 390,
      '.table'
    );
  assert.deepEqual(browserErrors, [], 'No browser runtime errors');
  console.log(
    JSON.stringify({
      result: 'PASS',
      browser: 'Chrome headless in disposable profile',
      tenantIsolation: 'foreign tenant memory list returned 403',
      memoryManagement: 'create, search, edit, consent and delete exercised in browser',
      visualWorkflow:
        'created, enabled, queued, approved, cancelled, archived and restored a persisted workflow through the browser',
      assistantLifecycle: 'archived, restored disabled, enabled and opened in the playground',
      runAnalytics:
        'verified persisted request, token, estimated cost, latency and failure metrics',
      screenshots: [
        'capacity-1440.png',
        ...(process.env.SMOKE_SETTLEMENT_KEY
          ? [
              'checkout-1440.png',
              'history-1440.png',
              'history-768.png',
              'history-390.png',
              'checkout-768.png',
              'checkout-390.png',
              'phone-1440.png',
              'phone-768.png',
              'phone-390.png'
            ]
          : []),
        'capacity-768.png',
        'capacity-390.png',
        'rotation-1440.png',
        'rotation-768.png',
        'rotation-390.png',
        'grants-1440.png',
        'events-1440.png',
        'events-768.png',
        'events-390.png',
        'grants-768.png',
        'grants-390.png',
        'memory-1440.png',
        'memory-768.png',
        'memory-390.png',
        'memory-list-1440.png',
        'memory-list-768.png',
        'memory-list-390.png',
        'demo-import-1440.png',
        'demo-import-768.png',
        'demo-import-390.png',
        'startup-390.png',
        'startup-768.png',
        'startup-1440.png',
        'signal-390.png',
        'signal-768.png',
        'signal-1440.png',
        'workflow-1440.png',
        'evaluation-1440.png',
        'evaluation-768.png',
        'evaluation-390.png',
        'batch-1440.png',
        'batch-768.png',
        'batch-390.png',
        'workflow-768.png',
        'workflow-390.png',
        'workflow-execution-1440.png',
        'workflow-execution-768.png',
        'workflow-execution-390.png',
        'assistant-archive-1440.png',
        'assistant-archive-768.png',
        'assistant-archive-390.png',
        'assistant-policy-1440.png',
        'assistant-policy-768.png',
        'assistant-policy-390.png',
        'retrieval-1440.png',
        'retrieval-768.png',
        'retrieval-390.png',
        'chatbot-settings-1440.png',
        'chatbot-settings-768.png',
        'chatbot-settings-390.png',
        'agent-builder-1440.png',
        'agent-builder-768.png',
        'agent-builder-390.png',
        'agent-analytics-1440.png',
        'agent-analytics-768.png',
        'agent-analytics-390.png'
      ].map((name) => join(screenshots, name)),
      providerBackedAutomaticCapture:
        'UNVERIFIED: disposable smoke tenant has no provider credentials',
      errors: browserErrors.length
    })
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
