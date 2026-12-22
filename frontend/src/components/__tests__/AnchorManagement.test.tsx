import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import AnchorManagement from '../AnchorManagement';

const API_URL = 'http://localhost:3000';

const jsonResponse = (body: unknown, ok = true) =>
  Promise.resolve({
    ok,
    status: ok ? 200 : 500,
    json: () => Promise.resolve(body),
  } as Response);

const fillForm = (overrides: Record<string, string> = {}) => {
  const values: Record<string, string> = {
    'anchor-name': 'Test Anchor',
    'anchor-domain': 'test-anchor.com',
    'anchor-deposit_fee_percent': '1.5',
    'anchor-withdrawal_fee_percent': '2',
    'anchor-min_amount': '10',
    'anchor-max_amount': '10000',
    'anchor-currencies': 'USDC, NGN',
    ...overrides,
  };
  Object.entries(values).forEach(([id, value]) => {
    fireEvent.change(document.getElementById(id) as HTMLInputElement, {
      target: { value },
    });
  });
};

describe('AnchorManagement', () => {
  beforeEach(() => {
    global.fetch = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST' || init?.method === 'PUT') {
        return jsonResponse({ id: 'anchor-1' });
      }
      return jsonResponse([]);
    }) as unknown as typeof fetch;
  });

  it('rejects max_amount of 0 with an error and does not submit', async () => {
    render(<AnchorManagement />);
    await waitFor(() => expect(screen.getByText('No anchors configured.')).toBeInTheDocument());

    fillForm({ 'anchor-max_amount': '0' });
    fireEvent.click(screen.getByRole('button', { name: 'Add Anchor' }));

    const error = await screen.findByText('Maximum amount must be greater than 0.');
    expect(error).toBeInTheDocument();
    expect(document.getElementById('anchor-max_amount')).toHaveAttribute('aria-invalid', 'true');

    const postCalls = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === 'POST'
    );
    expect(postCalls).toHaveLength(0);
  });

  it('submits parsed numbers when the form is valid', async () => {
    render(<AnchorManagement />);
    await waitFor(() => expect(screen.getByText('No anchors configured.')).toBeInTheDocument());

    fillForm();
    fireEvent.click(screen.getByRole('button', { name: 'Add Anchor' }));

    await waitFor(() => {
      const postCall = (global.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === 'POST'
      );
      expect(postCall).toBeDefined();
      const [url, init] = postCall as [string, RequestInit];
      expect(url).toBe(`${API_URL}/api/anchors`);
      const payload = JSON.parse(init.body as string);
      expect(payload.fees).toEqual({
        deposit_fee_percent: 1.5,
        withdrawal_fee_percent: 2,
      });
      expect(payload.limits).toEqual({ min_amount: 10, max_amount: 10000 });
      expect(typeof payload.fees.deposit_fee_percent).toBe('number');
      expect(typeof payload.limits.max_amount).toBe('number');
    });
  });
});
