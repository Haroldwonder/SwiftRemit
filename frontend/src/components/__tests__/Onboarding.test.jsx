import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import Onboarding from '../Onboarding';

describe('Onboarding', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('displays the onboarding modal when visible', () => {
    render(<Onboarding isVisible onClose={vi.fn()} />);

    expect(screen.getByText('Welcome to SwiftRemit')).toBeInTheDocument();
    expect(screen.getByText('Step 1 of 5')).toBeInTheDocument();
  });

  it('does not display onboarding if already seen', () => {
    window.localStorage.setItem('swiftremit_onboarding_seen', 'true');
    const onClose = vi.fn();

    render(<Onboarding isVisible onClose={onClose} />);

    expect(screen.queryByText('Welcome to SwiftRemit')).not.toBeInTheDocument();
    expect(onClose).toHaveBeenCalled();
  });

  it('does not display onboarding when not visible', () => {
    render(<Onboarding isVisible={false} onClose={vi.fn()} />);

    expect(screen.queryByText('Welcome to SwiftRemit')).not.toBeInTheDocument();
  });

  it('advances through all steps with Next and finishes with Get Started', () => {
    const onClose = vi.fn();
    render(<Onboarding isVisible onClose={onClose} />);

    expect(screen.getByText('Welcome to SwiftRemit')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Connect Your Wallet')).toBeInTheDocument();
    expect(screen.getByText('Step 2 of 5')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Fund Your Wallet')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Send Your First Remittance')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Track Your Transfer')).toBeInTheDocument();
    expect(screen.getByText('Step 5 of 5')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Get Started' }));

    expect(onClose).toHaveBeenCalled();
    expect(window.localStorage.getItem('swiftremit_onboarding_seen')).toBe('true');
  });

  it('closes onboarding when Skip is clicked', () => {
    const onClose = vi.fn();
    render(<Onboarding isVisible onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));

    expect(onClose).toHaveBeenCalled();
    expect(window.localStorage.getItem('swiftremit_onboarding_seen')).toBe('true');
    expect(screen.queryByText('Welcome to SwiftRemit')).not.toBeInTheDocument();
  });
});
