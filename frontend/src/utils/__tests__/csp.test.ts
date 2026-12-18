import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import vercel from '../../../vercel.json';
// @ts-expect-error The frontend's JavaScript Vite config has no declaration file.
import makeConfig from '../../../vite.config.js';

// Exercise the real HTML transform without starting a Vite server in jsdom.
vi.mock('vite', () => ({ defineConfig: (config: unknown) => config }));
vi.mock('@vitejs/plugin-react', () => ({ default: () => [] }));

function directives(policy: string) {
  const result = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) result.set(name, sources);
  }
  return result;
}

function productionMeta() {
  const config = makeConfig({ command: 'build', mode: 'production' });
  const plugin = config.plugins.find((item: { name?: string }) => item.name === 'csp-html-meta');
  const html = plugin.transformIndexHtml('<html><head></head><body></body></html>');
  const page = new DOMParser().parseFromString(html, 'text/html');
  return page.querySelector<HTMLMetaElement>('meta[http-equiv="Content-Security-Policy"]')?.content;
}

function productionHeader() {
  return vercel.headers.find(({ source }) => source === '/(.*)')?.headers
    .find(({ key }) => key.toLowerCase() === 'content-security-policy')?.value;
}

describe('CSP configuration', () => {
  beforeAll(() => {
    vi.stubEnv('DEPLOY_ENV', 'production');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  for (const [name, read] of [['Vite build', productionMeta], ['Vercel header', productionHeader]] as const) {
    describe(name, () => {
      let policy: Map<string, string[]>;

      beforeAll(() => {
        const raw = read();
        if (!raw) throw new Error(`Missing Content-Security-Policy in ${name}`);
        policy = directives(raw);
      });

      it('includes all required directives', () => {
        const required = [
          'default-src', 'script-src', 'style-src', 'img-src', 'connect-src',
          'object-src', 'base-uri', 'frame-ancestors',
        ];
        if (name === 'Vite build') required.push('font-src', 'form-action');
        for (const key of required) expect(policy.get(key)?.length).toBeGreaterThan(0);
        expect(policy.get('default-src')).toEqual(["'self'"]);
        expect(policy.get('object-src')).toEqual(["'none'"]);
      });

      it('allows Stellar network origins in connect-src', () => {
        expect(policy.get('connect-src')).toEqual(expect.arrayContaining([
          'https://horizon.stellar.org',
          'https://horizon-testnet.stellar.org',
          'https://soroban.stellar.org',
          'https://soroban-testnet.stellar.org',
        ]));
      });

      it('restricts script sources to self only, without unsafe-inline', () => {
        expect(policy.get('script-src')).toEqual(["'self'"]);
      });
    });
  }

  // Browsers enforce frame-ancestors only from an HTTP response header.
  it('blocks framing with frame-ancestors none', () => {
    expect(directives(productionHeader() ?? '').get('frame-ancestors')).toEqual(["'none'"]);
  });
});
