import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import * as freighter from '@stellar/freighter-api';
import WalletConnect from '../WalletConnect';

vi.mock('@stellar/freighter-api', () => ({
  isConnected: vi.fn(),
  requestAccess: vi.fn(),
  getAddress: vi.fn(),
}));

const setWalletAddress = vi.fn();

async function connect() {
  render(<WalletConnect walletAddress={null} setWalletAddress={setWalletAddress} />);
  fireEvent.click(screen.getByRole('button', { name: 'Connect Freighter Wallet' }));
  const alert = await screen.findByRole('alert');
  expect(setWalletAddress).not.toHaveBeenCalled();
  return alert;
}

describe('WalletConnect Error Handling', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    freighter.isConnected.mockResolvedValue({ isConnected: true });
    freighter.requestAccess.mockResolvedValue({});
    freighter.getAddress.mockResolvedValue({ address: 'GACCOUNT' });
  });

  afterEach(cleanup);

  describe('Freighter not installed', () => {
    it('should show the install prompt when Freighter is not installed', async () => {
      freighter.isConnected.mockResolvedValueOnce({ isConnected: false });
      const alert = await connect();
      expect(alert).toHaveTextContent('Freighter wallet not found');
      expect(within(alert).getByRole('link', { name: 'Install Freighter Wallet' }))
        .toHaveAttribute('href', 'https://www.freighter.app/');
      expect(freighter.requestAccess).not.toHaveBeenCalled();
    });

    it('offers installation if the extension check throws', async () => {
      freighter.isConnected.mockRejectedValueOnce(new Error('Freighter not installed'));
      const alert = await connect();
      expect(within(alert).getByRole('link', { name: 'Install Freighter Wallet' })).toBeVisible();
    });
  });

  describe('Network mismatch', () => {
    it('should show the network mismatch error with guidance', async () => {
      freighter.getAddress.mockResolvedValueOnce({ error: { message: 'Network mismatch' } });
      const alert = await connect();
      expect(alert).toHaveTextContent('Network mismatch');
      expect(alert).toHaveTextContent('Please switch your Freighter wallet to Testnet or Mainnet.');
      expect(within(alert).queryByRole('button')).not.toBeInTheDocument();
    });
  });

  describe('User rejection', () => {
    it('should offer retry when the user rejects access and recover on success', async () => {
      freighter.requestAccess.mockRejectedValueOnce(new Error('User rejected access'));
      const alert = await connect();
      expect(alert).toHaveTextContent('Connection rejected. Please try again.');
      expect(freighter.getAddress).not.toHaveBeenCalled();
      fireEvent.click(within(alert).getByRole('button', { name: 'Retry Connection' }));
      await waitFor(() => expect(setWalletAddress).toHaveBeenCalledWith('GACCOUNT'));
      expect(freighter.requestAccess).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  describe('Generic error', () => {
    it('should show a retry button for generic errors', async () => {
      freighter.getAddress.mockRejectedValueOnce(new Error('Address unavailable'));
      const alert = await connect();
      expect(alert).toHaveTextContent('Address unavailable');
      fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(setWalletAddress).toHaveBeenCalledWith('GACCOUNT'));
      expect(freighter.getAddress).toHaveBeenCalledTimes(2);
    });

    it('uses a fallback message for non-Error rejections', async () => {
      freighter.requestAccess.mockRejectedValueOnce(null);
      expect(await connect()).toHaveTextContent('Failed to connect wallet');
    });
  });
});
