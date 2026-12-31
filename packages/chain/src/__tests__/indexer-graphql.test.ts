// One GraphQL query to the indexer over HTTP: real fetch against a local server.

import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { classifyError, EXIT_NETWORK_ERROR } from '@kuiralabs/midnight-cli-core';
import { coreCodes } from '@kuiralabs/midnight-cli-core/commands';
import { IndexerQueryError, queryIndexer } from '../lib/indexer-graphql.ts';
import { chainCodes } from '../commands/chain.codes.ts';
import { codeRegistry } from '../../../../test-support/core-codes.ts';
import { startLocalIndexer, type LocalIndexer } from '../../../../test-support/local-indexer.ts';
import { closedPort } from '../../../../test-support/closed-port.ts';

let indexer: LocalIndexer | undefined;
afterEach(async () => { await indexer?.close(); indexer = undefined; });

describe('queryIndexer', () => {
  it('names the indexer it could not reach, why, and what to set, as NETWORK_ERROR (not fetch\'s bare "fetch failed")', async () => {
    const url = `http://127.0.0.1:${await closedPort()}/api/v4/graphql`;
    await expect(queryIndexer(url, '{ x }', undefined, 5_000)).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      message: `Cannot reach the indexer at ${url}: connection refused.\nCheck that it is running and that the URL is right (--indexer-ws, or: midnight config set indexer-ws <url>).`,
    });
  });

  it('returns the data, sending the query and its variables', async () => {
    indexer = await startLocalIndexer(() => JSON.stringify({ data: { block: { protocolVersion: 2001000 } } }));

    expect(await queryIndexer(indexer.url, 'query ($h: HexEncoded!) { x }', { h: 'ab' }, 5_000)).toEqual({ block: { protocolVersion: 2001000 } });
    expect(indexer.requests).toEqual([{ query: 'query ($h: HexEncoded!) { x }', variables: { h: 'ab' } }]);
  });

  it('sends no variables field when there are none', async () => {
    indexer = await startLocalIndexer(() => JSON.stringify({ data: {} }));
    await queryIndexer(indexer.url, '{ block { height } }', undefined, 5_000);
    expect(indexer.requests).toEqual([{ query: '{ block { height } }' }]);
  });

  it('throws INDEXER_QUERY_REFUSED for GraphQL errors, quoting them joined and saying what to do', async () => {
    indexer = await startLocalIndexer(() => JSON.stringify({ errors: [{ message: 'bad hash' }, { message: 'bad id' }] }));
    const err = await queryIndexer(indexer.url, '{ x }', undefined, 5_000).catch((e: unknown) => e) as Error;
    expect(err).toBeInstanceOf(IndexerQueryError);
    expect(err.message).toBe('The indexer refused the query: "bad hash; bad id". Retrying it unchanged fails the same way. If the indexer names a limit, mn should have split the query to fit it: report this as a bug in mn.');
    expect(classifyError(err, codeRegistry(coreCodes, chainCodes))).toEqual({ exitCode: EXIT_NETWORK_ERROR, errorCode: 'INDEXER_QUERY_REFUSED' });
  });

  it('leaves an answer with no data or no JSON unclassified: not a refusal of the query', async () => {
    indexer = await startLocalIndexer(() => JSON.stringify({ data: null }));
    const err = await queryIndexer(indexer.url, '{ x }', undefined, 5_000).catch((e: unknown) => e) as Error;
    expect(classifyError(err, codeRegistry(coreCodes, chainCodes)).errorCode).toBe('UNKNOWN');
  });

  it.each([
    ['no data', JSON.stringify({ data: null }), 'the answer has no data'],
    ['a non-JSON body', 'upstream timeout', 'the answer is not JSON'],
  ])('throws IndexerQueryError for %s', async (_case, body, message) => {
    indexer = await startLocalIndexer(() => body);
    const err: any = await queryIndexer(indexer.url, '{ x }', undefined, 5_000).catch((e: any) => e);
    expect(err).toBeInstanceOf(IndexerQueryError);
    expect(err.message).toContain(message);
  });

  it('throws IndexerQueryError naming an HTTP error status, even with a JSON body', async () => {
    const server = createServer((_req, res) => { res.statusCode = 503; res.statusMessage = 'Service Unavailable'; res.end('{"data":{}}'); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      const err: any = await queryIndexer(`http://127.0.0.1:${port}/`, '{ x }', undefined, 5_000).catch((e: any) => e);
      expect(err).toBeInstanceOf(IndexerQueryError);
      expect(err.message).toBe('HTTP 503 Service Unavailable');
    } finally {
      server.close();
    }
  });

  it('throws IndexerQueryError when nothing listens', async () => {
    await expect(queryIndexer('http://127.0.0.1:9/', '{ x }', undefined, 5_000)).rejects.toBeInstanceOf(IndexerQueryError);
  });
});
