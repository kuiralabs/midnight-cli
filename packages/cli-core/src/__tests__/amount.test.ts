// Amounts as mn reads and prints them, and the sync timeouts: core's.

import { describe, it, expect } from 'vitest';
import { nightAmountJson, nightAmountText, nightToMicro, parseAmount, parseTokenType, parseTokenUnits } from '../lib/amount.ts';
import { SYNC_ATTEMPT_REMOTE_TIMEOUT_MS, SYNC_ATTEMPT_TIMEOUT_MS } from '../lib/constants.ts';
import { UsageError } from '../lib/errors.ts';
import { ERROR_CODES, EXIT_INVALID_ARGS, classifyError } from '../lib/exit-codes.ts';
import { CORE_CODES } from '../../../../test-support/core-codes.ts';

describe('nightToMicro', () => {
  it('converts whole NIGHT to micro-NIGHT', () => {
    expect(nightToMicro(1)).toBe(1_000_000n);
    expect(nightToMicro(100)).toBe(100_000_000n);
    expect(nightToMicro(1000)).toBe(1_000_000_000n);
  });

  it('converts fractional NIGHT to micro-NIGHT', () => {
    expect(nightToMicro(0.5)).toBe(500_000n);
    expect(nightToMicro(0.000001)).toBe(1n);
    expect(nightToMicro(1.5)).toBe(1_500_000n);
    expect(nightToMicro(0.123456)).toBe(123_456n);
  });

  it('throws for zero amount', () => {
    expect(() => nightToMicro(0)).toThrow('greater than 0');
  });

  it('throws for negative amount', () => {
    expect(() => nightToMicro(-1)).toThrow('greater than 0');
  });

  it('throws for Infinity', () => {
    expect(() => nightToMicro(Infinity)).toThrow('finite number');
  });

  it('throws for NaN', () => {
    expect(() => nightToMicro(NaN)).toThrow('finite number');
  });

  it('handles large amounts', () => {
    expect(nightToMicro(999_999)).toBe(999_999_000_000n);
  });
});

describe('parseAmount: exact amounts only (NIGHT has 6 decimals)', () => {
  // Found live: "1.0000001" was accepted and 1.000000 NIGHT was sent; the
  // conversion rounds, so "1.0000005" would have sent 1.000001.
  it.each(['1.0000001', '1.0000005', '0.0000001'])('refuses %s: more decimals than NIGHT has', (input) => {
    expect(() => parseAmount(input)).toThrow(`Invalid amount: "${input}" — NIGHT has 6 decimals, this has 7`);
  });

  it.each(['1e3', '-5', '1,000', '0x10', 'Infinity', '.', '1.2.3', '+1'])('refuses %j: not a plain positive decimal', (input) => {
    expect(() => parseAmount(input)).toThrow(`Invalid amount: "${input}" — must be a positive number, e.g. 1.5`);
  });

  it.each([
    ['1.000001', 1_000_001n], ['.5', 500_000n], ['1.', 1_000_000n], [' 2 ', 2_000_000n], ['007', 7_000_000n], ['999999999.999999', 999_999_999_999_999n],
  ] as const)('accepts %j as exactly %s micro-NIGHT', (input, micro) => {
    expect(parseAmount(input)).toBe(micro);
  });

  // A JS number carries 2^53 (about 9.007e15 micro-NIGHT, 9.007e9 NIGHT) exactly; the digits are read as an integer instead.
  // (Up to the whole supply, 24e9 NIGHT: more is refused.)
  it.each([
    ['23999999999.999999', 23_999_999_999_999_999n],
    ['9007199254.740993', 9_007_199_254_740_993n],
    ['12345678901.123457', 12_345_678_901_123_457n],
  ] as const)('accepts %j, above what a number carries, as exactly %s micro-NIGHT', (input, micro) => {
    expect(parseAmount(input)).toBe(micro);
    expect(nightAmountText(parseAmount(input))).toBe(input);
  });
});

describe('parseAmount', () => {
  it('parses integer amounts', () => {
    expect(parseAmount('100')).toBe(100_000_000n);
    expect(parseAmount('1')).toBe(1_000_000n);
    expect(parseAmount('1000000')).toBe(1_000_000_000_000n);
  });

  it('parses decimal amounts', () => {
    expect(parseAmount('0.5')).toBe(500_000n);
    expect(parseAmount('1.23')).toBe(1_230_000n);
    expect(parseAmount('0.000001')).toBe(1n);
  });

  it('throws for non-numeric strings', () => {
    expect(() => parseAmount('abc')).toThrow('Invalid amount');
    expect(() => parseAmount('')).toThrow('Invalid amount');
    expect(() => parseAmount('hello')).toThrow('Invalid amount');
  });

  it('throws for zero', () => {
    expect(() => parseAmount('0')).toThrow('greater than 0');
  });

  it('throws for negative amounts', () => {
    expect(() => parseAmount('-10')).toThrow('Invalid amount: "-10" — must be a positive number');
  });

  it('throws for Infinity', () => {
    expect(() => parseAmount('Infinity')).toThrow('Invalid amount');
  });

  // `mn transfer bob 0` was reported with code UNKNOWN and exit 1.
  it('refuses a bad amount as a usage mistake, which the caller fixes', () => {
    for (const amount of ['0', '-5', 'abc', 'Infinity']) {
      const refused = (() => { try { parseAmount(amount); } catch (err) { return err as Error; } throw new Error(`${amount} was accepted`); })();
      expect(refused).toBeInstanceOf(UsageError);
      expect(classifyError(refused, CORE_CODES)).toEqual({ exitCode: EXIT_INVALID_ARGS, errorCode: ERROR_CODES.INVALID_ARGS });
    }
  });
});

describe('nightAmountText and nightAmountJson: an amount as mn prints it', () => {
  // The words the commands printed when amounts were numbers, String(Number(text)), for amounts a number carried exactly (all parseAmount took then).
  // Regression: --json carried the amount as a number, though help says a NIGHT string and balances and fees are strings.
  it.each(['100', '1.5', '0.5', '0.000001', '1.000001', '123.45', '999999999.999999', '4000000000.000001', '8000000000.000011', '7', '0.1'])('%s as written, and as the string --json carries', (text) => {
    expect(nightAmountText(parseAmount(text))).toBe(String(Number(text)));
    expect(nightAmountJson(parseAmount(text))).toBe(String(Number(text)));
  });

  it('carries an amount past 2^53 micro-NIGHT exactly in --json', () => {
    expect(nightAmountJson(parseAmount('9999999999.000001'))).toBe('9999999999.000001');
  });

  it('drops trailing zeros and a bare point, as a number did', () => {
    expect(nightAmountText(parseAmount('1.50'))).toBe('1.5');
    expect(nightAmountText(parseAmount('2.'))).toBe('2');
    expect(nightAmountText(parseAmount('.25'))).toBe('0.25');
  });
});

describe('sync timeout constants', () => {
  it('remote timeout is longer than local timeout', () => {
    expect(SYNC_ATTEMPT_REMOTE_TIMEOUT_MS).toBeGreaterThan(SYNC_ATTEMPT_TIMEOUT_MS);
  });

  it('local timeout is 30 seconds', () => {
    expect(SYNC_ATTEMPT_TIMEOUT_MS).toBe(30_000);
  });

  it('remote timeout is 120 seconds', () => {
    expect(SYNC_ATTEMPT_REMOTE_TIMEOUT_MS).toBe(120_000);
  });
});

// An amount past the whole supply passed validation, and failed only once a
// wallet had synced (or, for an airdrop, at the chain).
describe('parseAmount and the NIGHT supply', () => {
  it('takes the whole supply, 24 billion NIGHT', () => {
    expect(parseAmount('24000000000')).toBe(24_000_000_000n * 1_000_000n);
  });

  it.each(['24000000000.000001', '1000000000000'])('refuses %s as more than all the NIGHT there is', (amount) => {
    expect(() => parseAmount(amount)).toThrow(UsageError);
    expect(() => parseAmount(amount)).toThrow('more than all the NIGHT there is (24000000000)');
  });
});

// A token other than NIGHT is named by its raw type and counted in its smallest unit (transfer --token, grant deposit --token, swap make).
describe('parseTokenType and parseTokenUnits', () => {
  const TYPE = 'ab'.repeat(32);

  it('takes a raw type of 64 hex characters, in either case, as lowercase', () => {
    expect(parseTokenType(TYPE.toUpperCase(), 'token')).toBe(TYPE);
  });

  it.each(['ab', 'zz'.repeat(32), TYPE + '00'])('refuses %s as not a token type, naming the flag', (value) => {
    expect(() => parseTokenType(value, 'token')).toThrow(UsageError);
    expect(() => parseTokenType(value, 'token')).toThrow(`--token must be a token type, 64 hex characters, not "${value}"`);
  });

  it('takes a whole number of the smallest unit exactly, up to a 128-bit coin value', () => {
    expect(parseTokenUnits('1000')).toBe(1000n);
    expect(parseTokenUnits(((1n << 128n) - 1n).toString())).toBe((1n << 128n) - 1n);
  });

  it.each(['0', '1.5', '-3', '007', 'ten'])('refuses %s as not a whole amount above 0', (amount) => {
    expect(() => parseTokenUnits(amount)).toThrow(`With --token the amount is a whole number of the token's smallest unit, above 0, not "${amount}"`);
  });

  it('refuses an amount above a 128-bit coin value', () => {
    expect(() => parseTokenUnits((1n << 128n).toString())).toThrow('a coin\'s value is 128 bits');
  });
});
