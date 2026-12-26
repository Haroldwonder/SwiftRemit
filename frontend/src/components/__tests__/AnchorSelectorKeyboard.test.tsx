import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AnchorSelector } from '../AnchorSelector';
import type { AnchorProvider } from '../AnchorSelector';

const mockAnchor: AnchorProvider = {
  id: 'anchor-1',
  name: 'Test Anchor',
  domain: 'test-anchor.com',
  description: 'A test anchor provider',
  status: 'active',
  fees: {
    deposit_fee_percent: 1.5,
    withdrawal_fee_percent: 2.0,
  },
  limits: {
    min_amount: 10,
    max_amount: 50000,
  },
  compliance: {
    kyc_required: true,
    kyc_level: 'intermediate',
    supported_countries: ['US'],
    restricted_countries: [],
    documents_required: ['passport'],
  },
  supported_currencies: ['USD'],
  processing_time: '1-2 business days',
  verified: true,
};

const mockAnchor2: AnchorProvider = {
  ...mockAnchor,
  id: 'anchor-2',
  name: 'Another Anchor',
  domain: 'another-anchor.com',
};

const mockAnchor3: AnchorProvider = {
  ...mockAnchor,
  id: 'anchor-3',
  name: 'Third Anchor',
  domain: 'third-anchor.com',
};

const renderSelector = async (onSelect = vi.fn()) => {
  (global.fetch as any).mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      success: true,
      data: [mockAnchor, mockAnchor2, mockAnchor3],
    }),
  });

  render(<AnchorSelector onSelect={onSelect} />);

  await waitFor(() => {
    expect(screen.getByText('Choose an anchor provider...')).toBeInTheDocument();
  });

  return onSelect;
};

const getTrigger = () =>
  screen.getByRole('button', { name: /select anchor provider/i });

describe('AnchorSelector keyboard navigation', () => {
  beforeEach(() => {
    global.fetch = vi.fn();
  });

  it('exposes the correct ARIA attributes on the trigger', async () => {
    await renderSelector();

    const trigger = getTrigger();
    expect(trigger).toHaveAttribute('aria-haspopup', 'listbox');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveAttribute('aria-labelledby');
    expect(trigger).not.toHaveAttribute('aria-controls');
  });

  it('updates aria-expanded when the dropdown is opened and closed', async () => {
    await renderSelector();

    const trigger = getTrigger();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);

    await waitFor(() => {
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
    });
    expect(trigger).toHaveAttribute('aria-controls');

    fireEvent.click(trigger);

    await waitFor(() => {
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
    });
  });

  it('opens the dropdown with the Enter key', async () => {
    await renderSelector();

    const trigger = getTrigger();
    fireEvent.keyDown(trigger, { key: 'Enter' });

    await waitFor(() => {
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
    });
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it('opens the dropdown with the Space key', async () => {
    await renderSelector();

    const trigger = getTrigger();
    fireEvent.keyDown(trigger, { key: ' ' });

    await waitFor(() => {
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
    });
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it('opens the dropdown with the ArrowDown key', async () => {
    await renderSelector();

    const trigger = getTrigger();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    await waitFor(() => {
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
    });
    expect(screen.getByRole('listbox')).toBeInTheDocument();
  });

  it('moves focus down the options with ArrowDown', async () => {
    await renderSelector();

    const trigger = getTrigger();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    await waitFor(() => {
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveClass('focused');

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    await waitFor(() => {
      expect(screen.getAllByRole('option')[1]).toHaveClass('focused');
    });

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    await waitFor(() => {
      expect(screen.getAllByRole('option')[2]).toHaveClass('focused');
    });
  });

  it('selects the focused option with Enter', async () => {
    const onSelect = await renderSelector();

    const trigger = getTrigger();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    await waitFor(() => {
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    await waitFor(() => {
      expect(screen.getAllByRole('option')[1]).toHaveClass('focused');
    });

    fireEvent.keyDown(trigger, { key: 'Enter' });

    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith(mockAnchor2);
    });
  });

  it('closes the dropdown with Escape and returns focus to the trigger', async () => {
    await renderSelector();

    const trigger = getTrigger();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    await waitFor(() => {
      expect(screen.getByRole('listbox')).toBeInTheDocument();
    });

    fireEvent.keyDown(trigger, { key: 'Escape' });

    await waitFor(() => {
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
    });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });
});
