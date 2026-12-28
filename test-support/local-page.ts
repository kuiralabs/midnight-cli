// A browser's requests to a page mn serve shows at http://localhost:<port>,
// sent to 127.0.0.1 with the Host and Origin a browser on that page sends.

import { request as httpRequest } from 'node:http';

/** A request to a page as a browser sends it: Host localhost:<port>, and on a POST the page's own origin. (fetch can't set Host.) */
export function browse(url: string, method: 'GET' | 'POST' = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }> {
  const { port, pathname } = new URL(url);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: '127.0.0.1', port: Number(port), path: pathname, method, agent: false,
      headers: { Host: `localhost:${port}`, ...(method === 'POST' ? { Origin: `http://localhost:${port}`, 'Content-Type': 'application/json' } : {}), ...headers },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), headers: response.headers }));
    });
    request.on('error', reject);
    request.end(payload);
  });
}

/** The page's own data block, as its script reads it. */
export const pageData = (html: string): { challenge: string; credentials?: string[]; existing?: string[] } =>
  JSON.parse(/<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)![1]!) as { challenge: string };

