// The offer file: written and read back, refused when it isn't one or says
// other than its transaction, and refused once past the maker's expiry.

import { describe, it, expect } from 'vitest';
import { assertEnvelopeMatches, assertOfferUnexpired, decodeOfferEnvelope, encodeOfferEnvelope, OfferExpiredError, type OfferEnvelope } from '../lib/offer-envelope.ts';
import { classifyError, ERROR_CODES, EXIT_INVALID_ARGS } from '../lib/exit-codes.ts';
import { NotAnOfferError } from '../lib/swap-offer.ts';
import { CORE_CODES } from '../../../../test-support/core-codes.ts';

const A = '00'.repeat(31) + '01';
const B = '00'.repeat(31) + '02';
const ENVELOPE: OfferEnvelope = {
  network: 'undeployed',
  id: 'ab'.repeat(32),
  terms: { give: { token: A, amount: 10n }, want: { token: B, amount: 12345678901234567890n } },
  expiresAt: new Date('2026-11-03T12:00:00.000Z'),
  tx: 'beef',
};

const TARGET = 'mn_shield-addr_undeployed1eewyhenzx3mvzh73vsqezm67dd9wg54dnx0c9dqxzyvr7ge8gw2qh866skk5l5etgrdrl7xvr2gffxpkkhctka4v2ylqkt98m24gdxsucc2pf';
const FOR_TARGET: OfferEnvelope = { ...ENVELOPE, for: TARGET };

describe('the offer file', () => {
  it('writes an offer made for one wallet as version 2, naming the wallet, and reads it back', () => {
    const text = encodeOfferEnvelope(FOR_TARGET);
    expect(JSON.parse(text)).toMatchObject({ version: 2, for: TARGET });
    expect(decodeOfferEnvelope(text)).toEqual(FOR_TARGET);
    expect(JSON.parse(encodeOfferEnvelope(ENVELOPE))).not.toHaveProperty('for');
  });

  it('matches an offer made for one wallet against bytes that show only what it wants, and only then', () => {
    const sealed = { id: ENVELOPE.id, want: ENVELOPE.terms.want, nullifiers: [] };
    const open = { ...sealed, give: ENVELOPE.terms.give };
    expect(() => assertEnvelopeMatches(FOR_TARGET, sealed)).not.toThrow();
    expect(() => assertEnvelopeMatches(ENVELOPE, sealed)).toThrow('its transaction pays what it gives to one wallet, but the offer file doesn\'t say which ("for")');
    expect(() => assertEnvelopeMatches(FOR_TARGET, open)).toThrow('the offer file says it is made for one wallet, but its transaction lets anyone take what it gives');
    expect(() => assertEnvelopeMatches(FOR_TARGET, { ...sealed, want: { token: B, amount: 1n } })).toThrow('states other terms than its transaction holds');
  });

  it('reads back what was written, amounts of any size included', () => {
    const text = encodeOfferEnvelope(ENVELOPE);
    expect(JSON.parse(text)).toMatchObject({ kind: 'midnight-swap-offer', version: 1, terms: { want: { amount: '12345678901234567890' } } });
    expect(decodeOfferEnvelope(text)).toEqual(ENVELOPE);
  });

  it.each([
    ['text that is not JSON', 'zswapoffer1qq…', 'not JSON'],
    ['JSON of another kind', JSON.stringify({ kind: 'contract' }), 'not an offer file'],
    ['a version this mn does not read', JSON.stringify({ ...JSON.parse(encodeOfferEnvelope(ENVELOPE)), version: 3 }), 'the offer file is version 3; this mn reads versions 1 and 2'],
    ['a version 1 file that names a wallet', JSON.stringify({ ...JSON.parse(encodeOfferEnvelope(ENVELOPE)), for: TARGET }), 'names a wallet in "for", which a version 1 file doesn\'t'],
    ['a version 2 file that names no wallet', JSON.stringify({ ...JSON.parse(encodeOfferEnvelope(ENVELOPE)), version: 2 }), 'made for one wallet, but "for" is not a shielded address'],
    ['a version 2 file whose for is no shielded address', JSON.stringify({ ...JSON.parse(encodeOfferEnvelope(FOR_TARGET)), for: 'mn_addr_undeployed1xyz' }), 'made for one wallet, but "for" is not a shielded address'],
    ['a leg with no amount', JSON.stringify({ ...JSON.parse(encodeOfferEnvelope(ENVELOPE)), terms: { give: { token: A }, want: { token: B, amount: '1' } } }), "give is not a token and a whole amount"],
    ['an expiry that is not a date', JSON.stringify({ ...JSON.parse(encodeOfferEnvelope(ENVELOPE)), expiresAt: 'soon' }), 'not a date'],
    ['a network mn does not know', JSON.stringify({ ...JSON.parse(encodeOfferEnvelope(ENVELOPE)), network: 'mars' }), 'the offer file names a network mn does not know ("mars"): it reads offers for mainnet, preprod, preview, undeployed'],
    ['a network that is not a name', JSON.stringify({ ...JSON.parse(encodeOfferEnvelope(ENVELOPE)), network: 'x'.repeat(500) }), '("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx…")'],
  ])('refuses %s as no offer', (_case, text, reason) => {
    expect(() => decodeOfferEnvelope(text)).toThrow(NotAnOfferError);
    expect(() => decodeOfferEnvelope(text)).toThrow(reason);
  });

  it('refuses a file whose id or terms are not its transaction\'s', () => {
    const read = { id: ENVELOPE.id, give: ENVELOPE.terms.give, want: ENVELOPE.terms.want, nullifiers: [] };
    expect(() => assertEnvelopeMatches(ENVELOPE, read)).not.toThrow();
    expect(() => assertEnvelopeMatches(ENVELOPE, { ...read, id: 'cd'.repeat(32) })).toThrow("the offer file's id is not its transaction's");
    expect(() => assertEnvelopeMatches(ENVELOPE, { ...read, give: { token: A, amount: 11n } })).toThrow('states other terms than its transaction holds');
  });

  it('refuses an offer from its expiry on, as the caller\'s to fix', () => {
    expect(() => assertOfferUnexpired(ENVELOPE, new Date('2026-11-03T11:59:59.999Z'))).not.toThrow();
    const err = (() => { try { assertOfferUnexpired(ENVELOPE, ENVELOPE.expiresAt); } catch (e) { return e; } })() as OfferExpiredError;
    expect(err).toBeInstanceOf(OfferExpiredError);
    expect(err.message).toBe(`The offer ${'ab'.repeat(8)}… expired at 2026-11-03T12:00:00.000Z; ask the maker for a new one`);
    expect(classifyError(err, CORE_CODES)).toEqual({ exitCode: EXIT_INVALID_ARGS, errorCode: ERROR_CODES.OFFER_EXPIRED });
  });
});
