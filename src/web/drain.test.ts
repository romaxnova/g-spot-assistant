import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { drainHttp } from './drain.js';

function listen(handler: Parameters<typeof createServer>[1]): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port }));
  });
}

function get(port: number, path: string): Promise<{ status: number; body: string } | { error: string }> {
  return new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path, agent: false }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      res.on('error', (e) => resolve({ error: e.message }));
    });
    req.on('error', (e) => resolve({ error: e.message }));
    req.end();
  });
}

test('a request in flight finishes before the server stops', async () => {
  const { server, port } = await listen((_req, res) => setTimeout(() => res.end('done'), 150));
  const pending = get(port, '/slow');
  await new Promise((r) => setTimeout(r, 30));
  const started = Date.now();
  await drainHttp(server, 2000);
  assert.deepEqual(await pending, { status: 200, body: 'done' });
  assert.ok(Date.now() - started < 1000, 'drained as soon as the request finished');
});

test('a stream that never ends is cut after the grace period', async () => {
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(': open\n\n');
  });
  const pending = get(port, '/stream');
  await new Promise((r) => setTimeout(r, 50));
  const started = Date.now();
  await drainHttp(server, 200);
  const took = Date.now() - started;
  assert.ok(took >= 180 && took < 1500, `took ${took} ms`);
  await pending;
});

test('an idle server stops at once', async () => {
  const { server } = await listen((_req, res) => res.end('ok'));
  const started = Date.now();
  await drainHttp(server, 2000);
  assert.ok(Date.now() - started < 200);
});
