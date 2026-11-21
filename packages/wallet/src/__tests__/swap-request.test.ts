// What a `swap` command asks for, read from its arguments before any wallet
// opens: the terms, the expiry, and an offer file checked against its bytes,
// its network, the agreed terms and its expiry.

import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, UsageError, encodeOfferEnvelope, OfferExpiredError, TermsMismatchError } from '@kuiralabs/midnight-cli-core';
import { NotAnOfferError } from '@kuiralabs/midnight-cli-core/engine';
import { DEFAULT_OFFER_LIFETIME_S, MAX_OFFER_LIFETIME_S, makeTermsOf, prepareMake, prepareTake, termsOf } from '../lib/swap/request.ts';
import { OFFER_GIVE, OFFER_WANT, SWAP_OFFER_HEX } from '../../../../test-support/fixtures/swap-offer.ts';
import { testHost } from '../../../../test-support/test-host.ts';
import { rcEngine } from '../../../../test-support/rc-engine.ts';

// The host the tests' calls run in (test-host.ts): settings from the test's environment, nobody to ask, notices dropped, and an engine of its own from the engines the CLI ships.
const host = testHost();

const NOW = new Date('2026-11-02T12:00:00.000Z');
// A state root with no config: the networks' own endpoints.
const ROOT = mkdtempSync(join(tmpdir(), 'mn-swap-request-root-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const TERMS = ['--give', '10', '--give-token', OFFER_GIVE, '--want', '7', '--want-token', OFFER_WANT];

describe('the terms', () => {
  it('reads what the maker gives and wants, tokens lower-cased', () => {
    expect(termsOf(parseArgs(['swap', 'make', '--give', '10', '--give-token', OFFER_GIVE.toUpperCase(), '--want', '7', '--want-token', OFFER_WANT]))).toEqual({
      give: { token: OFFER_GIVE, amount: 10n }, want: { token: OFFER_WANT, amount: 7n },
    });
  });

  it.each([
    [['--give', '10', '--give-token', OFFER_GIVE], '--want and --want-token are required'],
    [['--give', '0', '--give-token', OFFER_GIVE, '--want', '7', '--want-token', OFFER_WANT], '--give must be a whole amount'],
    [['--give', '1.5', '--give-token', OFFER_GIVE, '--want', '7', '--want-token', OFFER_WANT], '--give must be a whole amount'],
    [['--give', '10', '--give-token', 'night', '--want', '7', '--want-token', OFFER_WANT], '--give-token must be a token type'],
    [['--give', '10', '--give-token', OFFER_GIVE, '--want', '7', '--want-token', OFFER_GIVE], 'one token for another'],
  ])('refuses %j as a usage error', (flags, reason) => {
    expect(() => termsOf(parseArgs(['swap', 'make', ...flags]))).toThrow(UsageError);
    expect(() => termsOf(parseArgs(['swap', 'make', ...flags]))).toThrow(reason);
  });
});

describe('make', () => {
  it('expires a day on unless --expires-in says', () => {
    expect(prepareMake(parseArgs(['swap', 'make', ...TERMS, '--network', 'undeployed']), ROOT, host, NOW).expiresAt).toEqual(new Date(NOW.getTime() + DEFAULT_OFFER_LIFETIME_S * 1000));
    expect(prepareMake(parseArgs(['swap', 'make', ...TERMS, '--network', 'undeployed', '--expires-in', '60']), ROOT, host, NOW).expiresAt).toEqual(new Date(NOW.getTime() + 60_000));
    expect(() => prepareMake(parseArgs(['swap', 'make', ...TERMS, '--network', 'undeployed', '--expires-in', 'soon']), ROOT, host, NOW)).toThrow('--expires-in must be a whole number of seconds');
  });

  it('refuses an --expires-in past the longest lifetime as a usage error, before anything is built (a huge one was an Invalid Date after the split was paid)', () => {
    for (const huge of ['99999999999999999999', String(MAX_OFFER_LIFETIME_S + 1)]) {
      const args = parseArgs(['swap', 'make', ...TERMS, '--network', 'undeployed', '--expires-in', huge]);
      expect(() => prepareMake(args, ROOT, host, NOW)).toThrow(UsageError);
      expect(() => makeTermsOf(args, NOW)).toThrow(`--expires-in may be at most ${MAX_OFFER_LIFETIME_S} seconds`);
    }
    expect(makeTermsOf(parseArgs(['swap', 'make', ...TERMS, '--expires-in', String(MAX_OFFER_LIFETIME_S)]), NOW).expiresAt).toEqual(new Date(NOW.getTime() + MAX_OFFER_LIFETIME_S * 1000));
  });
});

describe('make --for', () => {
  const SHIELDED = 'mn_shield-addr_undeployed1eewyhenzx3mvzh73vsqezm67dd9wg54dnx0c9dqxzyvr7ge8gw2qh866skk5l5etgrdrl7xvr2gffxpkkhctka4v2ylqkt98m24gdxsucc2pf';

  it('reads the shielded address the offer is made for, and none without it', () => {
    expect(makeTermsOf(parseArgs(['swap', 'make', ...TERMS, '--for', SHIELDED]), NOW).for).toBe(SHIELDED);
    expect(makeTermsOf(parseArgs(['swap', 'make', ...TERMS]), NOW)).not.toHaveProperty('for');
  });

  it.each([
    ['an unshielded address', 'mn_addr_undeployed1xyz'],
    ['a wallet name', 'bob'],
  ])('refuses %s as a usage error, before anything is built', (_case, value) => {
    const args = parseArgs(['swap', 'make', ...TERMS, '--for', value]);
    expect(() => makeTermsOf(args, NOW)).toThrow(UsageError);
    expect(() => makeTermsOf(args, NOW)).toThrow(`--for must be the shielded address (mn_shield-addr_...) of the wallet the offer is made for, not "${value}"`);
  });
});

describe('take', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mn-swap-take-')); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const offerFile = (overrides: { network?: string; expiresAt?: Date; tx?: string } = {}) => {
    const read = rcEngine.ledger.readOffer(SWAP_OFFER_HEX);
    const file = join(dir, 'offer.json');
    writeFileSync(file, encodeOfferEnvelope({
      network: (overrides.network ?? 'undeployed') as 'undeployed', id: read.id, terms: { give: read.give!, want: read.want },
      expiresAt: overrides.expiresAt ?? new Date(NOW.getTime() + 60_000), tx: overrides.tx ?? SWAP_OFFER_HEX,
    }));
    return file;
  };
  const take = (file: string, terms = TERMS) => prepareTake(parseArgs(['swap', 'take', file, ...terms, '--network', 'undeployed']), ROOT, host, NOW);

  it('reads a real offer file at the agreed terms', async () => {
    const { offer, agreed, target } = await take(offerFile());
    expect(target.network).toBe('undeployed');
    expect(offer.envelope.terms).toEqual(agreed);
  });

  it('refuses other terms, an expired offer, an offer for another network, and a file whose bytes say otherwise', async () => {
    await expect(take(offerFile(), ['--give', '11', '--give-token', OFFER_GIVE, '--want', '7', '--want-token', OFFER_WANT])).rejects.toBeInstanceOf(TermsMismatchError);
    await expect(take(offerFile({ expiresAt: NOW }))).rejects.toBeInstanceOf(OfferExpiredError);
    await expect(take(offerFile({ network: 'preview' }))).rejects.toThrow('The offer is for preview, not undeployed');
    await expect(take(offerFile({ tx: SWAP_OFFER_HEX.slice(0, -2) + '00' }))).rejects.toBeInstanceOf(NotAnOfferError);
    await expect(take(join(dir, 'missing.json'))).rejects.toThrow("Can't read the offer file");
  });
});

// Regression: `swap make --out <unwritable path>` built and submitted the offer, then failed UNKNOWN ENOENT writing the file, leaving an open offer with no file.
describe('make --out', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mn-swap-out-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const make = (out: string) => () => makeTermsOf(parseArgs(['swap', 'make', ...TERMS, '--out', out]), NOW);

  it('takes a new file in a folder that exists', () => {
    expect(make(join(dir, 'offer.json'))().out).toBe(join(dir, 'offer.json'));
  });

  it.each([
    ['in a folder that does not exist', () => join(dir, 'no-such-folder', 'offer.json'), 'does not exist'],
    ['that is a folder', () => dir, 'is a folder'],
    ['that exists', () => { const f = join(dir, 'taken.json'); writeFileSync(f, '{}'); return f; }, 'already exists'],
  ])('refuses a file %s as INVALID_ARGS, before anything is built', (_case, out, reason) => {
    const path = out();
    expect(make(path)).toThrow(UsageError);
    expect(make(path)).toThrow(reason);
  });
});

