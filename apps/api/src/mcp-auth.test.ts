import { describe, it, expect } from 'vitest';
import { oauth, permissions } from './mcp-auth.js';
const api = 'https://api.example.test',
  app = 'https://console.example.test';
const req = (path: string, method = 'GET', body?: string) =>
  new Request(api + path, {
    method,
    ...(body ? { body, headers: { 'content-type': 'application/x-www-form-urlencoded' } } : {})
  });
const unavailable = undefined as never,
  noAuth = undefined as never;
describe('MCP OAuth contract', () => {
  it('publishes protected resource and authorization server metadata bound to one resource', async () => {
    const protectedInfo = await (
      await oauth(req('/.well-known/oauth-protected-resource/mcp'), unavailable, api, app, noAuth)
    ).json();
    expect(protectedInfo).toMatchObject({
      resource: api + '/mcp',
      authorization_servers: [api],
      bearer_methods_supported: ['header']
    });
    const metadata = await (
      await oauth(req('/.well-known/oauth-authorization-server'), unavailable, api, app, noAuth)
    ).json();
    expect(metadata).toMatchObject({
      issuer: api,
      authorization_endpoint: app + '/api/mcp/oauth/authorize',
      token_endpoint: api + '/oauth/token',
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
      token_endpoint_auth_methods_supported: ['none'],
      registration_endpoint: api + '/oauth/register'
    });
  });
  it('advertises only explicit workspace scopes', async () => {
    const data = await (
      await oauth(req('/.well-known/oauth-protected-resource'), unavailable, api, app, noAuth)
    ).json();
    expect(data.scopes_supported).toEqual(permissions);
  });
  it('rejects token requests that omit resource binding and duplicate parameters', async () => {
    for (const body of [
      'grant_type=authorization_code&client_id=x&code=x',
      'grant_type=authorization_code&client_id=x&resource=https%3A%2F%2Fother.test%2Fmcp&code=x',
      'grant_type=authorization_code&client_id=x&resource=' +
        encodeURIComponent(api + '/mcp') +
        '&code=x&code=y'
    ]) {
      const response = await oauth(
        req('/oauth/token', 'POST', body),
        unavailable,
        api,
        app,
        noAuth
      );
      expect(response.status).toBe(400);
    }
  });
  it('supports ChatGPT callback-specific DCR clients without accepting arbitrary redirect origins', async () => {
    const callback = 'https://chatgpt.com/connector/oauth/callback_123';
    const response = await oauth(
      new Request(api + '/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [callback], token_endpoint_auth_method: 'none' })
      }),
      unavailable,
      api,
      app,
      noAuth
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      client_id: expect.stringMatching(/^rag-chatgpt-/),
      redirect_uris: [callback],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token']
    });
  });
  it('refuses unsupported methods and malformed registration redirect URIs', async () => {
    expect((await oauth(req('/oauth/token', 'GET'), unavailable, api, app, noAuth)).status).toBe(
      405
    );
    const response = await oauth(
      new Request(api + '/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://attacker.example/callback'] })
      }),
      unavailable,
      api,
      app,
      noAuth
    );
    expect(response.status).toBe(400);
  });
});
