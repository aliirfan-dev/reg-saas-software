import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { signEvent } from '../../apps/api/src/event-delivery.js';
import { eventType } from './verify-delivery.js';

it('receives application signatures in Python and survives retry, rollover and restart', () => {
  const key = randomBytes(32).toString('base64url'),
    next = randomBytes(32).toString('base64url'),
    tenant = randomUUID(),
    sub = randomUUID(),
    delivery = randomUUID();
  const event = {
    tenantId: tenant,
    eventId: randomUUID(),
    targetId: null,
    action: 'run.signal',
    occurredAt: new Date().toISOString()
  };
  function message(body = event, id = delivery, v = 1, delta = 0) {
    const ts = String(Math.floor(Date.now() / 1000) + delta);
    const raw = JSON.stringify(body);
    return [
      [
        ['X-Rag-Delivery', id],
        ['X-Rag-Subscription', sub],
        ['X-Rag-Time', ts],
        ['X-Rag-Version', String(v)],
        ['X-Rag-Signature', signEvent(v === 1 ? key : next, sub, id, String(v), ts, raw)]
      ],
      raw
    ];
  }
  const payload = {
    key,
    next,
    tenant,
    sub,
    delivery,
    good: message(),
    rotated: message(event, delivery, 2),
    invalid: [
      message({ ...event, tenantId: randomUUID() }),
      message({ ...event, action: 'support.opened' }),
      message({ ...event, eventId: randomUUID() }),
      message(event, randomUUID()),
      message(event, delivery, 1, -305),
      message({ ...event, ...{ sensitive: 'private' } })
    ],
    catalog: eventType.options.map((action) => [
      action,
      message({ ...event, eventId: randomUUID(), action }, randomUUID())
    ])
  };
  const proc = spawnSync(
    process.platform === 'win32' ? 'python' : 'python3',
    [
      '-I',
      '-B',
      '-c',
      `
import sys, json, tempfile, sqlite3, pathlib, runpy
Inbox=runpy.run_path("packages/webhook-receiver/rag_inbox.py")["Inbox"]
if not __debug__: raise RuntimeError("Python assertions must be enabled")
p=json.load(sys.stdin)
def bind(key='key',version=1,action="run.signal"):
    return Inbox(db,tenant_id=p["tenant"],subscription=p["sub"],action=action,key=p[key],version=version)
def receive(box,msg):
    return box.receive(msg[0], msg[1].encode())
def reject(msg):
    try:
        receive(box,msg)
    except ValueError as e:
        assert str(e) in {"INVALID_EVENT_BODY","INVALID_EVENT_SIGNATURE","EVENT_CONFLICT"}
    else:
        raise AssertionError("accepted invalid delivery")
with tempfile.TemporaryDirectory() as d:
    path=pathlib.Path(d)/"test.sqlite"
    db=sqlite3.connect(path,isolation_level=None)
    box=bind()
    headers,raw=p["good"]
    reject([headers,raw+" "])
    reject([headers+[headers[0]],raw])
    reject([headers+[["x-rag-schema","2"]],raw])
    assert box.pending() is None
    assert receive(box,p["good"])=="applied"
    db.close()
    db=sqlite3.connect(path,isolation_level=None)
    box=bind()
    assert receive(box,p["good"])=="duplicate"
    for msg in p["invalid"]:
        reject(msg)
    box=bind("next",2)
    reject(p["good"])
    assert receive(box,p["rotated"])=="duplicate"
    assert box.pending()==(p["delivery"],json.loads(raw))
    assert box.acknowledge(p["delivery"])
    assert not box.acknowledge(p["delivery"])
    assert receive(box,p["rotated"])=="duplicate"
    assert box.pending() is None
    for action,msg in p["catalog"]:
        assert receive(bind(action=action),msg)=="applied"
    db.close()
print("verified")
`
    ],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 10000
    }
  );
  expect(proc.status, proc.stderr).toBe(0);
  expect(proc.stdout.trim()).toBe('verified');
}, 15000);
