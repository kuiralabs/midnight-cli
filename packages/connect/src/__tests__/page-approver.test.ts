// mn serve's approval page and passkey registration, over real HTTP on
// 127.0.0.1, with a software authenticator in the browser's place: it reads
// the challenge from the page as served, as the page's script does, and gives
// the bytes Touch ID gives. The passkeys are kept sealed in a temporary state root.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WrongPassphraseError } from '@kuiralabs/midnight-cli-core';
import { pageToolApprover, type PageApprover } from '../lib/page-approver.ts';
import { registerPasskey } from '../lib/passkey-registration.ts';
import { readPasskeys, writePasskeys } from '../lib/passkeys.ts';
import type { ToolApprovalAnswer, ToolApprovalRequest } from '../lib/tool-approvers.ts';
import { softwareAuthenticator, type SoftwareAuthenticator } from '../../../../test-support/software-authenticator.ts';
import { browse, pageData } from '../../../../test-support/local-page.ts';

const PASSPHRASE = 'a passphrase of the owner';
// Each read or write of the sealed passkeys runs scrypt (N = 2^17), as it does in serve.
vi.setConfig({ testTimeout: 60_000 });
let root: string;
const servers: Server[] = [];

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'mn-passkeys-')); });
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); })));
  fs.rmSync(root, { recursive: true, force: true });
});

const TRANSFER: ToolApprovalRequest = { tool: 'midnight_transfer', network: 'preview', wallet: 'alice', description: 'Send 5 NIGHT from alice to bob on preview' };
const LOCAL: ToolApprovalRequest = { ...TRANSFER, network: 'undeployed', description: 'Send 5 NIGHT from alice to bob on undeployed' };

const bytes = (b64url: string): Buffer => Buffer.from(b64url, 'base64url');

/** A passkey registered through the registration page, as the owner does at `mn serve passkey add`. */
async function register(name = 'laptop'): Promise<SoftwareAuthenticator> {
  const authenticator = softwareAuthenticator();
  await registerPasskey({
    root, passphrase: PASSPHRASE, name,
    onUrl: (url) => {
      void (async () => {
        const page = await browse(url);
        const { port } = new URL(url);
        await browse(url, 'POST', authenticator.register(bytes(pageData(page.text).challenge), { rpId: 'localhost', origin: `http://localhost:${port}` }));
      })();
    },
  });
  return authenticator;
}

/** An approver whose pages a real server on 127.0.0.1 serves. */
async function servedApprover(): Promise<{ approver: PageApprover; port: number }> {
  let approver: PageApprover | undefined;
  const server = createServer((request, response) => { if (approver?.httpHandler(request, response) !== true) { response.writeHead(404); response.end(); } });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  approver = pageToolApprover({ root, passphrase: PASSPHRASE, port });
  return { approver, port };
}

/** Asks `approver` about `request`, and the URL of the page it put up. */
async function ask(approver: PageApprover, request: ToolApprovalRequest, signal?: AbortSignal): Promise<{ answer: Promise<ToolApprovalAnswer>; url: string }> {
  let url: string | undefined;
  const answer = approver.approve(request, signal, (u) => { url = u; });
  await expect.poll(() => url).toBeDefined();
  return { answer, url: url! };
}

const sign = (authenticator: SoftwareAuthenticator, challenge: string, port: number) => ({ assertion: authenticator.assert(bytes(challenge), { rpId: 'localhost', origin: `http://localhost:${port}` }) });

describe('the passkeys kept', () => {
  it('are sealed: the file holds no key in the clear, and opens only with the passphrase', () => {
    writePasskeys(root, PASSPHRASE, [{ id: 'abc', publicKey: 'PUBLICKEYBASE64', signCount: 0, name: 'laptop', addedAt: '2026-12-28T00:00:00.000Z' }]);
    const file = fs.readFileSync(path.join(root, 'passkeys.json'), 'utf8');
    expect(file).not.toContain('PUBLICKEYBASE64');
    expect((fs.statSync(path.join(root, 'passkeys.json')).mode & 0o777).toString(8)).toBe('600');
    expect(readPasskeys(root, PASSPHRASE)).toHaveLength(1);
    expect(() => readPasskeys(root, 'another passphrase here')).toThrow(WrongPassphraseError);
  });

  it('refuse a file changed by anything without the passphrase', () => {
    writePasskeys(root, PASSPHRASE, []);
    const file = path.join(root, 'passkeys.json');
    const sealed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ciphertext = Buffer.from(sealed.sealed.ciphertext, 'hex');
    ciphertext[0] ^= 0x01;
    sealed.sealed.ciphertext = ciphertext.toString('hex');
    fs.writeFileSync(file, JSON.stringify(sealed));
    expect(() => readPasskeys(root, PASSPHRASE)).toThrow(WrongPassphraseError);
  });
});

describe('registering a passkey (mn serve passkey add)', () => {
  it('keeps the passkey the page registered, with its name', async () => {
    const authenticator = await register('work laptop');
    expect(readPasskeys(root, PASSPHRASE)).toEqual([expect.objectContaining({ id: authenticator.id, name: 'work laptop', signCount: 0 })]);
  });

  it('serves its page under a strict policy, only at localhost, and takes a POST only from it', async () => {
    let url = '';
    const registering = registerPasskey({ root, passphrase: PASSPHRASE, name: 'x', onUrl: (u) => { url = u; }, timeoutMs: 60_000 });
    await expect.poll(() => url).not.toBe('');
    const page = await browse(url);
    expect(page.status).toBe(200);
    expect(page.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(page.headers['x-frame-options']).toBe('DENY');
    const { port } = new URL(url);
    expect((await browse(url, 'GET', undefined, { Host: `127.0.0.1:${port}` })).status).toBe(421);
    expect((await browse(url, 'GET', undefined, { Host: 'evil.example' })).status).toBe(421);
    const challenge = bytes(pageData(page.text).challenge);
    const authenticator = softwareAuthenticator();
    const response = authenticator.register(challenge, { rpId: 'localhost', origin: `http://localhost:${port}` });
    expect((await browse(url, 'POST', response, { Origin: 'http://evil.example' })).status).toBe(403);
    const unverified = await browse(url, 'POST', authenticator.register(challenge, { rpId: 'localhost', origin: `http://localhost:${port}` }, { flags: 0x01 }));
    expect(unverified).toMatchObject({ status: 400, text: expect.stringContaining('did not verify the person') });
    expect(readPasskeys(root, PASSPHRASE)).toEqual([]);
    expect((await browse(url, 'POST', response)).status).toBe(200);
    await registering;
  });

  it('gives up after its time with nothing kept', async () => {
    await expect(registerPasskey({ root, passphrase: PASSPHRASE, name: 'x', onUrl: () => {}, timeoutMs: 200 })).rejects.toThrow('No passkey was registered');
    expect(readPasskeys(root, PASSPHRASE)).toEqual([]);
  });
});

describe('the approval page', () => {
  it('approves a request with the registered passkey over that request\'s challenge, and counts its signature', async () => {
    const authenticator = await register();
    const { approver, port } = await servedApprover();
    const { answer, url } = await ask(approver, TRANSFER);
    expect(url).toMatch(new RegExp(`^http://localhost:${port}/approve/[A-Za-z0-9_-]{22}$`));
    const page = await browse(url);
    expect(page.text).toContain('midnight_transfer');
    expect(page.text).toContain('Send 5 NIGHT from alice to bob on preview');
    expect(pageData(page.text).credentials).toEqual([authenticator.id]);
    const posted = await browse(url, 'POST', sign(authenticator, pageData(page.text).challenge, port));
    expect(posted.status).toBe(200);
    expect(await answer).toEqual({ answer: 'approve' });
    expect(readPasskeys(root, PASSPHRASE)[0]!.signCount).toBe(1);
  });

  it('takes an approval once: the same assertion posted again finds no request', async () => {
    const authenticator = await register();
    const { approver, port } = await servedApprover();
    const { answer, url } = await ask(approver, TRANSFER);
    const signed = sign(authenticator, pageData((await browse(url)).text).challenge, port);
    expect((await browse(url, 'POST', signed)).status).toBe(200);
    await answer;
    expect((await browse(url, 'POST', signed)).status).toBe(404);
  });

  it('refuses one request\'s assertion for another, which stays waiting', async () => {
    const authenticator = await register();
    const { approver, port } = await servedApprover();
    const first = await ask(approver, TRANSFER);
    const second = await ask(approver, { ...TRANSFER, description: 'Send 500 NIGHT from alice to mallory on preview' });
    const forFirst = sign(authenticator, pageData((await browse(first.url)).text).challenge, port);
    const wrong = await browse(second.url, 'POST', forFirst);
    expect(wrong).toMatchObject({ status: 400, text: expect.stringContaining('answers another challenge') });
    expect(approver.pending()).toContain(second.url);
    expect((await browse(second.url, 'POST', {})).text).toContain('approving needs your passkey');
    expect((await browse(second.url.replace('/approve/', '/refuse/'), 'POST', {})).status).toBe(200);
    expect(await second.answer).toEqual({ answer: 'reject' });
    expect((await browse(first.url, 'POST', forFirst)).status).toBe(200);
    expect(await first.answer).toEqual({ answer: 'approve' });
  });

  it('refuses an assertion by a passkey removed since the page went up', async () => {
    const authenticator = await register();
    const { approver, port } = await servedApprover();
    const { url } = await ask(approver, TRANSFER);
    const signed = sign(authenticator, pageData((await browse(url)).text).challenge, port);
    writePasskeys(root, PASSPHRASE, [{ id: 'other', publicKey: readPasskeys(root, PASSPHRASE)[0]!.publicKey, signCount: 0, name: 'other', addedAt: '' }]);
    expect(await browse(url, 'POST', signed)).toMatchObject({ status: 400, text: expect.stringContaining('not one registered') });
  });

  it('answers only at localhost on its port, and a POST only from its page', async () => {
    const authenticator = await register();
    const { approver, port } = await servedApprover();
    const { url } = await ask(approver, TRANSFER);
    expect((await browse(url, 'GET', undefined, { Host: `127.0.0.1:${port}` })).status).toBe(421);
    const signed = sign(authenticator, pageData((await browse(url)).text).challenge, port);
    expect((await browse(url, 'POST', signed, { Origin: 'http://evil.example' })).status).toBe(403);
    expect((await browse(url.replace('/approve/', '/refuse/'), 'POST', {}, { Origin: 'null' })).status).toBe(403);
    expect(approver.pending()).toContain(url);
  });

  it('drops the page when the caller goes away', async () => {
    await register();
    const { approver } = await servedApprover();
    const cancel = new AbortController();
    const { answer, url } = await ask(approver, TRANSFER, cancel.signal);
    cancel.abort();
    expect(await answer).toEqual({ answer: 'reject', reason: 'cancelled' });
    expect((await browse(url)).status).toBe(404);
  });

  it('with no passkey registered: a write on preview can\'t be asked; one on undeployed approves with the button', async () => {
    const { approver } = await servedApprover();
    const refused = await approver.approve(TRANSFER);
    expect(refused).toEqual({ answer: 'unavailable', reason: expect.stringContaining('mn serve passkey add') });
    const { answer, url } = await ask(approver, LOCAL);
    const page = await browse(url);
    expect(page.text).toContain('No passkey is registered');
    expect((await browse(url, 'POST', {})).status).toBe(200);
    expect(await answer).toEqual({ answer: 'approve' });
  });

  it('once a passkey is registered, a write on undeployed needs it too', async () => {
    await register();
    const { approver } = await servedApprover();
    const { url } = await ask(approver, LOCAL);
    expect(await browse(url, 'POST', {})).toMatchObject({ status: 400, text: expect.stringContaining('approving needs your passkey') });
  });
});
