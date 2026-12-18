import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PDFExport } from '../PDFExport';
import type { TransactionHistoryItem } from '../TransactionHistory';
import { generateBulkPDF, generatePDF } from '../../services/pdfExportService';

vi.mock('../../services/pdfExportService', () => ({
  generatePDF: vi.fn(),
  generateBulkPDF: vi.fn(),
}));

const transfer: TransactionHistoryItem = {
  id: 'tx-1', amount: 50, asset: 'USDC', recipient: 'GRECIPIENT',
  status: 'completed', timestamp: '2026-01-01T00:00:00Z',
};
const transactions = [
  transfer,
  { ...transfer, id: 'tx-2', timestamp: '2026-01-10T00:00:00Z' },
  { ...transfer, id: 'tx-3', timestamp: '2026-01-20T00:00:00Z' },
  { ...transfer, id: 'tx-4', timestamp: '2026-01-30T00:00:00Z' },
];

const bulkButton = () => screen.getByRole('button', { name: /^Export \d+ transactions to PDF$/ });

describe('PDFExport', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('should render export controls', () => {
    render(<PDFExport transactions={transactions} />);
    expect(screen.getByLabelText('Export date range start')).toHaveAttribute('type', 'date');
    expect(screen.getByLabelText('Export date range end')).toHaveAttribute('type', 'date');
    expect(bulkButton()).toBeEnabled();
    expect(screen.getAllByRole('button', { name: /^Export transaction / })).toHaveLength(4);
  });

  it('should export a single transaction PDF', () => {
    render(<PDFExport transactions={transactions} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export transaction tx-2 to PDF' }));
    expect(generatePDF).toHaveBeenCalledTimes(1);
    expect(generatePDF).toHaveBeenCalledWith(transactions[1]);
    expect(generateBulkPDF).not.toHaveBeenCalled();
  });

  it('should export a bulk PDF with all transactions', () => {
    render(<PDFExport transactions={transactions} />);
    fireEvent.click(bulkButton());
    expect(generateBulkPDF).toHaveBeenCalledWith(transactions, undefined);
    expect(generatePDF).not.toHaveBeenCalled();
  });

  it('should filter transactions by date range including both boundaries', () => {
    render(<PDFExport transactions={transactions} />);
    fireEvent.change(screen.getByLabelText('Export date range start'), { target: { value: '2026-01-10' } });
    fireEvent.change(screen.getByLabelText('Export date range end'), { target: { value: '2026-01-20' } });
    fireEvent.click(bulkButton());
    expect(generateBulkPDF).toHaveBeenCalledWith([transactions[1], transactions[2]], {
      from: new Date('2026-01-10'), to: new Date('2026-01-20'),
    });
  });

  it('should disable export when there are no transactions', () => {
    render(<PDFExport transactions={[]} />);
    expect(bulkButton()).toBeDisabled();
    fireEvent.click(bulkButton());
    expect(generateBulkPDF).not.toHaveBeenCalled();
  });

  it('reports receipt and bulk generation failures without disabling export', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('PDF unavailable');
    vi.mocked(generatePDF).mockImplementationOnce(() => { throw failure; });
    vi.mocked(generateBulkPDF).mockImplementationOnce(() => { throw failure; });
    render(<PDFExport transactions={[transfer]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Export transaction tx-1 to PDF' }));
    fireEvent.click(bulkButton());
    expect(log).toHaveBeenCalledWith('Failed to generate PDF', failure);
    expect(log).toHaveBeenCalledWith('Failed to generate bulk PDF', failure);
    expect(bulkButton()).toBeEnabled();
  });
});
