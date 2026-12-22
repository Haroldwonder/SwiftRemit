import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { FeePreview } from '../FeePreview';
import * as feeService from '../../services/feePreviewService';
import type { FeeBreakdown } from '../../services/feePreviewService';

vi.mock('../../services/feePreviewService');

const mockFee: FeeBreakdown = {
  platformFeeBps: 250,
  platformFeeAmount: 2.5,
  protocolFeeAmount: 0.5,
  integratorFeeAmount: 0.25,
  corridorFeeAmount: 0.75,
  totalFeeAmount: 4,
  netAmount: 96,
  token: 'USDC',
  corridor: 'NG-USD',
  quoteExpiresAt: new Date(Date.now() + 30_000).toISOString(),
};

describe('FeePreview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(feeService.subscribeToFxQuotes).mockReturnValue(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows empty state when no amount is provided', () => {
    render(<FeePreview amount={0} corridor="NG-USD" />);

    expect(screen.getByText('Enter amount and corridor')).toBeInTheDocument();
    expect(feeService.getFeePreview).not.toHaveBeenCalled();
  });

  it('shows empty state when no corridor is provided', () => {
    render(<FeePreview amount={100} corridor="" />);

    expect(screen.getByText('Enter amount and corridor')).toBeInTheDocument();
  });

  it('shows loading spinner during calculation', () => {
    vi.mocked(feeService.getFeePreview).mockImplementation(() => new Promise(() => {}));

    render(<FeePreview amount={100} corridor="NG-USD" />);

    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByLabelText('Loading fee calculation')).toBeInTheDocument();
    expect(screen.getByText('Calculating fees...')).toBeInTheDocument();
  });

  it('displays the fee breakdown after calculation', async () => {
    vi.mocked(feeService.getFeePreview).mockResolvedValue(mockFee);

    render(<FeePreview amount={100} corridor="NG-USD" />);

    await waitFor(() => expect(screen.getByRole('region', { name: 'Fee breakdown' })).toBeInTheDocument());

    expect(screen.getByText('Platform Fee (2.50%):')).toBeInTheDocument();
    expect(screen.getByText('$2.50')).toBeInTheDocument();
    expect(screen.getByText('Protocol Fee:')).toBeInTheDocument();
    expect(screen.getByText('$0.50')).toBeInTheDocument();
    expect(screen.getByText('Integrator Fee:')).toBeInTheDocument();
    expect(screen.getByText('$0.25')).toBeInTheDocument();
    expect(screen.getByText('Corridor Fee (NG-USD, USDC):')).toBeInTheDocument();
    expect(screen.getByText('$0.75')).toBeInTheDocument();
    expect(screen.getByText('Total Fee:')).toBeInTheDocument();
    expect(screen.getByText('$4.00')).toBeInTheDocument();
    expect(screen.getByText('Net Amount:')).toBeInTheDocument();
    expect(screen.getByText('$96.00')).toBeInTheDocument();
  });

  it('shows an error message when the API fails', async () => {
    const error = new Error('API Error');
    vi.mocked(feeService.getFeePreview).mockRejectedValue(error);
    const onError = vi.fn();

    render(<FeePreview amount={100} corridor="NG-USD" onError={onError} />);

    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());

    expect(screen.getByText('Could not calculate fees')).toBeInTheDocument();
    expect(onError).toHaveBeenCalledWith(error);
  });
});
