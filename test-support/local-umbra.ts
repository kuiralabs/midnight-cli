// A local HTTP server standing in for an UmbraDB module API: real fetch, real
// JSON or bytes. It answers each GET with `respond(path, query)` and records
// the requests.

import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface UmbraAnswer {
  status?: number;
  /** JSON to send, or bytes (sent as application/octet-stream). */
  body: unknown;
  headers?: Record<string, string>;
}

export interface LocalUmbra {
  url: string;
  requests: Array<{ path: string; query: Record<string, string>; accept?: string }>;
  close: () => Promise<void>;
}

export async function startLocalUmbra(respond: (path: string, query: Record<string, string>) => UmbraAnswer): Promise<LocalUmbra> {
  const requests: LocalUmbra['requests'] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const query = Object.fromEntries(url.searchParams);
    requests.push({ path: url.pathname, query, ...(req.headers.accept === undefined ? {} : { accept: req.headers.accept }) });
    const answer = respond(url.pathname, query);
    res.statusCode = answer.status ?? 200;
    for (const [name, value] of Object.entries(answer.headers ?? {})) res.setHeader(name, value);
    if (answer.body instanceof Uint8Array) {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(Buffer.from(answer.body));
    } else {
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify(answer.body));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
