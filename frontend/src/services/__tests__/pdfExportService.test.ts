import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransactionHistoryItem } from '../../components/TransactionHistory';
import { generateBulkPDF, generatePDF } from '../pdfExportService';

const doc = vi.hoisted(() => ({
  internal: { pageSize: { getWidth: () => 210, getHeight: () => 297 } },
  setFontSize: vi.fn(),
  setFont: vi.fn(),
  text: vi.fn(),
  save: vi.fn(),
  addPage: vi.fn(),
}));

vi.mock('jspdf', () => ({
  default: function MockPDF() {
    return doc;
  },
}));

const transfer: TransactionHistoryItem = {
  id: '12345678-abcd',
  amount: 42.75,
  asset: 'USDC',
  recipient: 'GRECIPIENT',
  status: 'completed',
  timestamp: '2026-01-12T12:00:00Z',
};

const printed = () => doc.text.mock.calls.map(([text]) => text);

describe('pdfExportService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should generate PDF for single transaction', () => {
    generatePDF(transfer);
    expect(doc.save).toHaveBeenCalledTimes(1);
    expect(doc.save).toHaveBeenCalledWith('receipt-12345678-abcd.pdf');
    expect(printed()).toContain('Transaction Receipt');
    expect(printed()).not.toContain('Memo:');
    expect(printed()).not.toContain('Additional Details');
  });

  it('should include transaction details in PDF', () => {
    generatePDF({ ...transfer, memo: 'Rent', details: { Fee: 1.25, Network: 'Stellar' } });
    expect(printed().slice(1, -1)).toEqual([
      'Transaction ID:', transfer.id,
      'Amount:', '42.75 USDC',
      'Recipient:', transfer.recipient,
      'Status:', 'completed',
      'Timestamp:', new Date(transfer.timestamp).toLocaleString(),
      'Memo:', 'Rent',
      'Additional Details', 'Fee:', '1.25', 'Network:', 'Stellar',
    ]);
    expect(printed().slice(-1)[0]).toMatch(/^Generated: /);
  });

  it('should generate bulk PDF for multiple transactions', () => {
    const second = { ...transfer, id: '87654321-efgh', amount: 9, asset: 'XLM' };
    const from = new Date('2026-01-01T12:00:00Z');
    const to = new Date('2026-01-31T12:00:00Z');
    generateBulkPDF([transfer, second], { from, to });
    const date = new Date(transfer.timestamp).toLocaleDateString();
    expect(printed().slice(0, -1)).toEqual([
      'Transaction Export',
      `Period: ${from.toLocaleDateString()} to ${to.toLocaleDateString()}`,
      'ID', 'Amount', 'Asset', 'Status', 'Timestamp',
      '12345678...', '42.75', 'USDC', 'completed', date,
      '87654321...', '9', 'XLM', 'completed', date,
    ]);
    expect(doc.save).toHaveBeenCalledTimes(1);
    expect(doc.save).toHaveBeenCalledWith('export-2026-01-01-to-2026-01-31.pdf');
  });

  it('continues long receipts on another page', () => {
    const details = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`Field ${i}`, i]));
    generatePDF({ ...transfer, details });
    expect(doc.addPage).toHaveBeenCalled();
    expect(printed()).toContain('Field 39:');
  });

  it('exports every row across pages and defaults to the current UTC date', () => {
    generateBulkPDF(Array.from({ length: 40 }, () => transfer));
    expect(doc.addPage).toHaveBeenCalled();
    expect(printed().filter((text) => text === '12345678...')).toHaveLength(40);
    expect(doc.save).toHaveBeenCalledWith('export-2026-02-01.pdf');
  });
});
