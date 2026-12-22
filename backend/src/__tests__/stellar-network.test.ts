import { Networks } from '@stellar/stellar-sdk';
import {
  assertNetworkMatchesRpcEndpoint,
  getNetworkPassphrase,
  getSorobanRpcUrl,
  getStellarRuntimeConfig,
} from '../stellar-network';

describe('stellar-network', () => {
  describe('getNetworkPassphrase', () => {
    it('derives the testnet passphrase from STELLAR_NETWORK', () => {
      expect(getNetworkPassphrase({ STELLAR_NETWORK: 'testnet' })).toBe(
        Networks.TESTNET
      );
    });

    it('derives the public passphrase from STELLAR_NETWORK', () => {
      expect(getNetworkPassphrase({ STELLAR_NETWORK: 'mainnet' })).toBe(
        Networks.PUBLIC
      );
      expect(getNetworkPassphrase({ STELLAR_NETWORK: 'public' })).toBe(
        Networks.PUBLIC
      );
    });

    it('defaults to testnet when STELLAR_NETWORK is unset', () => {
      expect(getNetworkPassphrase({})).toBe(Networks.TESTNET);
    });

    it('prefers an explicit NETWORK_PASSPHRASE', () => {
      expect(
        getNetworkPassphrase({
          STELLAR_NETWORK: 'mainnet',
          NETWORK_PASSPHRASE: 'Custom Passphrase',
        })
      ).toBe('Custom Passphrase');
    });

    it('throws for an unsupported STELLAR_NETWORK', () => {
      expect(() => getNetworkPassphrase({ STELLAR_NETWORK: 'devnet' })).toThrow(
        /Unsupported STELLAR_NETWORK/
      );
    });
  });

  describe('getSorobanRpcUrl', () => {
    it('falls back to SOROBAN_RPC_URL when present', () => {
      expect(
        getSorobanRpcUrl({ SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org' })
      ).toBe('https://soroban-testnet.stellar.org');
    });

    it('falls back to HORIZON_URL then the default testnet endpoint', () => {
      expect(
        getSorobanRpcUrl({ HORIZON_URL: 'https://horizon-testnet.stellar.org' })
      ).toBe('https://horizon-testnet.stellar.org');
      expect(getSorobanRpcUrl({})).toBe('https://soroban-testnet.stellar.org');
    });
  });

  describe('assertNetworkMatchesRpcEndpoint', () => {
    it('rejects a public passphrase against a testnet endpoint', () => {
      expect(() =>
        assertNetworkMatchesRpcEndpoint(
          Networks.PUBLIC,
          'https://soroban-testnet.stellar.org'
        )
      ).toThrow(/does not match Soroban RPC endpoint/);
    });

    it('rejects a testnet passphrase against a public endpoint', () => {
      expect(() =>
        assertNetworkMatchesRpcEndpoint(
          Networks.TESTNET,
          'https://soroban-mainnet.stellar.org'
        )
      ).toThrow(/does not match Soroban RPC endpoint/);
    });

    it('accepts matching passphrase and endpoint', () => {
      expect(() =>
        assertNetworkMatchesRpcEndpoint(
          Networks.TESTNET,
          'https://soroban-testnet.stellar.org'
        )
      ).not.toThrow();
    });
  });

  describe('getStellarRuntimeConfig', () => {
    it('returns validated runtime config', () => {
      expect(
        getStellarRuntimeConfig({
          STELLAR_NETWORK: 'testnet',
          SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
        })
      ).toEqual({
        rpcUrl: 'https://soroban-testnet.stellar.org',
        networkPassphrase: Networks.TESTNET,
      });
    });

    it('throws when the passphrase does not match the endpoint', () => {
      expect(() =>
        getStellarRuntimeConfig({
          STELLAR_NETWORK: 'mainnet',
          SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
        })
      ).toThrow(/does not match Soroban RPC endpoint/);
    });
  });
});
