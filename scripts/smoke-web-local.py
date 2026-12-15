"""Exercise a built production Next server over private local TLS with a disposable API/database.
Requires Python cryptography, Docker with pgvector:pg16 and redis:7-alpine, and pnpm.
No host DNS, global trust store, external provider or existing data is used.
"""
import contextlib
import base64
import datetime
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import uuid

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID

NAMES = ("console.rag.test", "api.rag.test", "site.rag.test")


def certificate(directory):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Loopback smoke fixture")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now - datetime.timedelta(minutes=1))
            .not_valid_after(now + datetime.timedelta(hours=1))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(x509.SubjectAlternativeName([x509.DNSName(n) for n in NAMES]), critical=False)
            .sign(key, hashes.SHA256()))
    pem, private = directory / "smoke.pem", directory / "private.pem"
    pem.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    private.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                          serialization.NoEncryption()))
    private.chmod(0o600)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(pem, private)
    return ctx, pem


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def proxy(stack, ctx, target, site=None):
    class Relay(http.server.BaseHTTPRequestHandler):
        def setup(self):
            # Chrome may preconnect without sending a handshake. Keep that wait
            # off the accept loop so parallel JS chunks can hydrate the page.
            self.request.settimeout(15)
            self.request.do_handshake()
            super().setup()

        def log_message(self, *args):
            pass

        def forward(self):
            if site:
                if self.command != "GET" or not re.fullmatch("/[a-f0-9-]{36}", self.path):
                    return self.send_error(404)
                console, api = site
                page = f'<!doctype html><body>Disposable customer page<script src="{console}/widget.js" data-bot="{self.path[1:]}" data-api="{api}"></script></body>'.encode()
                self.send_response(200)
                self.send_header("Content-Type","text/html")
                self.send_header("Content-Length",str(len(page)))
                self.end_headers()
                self.wfile.write(page)
                return
            headers = {k: v for k, v in self.headers.items() if k.lower() not in
                       ("connection", "x-forwarded-for", "forwarded", "transfer-encoding")}
            upstream = http.client.HTTPConnection("127.0.0.1", target, timeout=15)
            try:
                # Next forwards streamed POSTs with chunk framing. Decode the wire body
                # before handing it to HTTPConnection, which supplies Content-Length.
                self.connection.settimeout(15)
                encoding = self.headers.get("transfer-encoding", "").lower()
                if encoding:
                    if encoding != "chunked" or "content-length" in self.headers:
                        return self.send_error(400)
                    data = bytearray()
                    while True:
                        line = self.rfile.readline(1024)
                        if not line.endswith(b"\r\n"):
                            return self.send_error(400)
                        try:
                            size = int(line.split(b";", 1)[0].strip(), 16)
                        except ValueError:
                            return self.send_error(400)
                        if size < 0 or size + len(data) > 12 * 1024 * 1024:
                            return self.send_error(413)
                        data.extend(self.rfile.read(size))
                        if self.rfile.read(2) != b"\r\n":
                            return self.send_error(400)
                        if not size:
                            break
                    data = bytes(data)
                else:
                    data = self.rfile.read(int(self.headers.get("content-length", 0)))
                upstream.request(self.command, self.path, body=data or None, headers=headers)
                res = upstream.getresponse()
                self.send_response(res.status)
                for k, v in res.getheaders():
                    if k.lower() not in ("connection", "transfer-encoding", "server", "date"):
                        self.send_header(k, v)
                self.end_headers()
                self.wfile.write(res.read())
            except OSError:
                self.close_connection = True
            finally:
                upstream.close()

        do_OPTIONS = do_GET = do_POST = do_PATCH = do_DELETE = forward

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Relay)
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True, do_handshake_on_connect=False)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    stack.callback(srv.server_close)
    stack.callback(srv.shutdown)
    return srv.server_port


def main():
    pnpm = shutil.which("pnpm.cmd" if os.name == "nt" else "pnpm")
    release = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    if not Path("apps/web/.next/BUILD_ID").is_file():
        raise RuntimeError("Build @rag/web before running smoke verification")
    with contextlib.ExitStack() as stack:
        directory = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        ctx, pem = certificate(directory)
        client = ssl.create_default_context(cafile=str(pem))
        pg_password, runtime_password = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        test_encryption_key = base64.b64encode(secrets.token_bytes(32)).decode("ascii")
        safe = {k:v for k,v in os.environ.items() if k.upper() in
                ("PATH","SYSTEMROOT","TEMP","TMP","USERPROFILE","HOME","COMSPEC","PATHEXT","WINDIR","LOCALAPPDATA","APPDATA")}
        env = {**safe, "POSTGRES_PASSWORD": pg_password}
        engine = subprocess.check_output(["docker","context","inspect","--format","{{.Endpoints.docker.Host}}"],env=env,text=True).strip()
        if not (engine.startswith("npipe:////./pipe/") or engine.startswith("unix:///")):
            raise RuntimeError("Smoke fixtures require a local Docker socket")

        def docker(*args, **kw):
            return subprocess.check_output(["docker", *args], env=env, text=True, **kw).strip()
        def container(image, service_port, args):
            name = "rag-smoke-" + uuid.uuid4().hex
            docker("run", "--pull=never", "--rm", "-d", "--name", name, "-p",
                   "127.0.0.1::" + service_port, *args, image)
            stack.callback(docker, "stop", name)
            return name, docker("port", name, service_port).split(":")[-1]
        pg, pgport = container("pgvector/pgvector:pg16", "5432", ["--tmpfs", "/var/lib/postgresql/data",
                                    "-e", "POSTGRES_PASSWORD", "-e", "POSTGRES_DB=web_smoke"])
        _, redisport = container("redis:7-alpine", "6379", ["--tmpfs", "/data"])
        for _ in range(90):
            if subprocess.run(["docker","exec",pg,"pg_isready","-h","127.0.0.1","-U","postgres"],
                              capture_output=True).returncode == 0:
                break
            time.sleep(0.5)
        docker("exec","-i",pg,"psql","-v","ON_ERROR_STOP=1","-U","postgres","-d","web_smoke",
               input="CREATE ROLE rag_runtime LOGIN PASSWORD '" + runtime_password + "';")
        migration = "postgresql://postgres:" + pg_password + "@127.0.0.1:" + pgport + "/web_smoke"
        runtime_database = "postgresql://rag_runtime:" + runtime_password + "@127.0.0.1:" + pgport + "/web_smoke"
        upgrade = os.environ.get("SMOKE_UPGRADE") == "1"
        if upgrade:
            # Only the freshly created tmpfs cluster above can be targeted.
            historical = directory / "historical"
            historical.mkdir()
            baseline = int(os.environ.get("SMOKE_BASELINE","39"))
            if baseline not in (39,43,44,45,46,47,48,49,50,51,52,53,54,55,56):
                raise RuntimeError("Unsupported smoke baseline")
            for path in Path("packages/database/migrations").glob("*.sql"):
                if int(path.name.split("_")[0]) <= baseline:
                    (historical / path.name).write_bytes(path.read_bytes())
            subprocess.run(["node", "--import", "tsx", "--input-type=module", "-e",
                            "import {runMigrations} from './packages/database/src/migration-runner.ts'; await runMigrations(process.env.MIGRATION_DATABASE_URL,process.argv[1])",
                            str(historical)], env={**safe,"MIGRATION_DATABASE_URL":migration},check=True)
            def query(sql):
                return docker("exec","-i",pg,"psql","-XqAt","-v","ON_ERROR_STOP=1","-U","postgres","-d","web_smoke",input=sql)
            query(r"""
                INSERT INTO tenants(name,slug) VALUES('Upgrade','upgrade') RETURNING id AS tid \gset
                INSERT INTO users(email,password_hash,status) VALUES('upgrade@example.invalid','unused','active') RETURNING id AS uid \gset
                INSERT INTO support_agents(tenant_id,name,scope,token_hash)
                  VALUES(:'tid','Upgrade','account:read',gen_random_uuid()::text) RETURNING id AS aid \gset
                INSERT INTO support_grants(tenant_id,agent_id,granted_by,token_hash,purpose)
                  VALUES(:'tid',:'aid',:'uid',gen_random_uuid()::text,'account:read');
                INSERT INTO webhook_subscriptions(tenant_id,owner_id,endpoint,event_type,encrypted_key)
                  VALUES(:'tid',:'uid','https://upgrade.invalid','support.opened',uuid_send(gen_random_uuid()));
                INSERT INTO audit_logs(tenant_id,action,target_type,target_id) VALUES(:'tid','support.opened','ticket',gen_random_uuid());
            """)
            if baseline == 53:
                query("""INSERT INTO chatbots(tenant_id,name) SELECT id,'Legacy setup' FROM tenants WHERE slug='upgrade';""")
            snapshot = """SELECT md5(row(a.token_hash,a.scope,a.revoked_at,g.token_hash,g.purpose,g.expires_at,
                g.revoked_at,g.consumed_at,d.payload,d.state,d.event_id,s.encrypted_key)::text)
                FROM support_agents a JOIN support_grants g ON g.agent_id=a.id
                JOIN webhook_subscriptions s ON s.tenant_id=a.tenant_id JOIN webhook_deliveries d ON d.subscription_id=s.id"""
            before = query(snapshot)
            if len(before) != 32 or query("SELECT count(*) FROM schema_migrations") != str(baseline):
                raise RuntimeError("Missing upgrade fixture")
        subprocess.run([pnpm,"run","db:migrate"],env={**env,"MIGRATION_DATABASE_URL":migration},check=True,
                       stdout=subprocess.DEVNULL)
        if upgrade:
            expiry = "IS NULL" if baseline==39 else "=a.created_at+interval '1 hour'"
            if query(snapshot+" WHERE a.expires_at "+expiry+" AND a.replaces_id IS NULL") != before:
                raise RuntimeError("Upgrade changed an existing credential, grant or queued delivery")
            if query("SELECT count(*) FROM schema_migrations") != str(len(list(Path("packages/database/migrations").glob("*.sql")))):
                raise RuntimeError("Incomplete migration ledger")
            if baseline == 53 and query("SELECT step FROM workspace_milestones WHERE tenant_id=(SELECT id FROM tenants WHERE slug='upgrade')") != "chatbot":
                raise RuntimeError("Invalid historical setup evidence")
            print(f"PASS migration {baseline:03} to current, original scope, lifetime, grant and queued webhook preserved.")
            return
        # Exercise the one-shot entry point before any tests enqueue provider work.
        subprocess.run([pnpm,"run","workflows:tick"],env={**safe,"NODE_ENV":"test",
                       "APP_BASE_URL":"https://console.rag.test","API_BASE_URL":"https://api.rag.test",
                       "DATABASE_URL":runtime_database,"CREDENTIAL_ENCRYPTION_KEY":test_encryption_key},
                       check=True,timeout=60)
        print("PASS workflow scheduler command on fresh disposable database.",flush=True)
        subprocess.run([pnpm,"run","events:tick"],env={**safe,"NODE_ENV":"test",
                       "APP_BASE_URL":"https://console.rag.test","API_BASE_URL":"https://api.rag.test",
                       "DATABASE_URL":runtime_database,"CREDENTIAL_ENCRYPTION_KEY":test_encryption_key},
                       check=True,timeout=60)
        print("PASS signed event scheduler command on fresh disposable database.",flush=True)
        if os.environ.get("MEMORY_BROWSER_ONLY") != "1":
            test_filter = os.environ.get("SMOKE_TEST_FILE")
            # Invoke the same installed runner without keeping pnpm and its shell in memory.
            test_command = ["node","node_modules/vitest/vitest.mjs","run"] + ([test_filter] if test_filter else []) + ["--maxWorkers=1"]
            subprocess.run(test_command,
                           env={**env,"DATABASE_URL":runtime_database,"MIGRATION_DATABASE_URL":migration,
                                "QUEUE_URL":"redis://127.0.0.1:"+redisport+"/1","NODE_ENV":"test",
                                "CREDENTIAL_ENCRYPTION_KEY":test_encryption_key},check=True)
            if os.environ.get("SMOKE_TEST_ONLY") == "1":
                print("PASS isolated PostgreSQL/Redis focused test run.")
                return
        webport, apiport = port(), port()
        while webport == apiport:
            apiport = port()
        webtls, apitls = proxy(stack,ctx,webport), proxy(stack,ctx,apiport)
        console, api = "https://"+NAMES[0]+":"+str(webtls), "https://"+NAMES[1]+":"+str(apitls)
        def start(cmd, child_env):
            p = subprocess.Popen(cmd, env=child_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            def stop():
                if p.poll() is None:
                    p.terminate()
                    try: p.wait(timeout=8)
                    except subprocess.TimeoutExpired: p.kill(); p.wait()
            stack.callback(stop)
            return p
        base = {"APP_BASE_URL":console,"API_BASE_URL":api}
        settlement = {"SMOKE_SETTLEMENT_KEY": secrets.token_hex(32)} if os.environ.get("SMOKE_CHECKOUT")=="1" else {}
        start(["node","--import","tsx","scripts/checkout-smoke.mjs" if settlement else "apps/api/src/server.ts"],{**env,**base,**settlement,"NODE_ENV":"development",
              "CREDENTIAL_ENCRYPTION_KEY":test_encryption_key,
              "API_BIND_HOST":"127.0.0.1","API_PORT":str(apiport),"STORAGE_DRIVER":"local",
              "MAIL_DRIVER":"development","LOCAL_STORAGE_PATH":str(directory/"storage"),
              "DATABASE_URL":"postgresql://rag_runtime:"+runtime_password+"@127.0.0.1:"+pgport+"/web_smoke",
              "QUEUE_URL":"redis://127.0.0.1:"+redisport+"/1"})
        hosts = directory/"hosts.cjs"
        hosts.write_text("const dns=require('node:dns'), original=dns.lookup;dns.lookup=function(h,...a){return original.call(this,h==='api.rag.test'?'127.0.0.1':h,...a)}")
        web = start(["node","--require",str(hosts),"apps/web/node_modules/next/dist/bin/next","start",
                     "apps/web","--hostname","127.0.0.1","--port",str(webport)],{**safe,**base,
              "NODE_ENV":"production","NODE_EXTRA_CA_CERTS":str(pem),"WEB_BIND_HOST":"127.0.0.1",
              "RELEASE_ID":release,"NEXT_TELEMETRY_DISABLED":"1"})
        def request(path, method="GET", payload=None, cookies="", origin=console, host=NAMES[0], tls=webtls):
            conn=http.client.HTTPSConnection(host,tls,context=client,timeout=15)
            conn._create_connection=lambda addr,*a,**kw:socket.create_connection(("127.0.0.1",addr[1]),*a,**kw)
            try:
                conn.request(method,path,json.dumps(payload) if payload is not None else None,
                             {"origin":origin,"content-type":"application/json","cookie":cookies})
                r=conn.getresponse()
                return r.status,r.read().decode("utf-8","replace"),r.getheaders()
            finally: conn.close()
        for _ in range(100):
            if web.poll() is not None: raise RuntimeError("Production web startup exited")
            try:
                if request("/login")[0]==200 and request("/v1/me",host=NAMES[1],tls=apitls)[0]==401: break
            except (OSError,http.client.HTTPException): pass
            time.sleep(0.3)
        else: raise RuntimeError("Local web/API startup did not become ready")
        status,html,_=request("/login")
        assert status==200
        asset=re.search(r'(/_next/static/[^" ]+?\.js)',html)
        assert asset and request(asset[1])[0]==200
        assert request("/dashboard")[0] in (303,307,308)
        account={"email":uuid.uuid4().hex+"@example.invalid","workspace":"Smoke workspace","password":secrets.token_urlsafe(24)}
        assert request("/api/auth/register","POST",account,origin="https://other.invalid")[0]==403
        status,_,headers=request("/api/auth/register","POST",account)
        assert status in (200,201),status
        cookies="; ".join(v.split(";",1)[0] for k,v in headers if k.lower()=="set-cookie")
        assert "session=" in cookies
        for path,title in [("/dashboard/webhooks","Signed webhooks"),("/dashboard/workflows","Workflow studio"),("/dashboard/demos","Prospect demos")]:
            status,html,_=request(path,cookies=cookies)
            assert status==200 and title in html,path
        subprocess.run(["node", "scripts/mcp.browser.mjs"], env={**safe, **base, "NODE_EXTRA_CA_CERTS": str(pem), "MCP_BROWSER_SMOKE": "1"}, check=True)
        siteport = proxy(stack,ctx,None,(console,api))
        screenshot_dir = Path(os.environ.get("MEMORY_ACCEPTANCE_SCREENSHOTS",
                           str(Path.home() / "Documents" / "Codex" / ("memory-acceptance-" + release[:12]))))
        subprocess.run(["node", "--import", "tsx", "scripts/memory.browser.mjs"], env={**safe, **base, **settlement,
                       "NODE_EXTRA_CA_CERTS": str(pem), "MEMORY_BROWSER_SMOKE": "1",
                       "MEMORY_SMOKE_DATABASE_URL": runtime_database, "SMOKE_SITE_PORT": str(siteport),
                       "MEMORY_ACCEPTANCE_SCREENSHOTS": str(screenshot_dir)}, check=True)
        print("PASS production Next startup, TLS hostname verification, static JS, protected redirect, API auth, hostile origin rejection, registration, authenticated webhook, workflow demo and MCP browser screens.")


if __name__ == "__main__":
    main()
