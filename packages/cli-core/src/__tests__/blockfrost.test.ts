// Blockfrost serves preprod's and mainnet's indexer and node since 2026-10-09
// and needs the user's project id, one per network, on every request. What mn knows about that, without a
// connection: the endpoints, whose project id is whose, what a refusal means,
// and how the project id is kept out of anything printed.

import { describe, expect, it } from 'vitest';
import { BlockfrostLimitError, BlockfrostProjectIdRejectedError, BlockfrostProjectIdRequiredError, EndpointLimitError, EndpointShutDownError, endpointRefusalFromWsClose, ProjectIdNetworkMismatchError, assertEndpointUsable, blockfrostEndpoints, checkProjectId, endpointRefusal, endpointRefusalFromWsError, isBlockfrostUrl, maskProjectId, mayHoldProjectId, networkOfProjectId, redactProjectId, usesBlockfrost } from '../lib/blockfrost.ts';
import { UsageError } from '../lib/errors.ts';
import { isTransientNetworkFailure } from '../lib/transport-failure.ts';
import { ERROR_CODES, EXIT_NETWORK_ERROR, classifyError } from '../lib/exit-codes.ts';
import { CORE_CODES } from '../../../../test-support/core-codes.ts';

const ID = 'nightpreprodAbCdEfGhIjKlMnOpQrStUv0123';
const WITH_ID = blockfrostEndpoints('preprod', ID);
const WITHOUT_ID = blockfrostEndpoints('preprod', undefined);
const MAINNET_ID = 'nightmainnetZyXwVuTsRqPoNmLkJiHg9876';
const MAINNET_WITH_ID = blockfrostEndpoints('mainnet', MAINNET_ID);

describe('which networks Blockfrost serves', () => {
  it('serves preprod and mainnet, not preview or a local network', () => {
    expect(usesBlockfrost('preprod')).toBe(true);
    expect(usesBlockfrost('mainnet')).toBe(true);
    expect(usesBlockfrost('preview')).toBe(false);
    expect(usesBlockfrost('undeployed')).toBe(false);
  });
});

describe('a project id', () => {
  it('belongs to the network its prefix names', () => {
    expect(networkOfProjectId(ID)).toBe('preprod');
    expect(networkOfProjectId(MAINNET_ID)).toBe('mainnet');
    expect(networkOfProjectId('nighttestnetAbCdEfGhIjKl')).toBeUndefined();
    expect(networkOfProjectId('preprodAbCdEfGhIjKl')).toBeUndefined();
  });

  it('is accepted with its network, spaces around it dropped', () => {
    expect(checkProjectId(`  ${ID}\n`)).toEqual({ projectId: ID, network: 'preprod' });
    expect(checkProjectId(MAINNET_ID)).toEqual({ projectId: MAINNET_ID, network: 'mainnet' });
  });

  it.each(['nighttestnetAbCdEfGhIjKl', 'abc', '', `${ID}&x=1`, `https://midnight-preprod.blockfrost.io/api/v0?project_id=${ID}`])(
    'is refused when it is %j, saying what one looks like', (given) => {
      expect(() => checkProjectId(given)).toThrow(UsageError);
      expect(() => checkProjectId(given)).toThrow('it should start with "nightpreprod" (preprod) or "nightmainnet" (mainnet)');
    });

  it('is shown as its prefix and last four characters', () => {
    expect(maskProjectId(ID)).toBe('nightpreprod…0123');
    expect(maskProjectId(MAINNET_ID)).toBe('nightmainnet…9876');
  });
});

describe('blockfrostEndpoints', () => {
  it('carries the project id as a query parameter on the indexer and the node', () => {
    expect(WITH_ID).toEqual({
      indexer: `https://midnight-preprod.blockfrost.io/api/v0?project_id=${ID}`,
      indexerWS: `wss://midnight-preprod.blockfrost.io/api/v0/ws?project_id=${ID}`,
      node: `wss://rpc.midnight-preprod.blockfrost.io?project_id=${ID}`,
    });
  });

  it('are mainnet\'s own hosts, with its project id', () => {
    expect(MAINNET_WITH_ID).toEqual({
      indexer: `https://midnight-mainnet.blockfrost.io/api/v0?project_id=${MAINNET_ID}`,
      indexerWS: `wss://midnight-mainnet.blockfrost.io/api/v0/ws?project_id=${MAINNET_ID}`,
      node: `wss://rpc.midnight-mainnet.blockfrost.io?project_id=${MAINNET_ID}`,
    });
  });

  it('refuse to carry another network\'s project id, and name the right prefix without the id', () => {
    expect(() => blockfrostEndpoints('mainnet', ID)).toThrow(ProjectIdNetworkMismatchError);
    expect(() => blockfrostEndpoints('mainnet', ID)).toThrow('"nightmainnet"');
    expect(() => blockfrostEndpoints('mainnet', ID)).not.toThrow(ID);
    expect(() => blockfrostEndpoints('preprod', MAINNET_ID)).toThrow('"nightpreprod"');
  });

  it('is the same hosts with no query when there is no project id', () => {
    expect(WITHOUT_ID).toEqual({
      indexer: 'https://midnight-preprod.blockfrost.io/api/v0',
      indexerWS: 'wss://midnight-preprod.blockfrost.io/api/v0/ws',
      node: 'wss://rpc.midnight-preprod.blockfrost.io',
    });
  });
});

describe('isBlockfrostUrl', () => {
  it('knows Blockfrost\'s hosts from others', () => {
    expect(isBlockfrostUrl(WITH_ID.node)).toBe(true);
    expect(isBlockfrostUrl('https://blockfrost.io/')).toBe(true);
    expect(isBlockfrostUrl('https://notblockfrost.io/')).toBe(false);
    expect(isBlockfrostUrl('https://blockfrost.io.example.org/')).toBe(false);
    expect(isBlockfrostUrl('ws://localhost:8088/api/v4/graphql/ws')).toBe(false);
    expect(isBlockfrostUrl('not a url')).toBe(false);
  });
});

describe('assertEndpointUsable', () => {
  it('lets a Blockfrost endpoint with a project id through, and any other host', () => {
    for (const url of [...Object.values(WITH_ID), 'ws://localhost:9944', 'wss://indexer.preview.midnight.network/api/v4/graphql/ws', 'not a url']) {
      expect(() => assertEndpointUsable(url)).not.toThrow();
    }
  });

  it('stops a Blockfrost endpoint with no project id, saying where to get one and the command to run', () => {
    for (const url of [...Object.values(WITHOUT_ID), 'wss://midnight-preprod.blockfrost.io/api/v0/ws?project_id=']) {
      expect(() => assertEndpointUsable(url)).toThrow(BlockfrostProjectIdRequiredError);
      expect(() => assertEndpointUsable(url)).toThrow('midnight config set blockfrost-project-id <project id>');
      expect(() => assertEndpointUsable(url)).toThrow('https://blockfrost.io');
    }
  });

  it('names the network and the prefix its project id starts with when none is set', () => {
    const mainnetNoId = blockfrostEndpoints('mainnet', undefined);
    expect(() => assertEndpointUsable(mainnetNoId.node)).toThrow(BlockfrostProjectIdRequiredError);
    expect(() => assertEndpointUsable(mainnetNoId.indexerWS)).toThrow('none is set for mainnet');
    expect(() => assertEndpointUsable(mainnetNoId.indexerWS)).toThrow('"nightmainnet"');
    expect(() => assertEndpointUsable(WITHOUT_ID.indexerWS)).toThrow('none is set for preprod');
    expect(() => assertEndpointUsable(WITHOUT_ID.indexerWS)).toThrow('"nightpreprod"');
  });

  it('stops mainnet\'s Midnight-hosted indexer and node, which were retired', () => {
    for (const old of ['wss://indexer.mainnet.midnight.network/api/v4/graphql/ws', 'wss://rpc.mainnet.midnight.network']) {
      expect(() => assertEndpointUsable(old)).toThrow(EndpointShutDownError);
      expect(() => assertEndpointUsable(old)).toThrow('was shut down on 2026-10-09');
    }
  });

  it('stops the preprod indexer Midnight shut down, saying when and how to drop the setting', () => {
    const old = 'wss://indexer.preprod.midnight.network/api/v4/graphql/ws';
    expect(() => assertEndpointUsable(old)).toThrow(EndpointShutDownError);
    expect(() => assertEndpointUsable(old)).toThrow('indexer.preprod.midnight.network was shut down on 2026-10-09');
    expect(() => assertEndpointUsable(old)).toThrow('midnight config unset indexer-ws');
  });
});

describe('endpointRefusal', () => {
  it('reads 403 from Blockfrost as a refused project id, or a missing one', () => {
    expect(endpointRefusal(WITH_ID.indexer, 403)).toBeInstanceOf(BlockfrostProjectIdRejectedError);
    expect(endpointRefusal(WITH_ID.node, 403)).toBeInstanceOf(BlockfrostProjectIdRejectedError);
    expect(endpointRefusal(WITHOUT_ID.indexerWS, 403)).toBeInstanceOf(BlockfrostProjectIdRequiredError);
  });

  it('reads 402 and 429 from Blockfrost as its limits', () => {
    expect(endpointRefusal(WITH_ID.indexer, 402)?.message).toContain("used up its plan's daily requests");
    expect(endpointRefusal(WITH_ID.indexer, 429)).toBeInstanceOf(BlockfrostLimitError);
  });

  it('reads 410 from any host as an endpoint that was shut down', () => {
    expect(endpointRefusal('https://indexer.preprod.midnight.network/api/v4/graphql', 410)).toBeInstanceOf(EndpointShutDownError);
    expect(endpointRefusal('https://example.org/graphql', 410)?.message).toContain('example.org was shut down:');
  });

  it('gives no meaning to other statuses, or to a 403 from another host', () => {
    expect(endpointRefusal(WITH_ID.indexer, 500)).toBeUndefined();
    expect(endpointRefusal(WITH_ID.indexer, 200)).toBeUndefined();
    expect(endpointRefusal('https://indexer.preview.midnight.network/api/v4/graphql', 403)).toBeUndefined();
  });

  it('never carries the project id in what it says', () => {
    for (const status of [402, 403, 410, 429]) {
      expect(endpointRefusal(WITH_ID.indexerWS, status)?.message).not.toContain(ID);
    }
  });

  it('reads the status out of the ws package\'s error for a refused upgrade', () => {
    expect(endpointRefusalFromWsError(WITH_ID.indexerWS, new Error('Unexpected server response: 403'))).toBeInstanceOf(BlockfrostProjectIdRejectedError);
    expect(endpointRefusalFromWsError('wss://indexer.preprod.midnight.network/api/v4/graphql/ws', new Error('Unexpected server response: 410')))
      .toBeInstanceOf(EndpointShutDownError);
    expect(endpointRefusalFromWsError(WITH_ID.indexerWS, new Error('connect ECONNREFUSED 127.0.0.1:8088'))).toBeUndefined();
  });
});

describe('the errors\' codes', () => {
  it('are their own, with the network exit code', () => {
    const cases: [Error, string][] = [
      [new BlockfrostProjectIdRequiredError('preprod'), ERROR_CODES.BLOCKFROST_PROJECT_ID_REQUIRED],
      [new BlockfrostProjectIdRejectedError('preprod'), ERROR_CODES.BLOCKFROST_PROJECT_ID_REJECTED],
      [new BlockfrostLimitError(429), ERROR_CODES.BLOCKFROST_LIMIT_REACHED],
      [new EndpointShutDownError('https://indexer.preprod.midnight.network/api/v4/graphql'), ERROR_CODES.ENDPOINT_SHUT_DOWN],
    ];
    for (const [error, errorCode] of cases) {
      expect(classifyError(error, CORE_CODES)).toEqual({ exitCode: EXIT_NETWORK_ERROR, errorCode });
    }
  });
});

describe('redactProjectId', () => {
  it('hides a project id in a URL\'s query, wherever the URL stands', () => {
    expect(redactProjectId(`Indexer: ${WITH_ID.indexerWS}`)).toBe('Indexer: wss://midnight-preprod.blockfrost.io/api/v0/ws?project_id=***');
    expect(redactProjectId(`{"indexerUri":"${WITH_ID.indexer}","next":1}`)).toBe('{"indexerUri":"https://midnight-preprod.blockfrost.io/api/v0?project_id=***","next":1}');
    expect(redactProjectId(`disconnected from ${WITH_ID.node}: 1006`)).toBe('disconnected from wss://rpc.midnight-preprod.blockfrost.io?project_id=***: 1006');
    expect(redactProjectId('https://x.example/a?b=1&project_id=secret&c=2')).toBe('https://x.example/a?b=1&project_id=***&c=2');
  });

  it('hides one standing alone', () => {
    expect(redactProjectId(`blockfrost-project-id = ${ID}`)).toBe('blockfrost-project-id = nightpreprod***');
  });

  it('hides a mainnet project id too, in a URL or alone', () => {
    expect(redactProjectId(`Node: ${MAINNET_WITH_ID.node}`)).toBe('Node: wss://rpc.midnight-mainnet.blockfrost.io?project_id=***');
    expect(redactProjectId(`id ${MAINNET_ID}`)).toBe('id nightmainnet***');
    expect(mayHoldProjectId(MAINNET_ID)).toBe(true);
  });

  it('hides every one in a text', () => {
    expect(redactProjectId(`${WITH_ID.indexer} ${WITH_ID.node}`)).not.toContain(ID);
  });

  it('leaves the prefix, a masked id and unrelated text alone', () => {
    for (const text of ['it should start with "nightpreprod" (preprod)', 'nightpreprod…0123 (preprod)', 'Balance: 5 NIGHT', '']) {
      expect(redactProjectId(text)).toBe(text);
    }
  });
});

describe('mayHoldProjectId', () => {
  it('is true of anything redactProjectId would change', () => {
    expect(mayHoldProjectId(WITH_ID.indexer)).toBe(true);
    expect(mayHoldProjectId(ID)).toBe(true);
    expect(mayHoldProjectId('Balance: 5 NIGHT')).toBe(false);
  });
});

// Demeter (TxPipe) carries the user's key as the hostname's first label.
const DEMETER_KEY = 'midnightgraphql1abcdefghij0123456789';
const DEMETER_WS = `wss://${DEMETER_KEY}.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws`;

describe('a Demeter key in an endpoint hostname', () => {
  it('is hidden wherever the URL is printed, leaving the rest of the host', () => {
    expect(redactProjectId(`indexer-ws = ${DEMETER_WS}`)).toBe('indexer-ws = wss://***.midnight-preprod.midnight-graphql-m1.dmtr.host/api/v4/graphql/ws');
    expect(redactProjectId('wss://midnightrpc1xyz987.midnight-preprod.midnight-rpc-m1.dmtr.host/')).toBe('wss://***.midnight-preprod.midnight-rpc-m1.dmtr.host/');
  });

  it('marks the text as holding a secret, so output and mn serve treat it as one', () => {
    expect(mayHoldProjectId(DEMETER_WS)).toBe(true);
    expect(mayHoldProjectId('wss://indexer.preview.midnight.network/api/v4/graphql/ws')).toBe(false);
  });
});

describe('an endpoint other than Blockfrost at its limit', () => {
  it('an HTTP 429 is the endpoint limit error, naming the host without its key', () => {
    const refusal = endpointRefusal(DEMETER_WS, 429);
    expect(refusal).toBeInstanceOf(EndpointLimitError);
    expect(refusal?.message).toMatch(/^\*\*\*\.midnight-preprod\.midnight-graphql-m1\.dmtr\.host answered HTTP 429 \(too many requests\): its rate limit or plan limit is spent\./);
    expect(refusal?.message).not.toContain(DEMETER_KEY);
  });

  it('another status is no refusal of its own', () => {
    expect(endpointRefusal(DEMETER_WS, 403)).toBeUndefined();
    expect(endpointRefusal(DEMETER_WS, 500)).toBeUndefined();
  });

  it('a WebSocket close for its limit is the limit error; Blockfrost\'s is Blockfrost\'s', () => {
    expect(endpointRefusalFromWsClose(DEMETER_WS, 1008, 'rate limit exceeded')).toBeInstanceOf(EndpointLimitError);
    expect(endpointRefusalFromWsClose(DEMETER_WS, 1013, 'Too Many Requests')).toBeInstanceOf(EndpointLimitError);
    expect(endpointRefusalFromWsClose(DEMETER_WS, 4429, '')).toBeInstanceOf(EndpointLimitError);
    expect(endpointRefusalFromWsClose(WITH_ID.indexerWS, 1008, 'rate limit exceeded')).toBeInstanceOf(BlockfrostLimitError);
  });

  it('any other close is not a limit', () => {
    expect(endpointRefusalFromWsClose(DEMETER_WS, 1008, 'policy violation')).toBeUndefined();
    expect(endpointRefusalFromWsClose(DEMETER_WS, 1000, 'rate limit exceeded')).toBeUndefined();
    expect(endpointRefusalFromWsClose(DEMETER_WS, 1011, '')).toBeUndefined();
  });

  it('is a network error with a code of its own, never retried as a dropped connection', () => {
    const err = new EndpointLimitError(DEMETER_WS, 'answered HTTP 429 (too many requests)');
    expect(err.code).toBe(ERROR_CODES.ENDPOINT_LIMIT_REACHED);
    expect(classifyError(err, CORE_CODES).exitCode).toBe(EXIT_NETWORK_ERROR);
    expect(isTransientNetworkFailure(err)).toBe(false);
  });
});

