import { describe, it, expect } from 'vitest';
import {
  encodeCursor,
  decodeCursor,
  buildCursorWhereClause,
  getNextCursor,
} from '../services/cursor-pagination';

describe('cursor-pagination', () => {
  describe('encodeCursor / decodeCursor', () => {
    it('should encode and decode cursor correctly', () => {
      const cursor = encodeCursor(42);
      expect(cursor).toBe(Buffer.from('id:42').toString('base64'));
      expect(decodeCursor(cursor)).toBe('42');
    });

    it('should handle numeric IDs', () => {
      const cursor = encodeCursor(123456789);
      expect(decodeCursor(cursor)).toBe('123456789');
      expect(typeof decodeCursor(cursor)).toBe('string');
    });

    it('should handle string IDs', () => {
      const cursor = encodeCursor('abc-123');
      expect(decodeCursor(cursor)).toBe('abc-123');
    });

    it('should reject invalid cursor formats', () => {
      expect(() => decodeCursor('not-a-valid-cursor')).toThrow('Invalid cursor format');
      expect(() => decodeCursor(Buffer.from('foo:1').toString('base64'))).toThrow(
        'Invalid cursor format',
      );
      expect(() => decodeCursor('')).toThrow('Invalid cursor format');
    });
  });

  describe('buildCursorWhereClause', () => {
    it('should build WHERE clause without cursor', () => {
      expect(buildCursorWhereClause()).toEqual({ where: '', params: [] });
      expect(buildCursorWhereClause(null)).toEqual({ where: '', params: [] });
      expect(buildCursorWhereClause('')).toEqual({ where: '', params: [] });
    });

    it('should build WHERE clause with valid cursor', () => {
      const cursor = encodeCursor(7);
      expect(buildCursorWhereClause(cursor)).toEqual({
        where: 'AND id > $1',
        params: ['7'],
      });
    });

    it('should throw on invalid cursor', () => {
      expect(() => buildCursorWhereClause('bogus')).toThrow('Invalid cursor');
    });
  });

  describe('getNextCursor', () => {
    it('should return null when no more items', () => {
      expect(getNextCursor([{ id: 1 }, { id: 2 }], 3, 2)).toBeNull();
    });

    it('should return encoded last id when over-fetched', () => {
      const items = [{ id: 1 }, { id: 2 }, { id: 3 }];
      expect(getNextCursor(items, 3, 2)).toBe(encodeCursor(3));
    });
  });
});
