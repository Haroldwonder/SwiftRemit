import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ErrorBoundary from '../ErrorBoundary';

function Bomb({ shouldThrow }) {
  if (shouldThrow) {
    throw new Error('Test explosion');
  }
  return <div>All good</div>;
}

describe('ErrorBoundary', () => {
  let consoleErrorSpy;
  let consoleWarnSpy;
  let fetchMock;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('renders children when there is no error', () => {
    render(
      <ErrorBoundary>
        <Bomb shouldThrow={false} />
      </ErrorBoundary>
    );

    expect(screen.getByText('All good')).toBeInTheDocument();
  });

  it('catches errors and displays the fallback UI', () => {
    render(
      <ErrorBoundary>
        <Bomb shouldThrow />
      </ErrorBoundary>
    );

    expect(screen.getByText('Something Went Wrong')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /retry the failed operation/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reload the page/i })).toBeInTheDocument();
  });

  it('exposes an alert role and live region and displays the error ID', async () => {
    render(
      <ErrorBoundary>
        <Bomb shouldThrow />
      </ErrorBoundary>
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('aria-live', 'assertive');
    expect(alert).toHaveAttribute('aria-atomic', 'true');

    await waitFor(() => {
      expect(screen.getByText(/Error ID:/)).toBeInTheDocument();
    });
  });

  it('shows error details in development mode', async () => {
    vi.stubEnv('NODE_ENV', 'development');

    render(
      <ErrorBoundary>
        <Bomb shouldThrow />
      </ErrorBoundary>
    );

    expect(screen.getByText(/Error Details \(Dev Only\)/)).toBeInTheDocument();
    expect(screen.getByText(/Error: Test explosion/)).toBeInTheDocument();
  });

  it('hides error details in production mode', async () => {
    vi.stubEnv('NODE_ENV', 'production');

    render(
      <ErrorBoundary>
        <Bomb shouldThrow />
      </ErrorBoundary>
    );

    expect(screen.queryByText(/Error Details \(Dev Only\)/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Error: Test explosion/)).not.toBeInTheDocument();
  });

  it('retries and renders children again on retry button click', async () => {
    const { rerender } = render(
      <ErrorBoundary>
        <Bomb shouldThrow />
      </ErrorBoundary>
    );

    expect(screen.getByText('Something Went Wrong')).toBeInTheDocument();

    rerender(
      <ErrorBoundary>
        <Bomb shouldThrow={false} />
      </ErrorBoundary>
    );

    fireEvent.click(screen.getByRole('button', { name: /retry the failed operation/i }));

    await waitFor(() => {
      expect(screen.getByText('All good')).toBeInTheDocument();
    });
  });

  it('reports the error to the backend when caught', async () => {
    render(
      <ErrorBoundary>
        <Bomb shouldThrow />
      </ErrorBoundary>
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/errors/report',
        expect.objectContaining({ method: 'POST' })
      );
    });

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.message).toContain('Test explosion');
    expect(body.id).toBeTruthy();
  });

  it('reloads the page on reload button click', () => {
    const reloadMock = vi.fn();
    const originalLocation = window.location;
    delete window.location;
    window.location = { ...originalLocation, reload: reloadMock };

    render(
      <ErrorBoundary>
        <Bomb shouldThrow />
      </ErrorBoundary>
    );

    fireEvent.click(screen.getByRole('button', { name: /reload the page/i }));

    expect(reloadMock).toHaveBeenCalledTimes(1);

    window.location = originalLocation;
  });
});
