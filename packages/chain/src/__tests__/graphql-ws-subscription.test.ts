// Settle-semantics tests for the shared graphql-transport-ws driver. Spins up a
// real in-process WebSocket server that speaks the graphql-transport-ws handshake
// so each finish reason (caught-up / idle / timeout / graceful-close /
// closed-early / initial-silence / error / abort) is exercised end-to-end.

import { describe, it, expect, afterEach } from 'vitest';
import { CancelledError, classifyError, EndpointLimitError, EXIT_NETWORK_ERROR, NetworkError } from '@kuiralabs/midnight-cli-core';
import { coreCodes } from '@kuiralabs/midnight-cli-core/commands';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';

import { subscribeGraphqlWs } from '../lib/graphql-ws-subscription.ts';
import { IndexerQueryError } from '../lib/indexer-graphql.ts';
import { chainCodes } from '../commands/chain.codes.ts';
import { codeRegistry } from '../../../../test-support/core-codes.ts';

type ServerScript = (ws: WsSocket) => void;

let servers: WebSocketServer[] = [];
afterEach(() => { for (const s of servers) s.close(); servers = []; });

/** Start a ws server that ACKs the handshake then runs `script` after `subscribe`. */
async function startServer(script: ServerScript): Promise<string> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  servers.push(wss);
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'connection_init') ws.send(JSON.stringify({ type: 'connection_ack' }));
      else if (msg.type === 'subscribe') script(ws);
    });
  });
  await new Promise<void>((resolve) => wss.on('listening', () => resolve()));
  const addr = wss.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return `ws://127.0.0.1:${port}`;
}

const next = (data: unknown) => JSON.stringify({ id: '1', type: 'next', payload: { data } });

// A subscription that finishes as soon as onNext sees `{ done: true }`.
interface SubOverrides {
  idleMs?: number;
  ackTimeoutMs?: number;
  firstEventTimeoutMs?: number;
  timeoutMs?: number;
  initialSilenceMs?: number;
  idleBeforeFirstEvent?: boolean;
  signal?: AbortSignal;
}

function sub(url: string, opts: SubOverrides = {}) {
  const seen: unknown[] = [];
  return {
    seen,
    run: subscribeGraphqlWs<{ seen: unknown[]; partial: boolean }>(url, {
      query: 'subscription { x }',
      variables: {},
      idleMs: 100,
      timeoutMs: 2_000,
      onNext: (d) => { seen.push(d); return (d as { done?: boolean })?.done === true; },
      buildResult: (partial) => ({ seen, partial }),
      ...opts,
    }),
  };
}

describe('subscribeGraphqlWs — settle semantics', () => {
  it('caught-up: onNext returning true resolves partial=false', async () => {
    const url = await startServer((ws) => ws.send(next({ done: true })));
    const r = await sub(url).run;
    expect(r.partial).toBe(false);
    expect(r.seen).toEqual([{ done: true }]);
  });

  it('idle: events then silence resolves partial=false after idleMs', async () => {
    const url = await startServer((ws) => ws.send(next({ done: false })));
    const r = await sub(url).run;
    expect(r.partial).toBe(false);
    expect(r.seen.length).toBe(1);
  });

  it('graceful-close: close with no events resolves partial=false', async () => {
    const url = await startServer((ws) => ws.close());
    const r = await sub(url).run;
    expect(r.partial).toBe(false);
    expect(r.seen.length).toBe(0);
  });

  it('closed-early: close AFTER an event resolves partial=true (resumable)', async () => {
    const url = await startServer((ws) => { ws.send(next({ done: false })); setTimeout(() => ws.close(), 20); });
    // idle is 100ms; the 20ms close beats it, so the outcome is closed-early.
    const r = await sub(url, { idleMs: 5_000 }).run;
    expect(r.partial).toBe(true);
    expect(r.seen.length).toBe(1);
  });

  it('timeout: never caught up, idle disabled, resolves partial=true', async () => {
    const url = await startServer((ws) => ws.send(next({ done: false })));
    // idleMs > timeoutMs so the soft-timeout fires first.
    const r = await sub(url, { idleMs: 60_000, timeoutMs: 150 }).run;
    expect(r.partial).toBe(true);
  });

  it('initial-silence: resume with no events resolves partial=false quickly', async () => {
    const url = await startServer(() => { /* ack+subscribe, then send nothing */ });
    const r = await sub(url, { initialSilenceMs: 80, idleMs: 60_000, timeoutMs: 60_000 }).run;
    expect(r.partial).toBe(false);
    expect(r.seen.length).toBe(0);
  });

  it('idleBeforeFirstEvent=false: empty stream does NOT idle-finish (waits for timeout)', async () => {
    const url = await startServer(() => { /* send nothing */ });
    // No initial-silence, idle only counts after first event → only timeout ends it.
    const r = await sub(url, { idleMs: 50, timeoutMs: 250 }).run;
    expect(r.partial).toBe(true); // timed out, never idle-finished on an empty stream
  });

  it('a subscription error rejects as INDEXER_QUERY_REFUSED, quoting the indexer and saying what to do', async () => {
    const url = await startServer((ws) => ws.send(JSON.stringify({ id: '1', type: 'error', payload: [{ message: 'maximum of ten nullifier prefixes allowed' }] })));
    const err = await sub(url).run.catch((e: unknown) => e) as Error;
    expect(err).toBeInstanceOf(IndexerQueryError);
    expect(err.message).toBe('The indexer refused the query: "maximum of ten nullifier prefixes allowed". Retrying it unchanged fails the same way. If the indexer names a limit, mn should have split the query to fit it: report this as a bug in mn.');
    expect(classifyError(err, codeRegistry(coreCodes, chainCodes))).toEqual({ exitCode: EXIT_NETWORK_ERROR, errorCode: 'INDEXER_QUERY_REFUSED' });
  });

  it('a subscription error with no messages quotes its payload', async () => {
    const url = await startServer((ws) => ws.send(JSON.stringify({ type: 'error', payload: { m: 'boom' } })));
    await expect(sub(url).run).rejects.toThrow('The indexer refused the query: "{"m":"boom"}".');
  });

  it('GraphQL errors in a next payload reject as INDEXER_QUERY_REFUSED, quoting the indexer', async () => {
    const url = await startServer((ws) => ws.send(JSON.stringify({ id: '1', type: 'next', payload: { errors: [{ message: 'bad' }, { message: 'worse' }] } })));
    const err = await sub(url).run.catch((e: unknown) => e) as Error;
    expect(err).toBeInstanceOf(IndexerQueryError);
    expect(err.message).toContain('The indexer refused the query: "bad; worse".');
    expect(classifyError(err, codeRegistry(coreCodes, chainCodes))).toEqual({ exitCode: EXIT_NETWORK_ERROR, errorCode: 'INDEXER_QUERY_REFUSED' });
  });

  it('abort rejects with CancelledError', async () => {
    const url = await startServer((ws) => ws.send(next({ done: false })));
    const ac = new AbortController();
    const p = sub(url, { idleMs: 60_000, timeoutMs: 60_000, signal: ac.signal }).run;
    setTimeout(() => ac.abort(), 30);
    await expect(p).rejects.toBeInstanceOf(CancelledError);
  });

  it('a throw inside onNext rejects with that error', async () => {
    const url = await startServer((ws) => ws.send(next({ done: false })));
    const p = subscribeGraphqlWs(url, {
      query: 'q', variables: {}, idleMs: 60_000, timeoutMs: 60_000,
      onNext: () => { throw new Error('parse failed'); },
      buildResult: (partial) => ({ partial }),
    });
    await expect(p).rejects.toThrow(/parse failed/);
  });
});

describe('subscribeGraphqlWs — a server that stops serving', () => {
  it('a close for its rate limit rejects with the endpoint limit error, events or not', async () => {
    const url = await startServer((ws) => { ws.send(next({ done: false })); ws.close(1008, 'rate limit exceeded'); });
    const p = sub(url, { idleMs: 5_000 }).run;
    await expect(p).rejects.toBeInstanceOf(EndpointLimitError);
    await expect(p).rejects.toThrow(/^127\.0\.0\.1 closed the indexer stream \(WebSocket close 1008, "rate limit exceeded"\): its rate limit or plan limit is spent/);
  });

  it('a rate-limit close before any event is never taken for a caught-up stream', async () => {
    const url = await startServer((ws) => ws.close(1008, 'rate limit exceeded'));
    await expect(sub(url, { initialSilenceMs: 5_000 }).run).rejects.toMatchObject({ code: 'ENDPOINT_LIMIT_REACHED' });
  });

  it('an abnormal close before any event rejects as a network failure, not caught up', async () => {
    const url = await startServer((ws) => ws.close(1011, 'internal error'));
    const p = sub(url).run;
    await expect(p).rejects.toBeInstanceOf(NetworkError);
    await expect(p).rejects.toThrow(/closed the stream before sending any event \(WebSocket close 1011, "internal error"\)/);
  });

  it('a connection never acknowledged rejects after the ack timeout', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(wss);
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()));
    const addr = wss.address();
    const url = `ws://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    const p = sub(url, { ackTimeoutMs: 100, timeoutMs: 5_000 }).run;
    await expect(p).rejects.toBeInstanceOf(NetworkError);
    await expect(p).rejects.toThrow(/took the connection but did not acknowledge it within 0\.1 s/);
  });

  it('with a first-event timeout, a silent stream rejects instead of waiting out its ceiling', async () => {
    const url = await startServer(() => { /* ack+subscribe, then send nothing */ });
    const p = sub(url, { firstEventTimeoutMs: 100, timeoutMs: 5_000 }).run;
    await expect(p).rejects.toBeInstanceOf(NetworkError);
    await expect(p).rejects.toThrow(/sent no event within 0\.1 s, though the read is behind its last event/);
  });

  it('the first-event timeout ends once an event arrives', async () => {
    const url = await startServer((ws) => { ws.send(next({ done: false })); setTimeout(() => ws.send(next({ done: true })), 200); });
    const r = await sub(url, { firstEventTimeoutMs: 100, idleMs: 5_000 }).run;
    expect(r.partial).toBe(false);
    expect(r.seen.length).toBe(2);
  });
});
