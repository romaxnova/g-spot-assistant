/**
 * Stops the HTTP server for a deploy without waiting out the platform's kill timer.
 *
 * server.close() alone waits for every open connection to end, and Claude keeps MCP streams
 * open for minutes, so a shutdown used to sit until the 5 s fallback and exit with the
 * database still open, while the new container could not start (the volume is attached to one
 * container at a time). Here the listener stops at once, idle keep-alive sockets close at once,
 * requests in flight get `graceMs` to finish, and whatever is still open after that is closed.
 */
import type { Server } from 'node:http';

export function drainHttp(server: Server, graceMs: number): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      server.closeAllConnections();
      finish();
    }, graceMs);
    server.close(() => finish());
    server.closeIdleConnections();
  });
}
