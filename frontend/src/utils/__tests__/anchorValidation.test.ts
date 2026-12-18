import { describe, expect, it } from 'vitest';
import { parseList, parseStrictDecimal, validateAnchorNumbers } from '../anchorValidation';

describe('parseStrictDecimal', () => {
  it.each([['0', 0], ['12', 12], [' 12.50 ', 12.5], ['0.01', 0.01]] as [string, number][])(
    'parses %s', (raw, expected) => {
      expect(parseStrictDecimal(raw)).toBe(expected);
    }
  );

  it.each(['', ' ', '-1', '+2', '1e2', '0x10', '1 2', '3,5', '.5', '1.', '10USD', 'NaN', 'Infinity'])(
    'rejects "%s" without coercion', (raw) => {
      expect(parseStrictDecimal(raw)).toBeNull();
    }
  );

  it('rejects decimal strings that overflow', () => {
    expect(parseStrictDecimal('9'.repeat(400))).toBeNull();
  });
});

describe('validateAnchorNumbers', () => {
  const input = {
    deposit_fee_percent: '1.25',
    withdrawal_fee_percent: '2',
    min_amount: '5',
    max_amount: '1000',
  };

  it('accepts valid input and returns parsed numbers', () => {
    expect(validateAnchorNumbers(input)).toEqual({
      valid: true,
      errors: {},
      values: { deposit_fee_percent: 1.25, withdrawal_fee_percent: 2, min_amount: 5, max_amount: 1000 },
    });
  });

  for (const field of ['deposit_fee_percent', 'withdrawal_fee_percent'] as const) {
    it(`allows an explicit 0% fee but not an empty one for ${field}`, () => {
      expect(validateAnchorNumbers({ ...input, [field]: '0' }).values?.[field]).toBe(0);
      expect(validateAnchorNumbers({ ...input, [field]: ' ' })).toEqual({
        valid: false, values: null, errors: { [field]: expect.stringContaining('required') },
      });
    });

    it(`rejects ${field} over 100% and accepts exactly 100%`, () => {
      expect(validateAnchorNumbers({ ...input, [field]: '100' }).valid).toBe(true);
      expect(validateAnchorNumbers({ ...input, [field]: '100.01' })).toEqual({
        valid: false, values: null, errors: { [field]: expect.stringContaining('100%') },
      });
    });
  }

  it.each(Object.keys(input))('never coerces invalid %s to 0', (field) => {
    expect(validateAnchorNumbers({ ...input, [field]: '1abc' })).toEqual({
      valid: false, values: null, errors: { [field]: expect.stringContaining('number') },
    });
  });

  it('rejects max_amount of 0 even with a zero minimum', () => {
    expect(validateAnchorNumbers({ ...input, min_amount: '0', max_amount: '0' })).toEqual({
      valid: false, values: null, errors: { max_amount: 'Maximum amount must be greater than 0.' },
    });
  });

  it('rejects min greater than max but allows equal bounds', () => {
    expect(validateAnchorNumbers({ ...input, max_amount: '4' })).toEqual({
      valid: false, values: null, errors: { max_amount: expect.stringContaining('minimum amount') },
    });
    expect(validateAnchorNumbers({ ...input, max_amount: '5' }).valid).toBe(true);
  });
});

describe('parseList', () => {
  it('trims entries, drops empty values and preserves order', () => {
    expect(parseList(' USD, ,EUR,, NGN ,')).toEqual(['USD', 'EUR', 'NGN']);
    expect(parseList(' , , ')).toEqual([]);
    expect(parseList('')).toEqual([]);
  });
});
