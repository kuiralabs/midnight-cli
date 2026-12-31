// A node's RPC on 127.0.0.1, standing in for a hosted node that caps the size
// of a message: it answers the calls polkadot-js makes as it connects with what
// a localnet's node answered (fixtures/node-metadata.ts), and refuses a message
// over `maxMessageBytes` as a hosted node does. By default it closes the
// WebSocket with 1009 (message too big), as Demeter's node RPC does past
// 512 KiB; with `refuse: 'rpc-error'` it reads the message and answers it with
// the node's RPC server's error for a request over its limit. A submit under
// the limit is refused as invalid (1010), as a node refuses bytes that aren't a
// transaction it can apply.

import { gunzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import {
  CHAIN, GENESIS_HASH, METADATA_V16_GZIP_BASE64, METADATA_VERSIONS_HEX, RPC_METHODS, RUNTIME_VERSION,
} from './fixtures/node-metadata.ts';

export interface StandInNode {
  readonly url: string;
  /** The size in bytes of each submit (author_submitAndWatchExtrinsic) the node read: not one it refused by closing. */
  readonly submits: number[];
  close(): Promise<void>;
}

export interface StandInNodeOptions {
  /** The largest message the node takes, in bytes. */
  readonly maxMessageBytes: number;
  /** How a larger message is refused: the socket closed with 1009 (the default), or an RPC error answering it. */
  readonly refuse?: 'close' | 'rpc-error';
}

const METADATA_V16_HEX = `0x${gunzipSync(Buffer.from(METADATA_V16_GZIP_BASE64, 'base64')).toString('hex')}`;

/** The node's RPC server's (jsonrpsee's) error for a request over its size limit. */
const OVERSIZED_REQUEST = { code: -32007, message: 'Request is too big' };

function answerTo(method: string, params: unknown[]): { result: unknown } | { error: { code: number; message: string; data?: string } } {
  switch (method) {
    case 'chain_getBlockHash': return { result: GENESIS_HASH };
    case 'state_getRuntimeVersion': return { result: RUNTIME_VERSION };
    case 'system_chain': return { result: CHAIN };
    // The node's properties hold its genesis (genesis_extrinsics, genesis_state), which polkadot-js doesn't read.
    case 'system_properties': return { result: {} };
    case 'rpc_methods': return { result: { methods: RPC_METHODS } };
    case 'state_call':
      if (params[0] === 'Metadata_metadata_versions') return { result: METADATA_VERSIONS_HEX };
      if (params[0] === 'Metadata_metadata_at_version') return { result: METADATA_V16_HEX };
      break;
    case 'state_subscribeRuntimeVersion': return { result: 'runtime-version' };
    case 'author_submitAndWatchExtrinsic': return { error: { code: 1010, message: 'Invalid Transaction', data: 'Custom error: 1' } };
  }
  return { error: { code: -32601, message: 'Method not found' } };
}

export async function startStandInNode(options: StandInNodeOptions): Promise<StandInNode> {
  const refuseByRpc = options.refuse === 'rpc-error';
  // ws closes a connection whose message is over maxPayload with 1009, without reading it.
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, ...(refuseByRpc ? {} : { maxPayload: options.maxMessageBytes }) });
  const submits: number[] = [];
  server.on('connection', (socket) => {
    socket.on('error', () => { /* the 1009 close: ws reports the message it refused as an error */ });
    socket.on('message', (data) => {
      const text = data.toString();
      const request = JSON.parse(text) as { id: number; method: string; params?: unknown[] };
      const reply = refuseByRpc && text.length > options.maxMessageBytes
        ? { error: OVERSIZED_REQUEST }
        : answerTo(request.method, request.params ?? []);
      if (request.method === 'author_submitAndWatchExtrinsic') submits.push(text.length);
      socket.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...reply }));
    });
  });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    submits,
    close: () => new Promise<void>((resolve) => {
      for (const client of server.clients) client.terminate();
      server.close(() => resolve());
    }),
  };
}
