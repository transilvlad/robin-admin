import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { dropLegacySessionCookie } from './session-cookie.js';

vi.mock('../config.js', () => ({ config: { cookiePath: '/', cookieSecure: true } }));

let server: Server;
let baseUrl: string;
beforeAll(async () => {
  const app = express();
  app.use(dropLegacySessionCookie);
  app.use((req, res) => { res.json({ cookie: req.headers.cookie ?? null }); });
  server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });

async function send(cookie?: string) {
  const response = await fetch(baseUrl, { headers: cookie ? { cookie } : {} });
  return { seen: (await response.json() as { cookie: string | null }).cookie, cleared: response.headers.get('set-cookie') };
}

describe('Legacy session cookie', () => {
  it('reads the newest session cookie and has the browser drop the Domain=localhost one', async () => {
    const { seen, cleared } = await send('theme=dark; robin.admin.sid=old; robin.admin.sid=new');
    expect(seen).toBe('theme=dark; robin.admin.sid=new');
    expect(cleared).toMatch(/^robin\.admin\.sid=; Domain=localhost; Path=\/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; SameSite=Lax$/);
  });

  it.each(['theme=dark; robin.admin.sid=only', 'theme=dark', undefined])('leaves %s as it is', async cookie => {
    const { seen, cleared } = await send(cookie);
    expect(seen).toBe(cookie ?? null);
    expect(cleared).toBeNull();
  });
});
