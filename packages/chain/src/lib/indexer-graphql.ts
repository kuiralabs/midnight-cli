// One GraphQL query to the indexer's HTTP endpoint.

import { assertEndpointUsable, endpointRefusal, endpointUnreachable, throwIfCancelled } from '@kuiralabs/midnight-cli-core';

/** The indexer could not answer a query: unreachable, an HTTP error, a non-JSON body, or GraphQL errors. */
export class IndexerQueryError extends Error {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(reason, options);
    this.name = 'IndexerQueryError';
    Object.setPrototypeOf(this, IndexerQueryError.prototype);
  }
}

/** The indexer could not be reached (refused, no such host, timed out): its URL, why, and what to check, with fetch's error as the cause. */
export class IndexerUnreachableError extends IndexerQueryError {
  readonly code = 'NETWORK_ERROR';

  constructor(reason: string, options?: { cause?: unknown }) {
    super(reason, options);
    this.name = 'IndexerUnreachableError';
    Object.setPrototypeOf(this, IndexerUnreachableError.prototype);
  }
}

/**
 * The indexer answered a query with GraphQL errors: it refused the query as
 * asked, so the same query fails again. `said` is the indexer's words.
 */
export class IndexerQueryRefusedError extends IndexerQueryError {
  readonly code = 'INDEXER_QUERY_REFUSED';
  readonly said: string;

  constructor(said: string, options?: { cause?: unknown }) {
    super(`The indexer refused the query: "${said}". Retrying it unchanged fails the same way. If the indexer names a limit, mn should have split the query to fit it: report this as a bug in mn.`, options);
    this.said = said;
    this.name = 'IndexerQueryRefusedError';
    Object.setPrototypeOf(this, IndexerQueryRefusedError.prototype);
  }
}

/**
 * POST `query` to the indexer and return its `data`. Throws IndexerQueryError
 * when there is none to return, and CancelledError when `signal` cancels it.
 */
export async function queryIndexer<TData>(
  indexerHttpUrl: string,
  query: string,
  variables: Record<string, unknown> | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TData> {
  assertEndpointUsable(indexerHttpUrl);
  throwIfCancelled(signal);
  const timeout = AbortSignal.timeout(timeoutMs);
  let res: Response;
  try {
    res = await fetch(indexerHttpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(variables ? { query, variables } : { query }),
      signal: signal === undefined ? timeout : AbortSignal.any([timeout, signal]),
    });
  } catch (err) {
    throwIfCancelled(signal);
    throw new IndexerUnreachableError(endpointUnreachable('indexer', indexerHttpUrl, err).message, { cause: err });
  }
  if (!res.ok) throw endpointRefusal(indexerHttpUrl, res.status) ?? new IndexerQueryError(`HTTP ${res.status} ${res.statusText}`.trim());
  let body: { data?: TData | null; errors?: Array<{ message: string }> };
  try {
    body = await res.json() as typeof body;
  } catch (err) {
    throwIfCancelled(signal);
    throw new IndexerQueryError(`the answer is not JSON: ${(err as Error).message}`);
  }
  if (body.errors?.length) throw new IndexerQueryRefusedError(body.errors.map((e) => e.message).join('; '));
  if (body.data == null) throw new IndexerQueryError('the answer has no data');
  return body.data;
}
