import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeToggle } from '../ThemeToggle';
import html from '../../../index.html?raw';

const root = document.documentElement;
const toggle = () => fireEvent.click(screen.getByRole('button'));

function systemTheme(dark: boolean) {
  const media = { matches: dark, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal('matchMedia', vi.fn(() => media));
  return media;
}

describe('ThemeToggle', () => {
  beforeEach(() => {
    localStorage.removeItem('theme');
    systemTheme(false);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem('theme');
    root.removeAttribute('data-theme');
  });

  it('should persist the theme preference to localStorage across mounts', () => {
    const view = render(<ThemeToggle />);
    toggle();
    expect(localStorage.getItem('theme')).toBe('dark');
    view.unmount();
    root.removeAttribute('data-theme');
    render(<ThemeToggle />);
    expect(root).toHaveAttribute('data-theme', 'dark');
  });

  it('should respect prefers-color-scheme on first load', () => {
    systemTheme(true);
    render(<ThemeToggle />);
    expect(window.matchMedia).toHaveBeenCalledWith('(prefers-color-scheme: dark)');
    expect(root).toHaveAttribute('data-theme', 'dark');
    expect(localStorage.getItem('theme')).toBeNull();
  });

  it('should apply a saved theme to the document on mount before using OS preference', () => {
    systemTheme(true);
    localStorage.setItem('theme', 'light');
    render(<ThemeToggle />);
    expect(root).toHaveAttribute('data-theme', 'light');
  });

  it('should toggle between light and dark', () => {
    render(<ThemeToggle />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark mode' }));
    expect(root).toHaveAttribute('data-theme', 'dark');
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light mode' }));
    expect(root).toHaveAttribute('data-theme', 'light');
    expect(localStorage.getItem('theme')).toBe('light');
  });

  it('applies the theme before React mounts to prevent a flash of unstyled content', () => {
    const page = new DOMParser().parseFromString(html, 'text/html');
    const script = Array.from(page.head.querySelectorAll('script:not([src])'))
      .find((element) => element.textContent?.includes('data-theme'));
    expect(script).toBeDefined();
    expect(script?.getAttribute('type')).not.toBe('module');
    localStorage.setItem('theme', 'dark');
    // Exercise the actual synchronous head script against a detached document.
    const applyTheme = new Function('document', 'window', 'localStorage', script!.textContent!);
    applyTheme(page, window, localStorage);
    expect(page.documentElement.getAttribute('data-theme')).toBe('dark');
    localStorage.removeItem('theme');
    applyTheme(page, window, localStorage);
    expect(page.documentElement.getAttribute('data-theme')).toBe('light');
  });

  it('should not crash when localStorage throws on read or write', () => {
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => {
      throw new DOMException('Storage blocked', 'SecurityError');
    });
    render(<ThemeToggle />);
    expect(root).toHaveAttribute('data-theme', 'light');
    toggle();
    expect(root).toHaveAttribute('data-theme', 'dark');
  });

  it('follows live OS changes until a manual choice and removes the listener', () => {
    const media = systemTheme(false);
    const view = render(<ThemeToggle />);
    const change = media.addEventListener.mock.calls[0][1];
    act(() => change({ matches: true }));
    expect(root).toHaveAttribute('data-theme', 'dark');
    toggle();
    act(() => change({ matches: true }));
    expect(root).toHaveAttribute('data-theme', 'light');
    view.unmount();
    expect(media.removeEventListener).toHaveBeenCalledWith('change', change);
  });
});
