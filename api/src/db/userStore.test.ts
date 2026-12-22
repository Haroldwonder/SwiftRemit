/**
 * Tests for the in-memory fallback of `db/userStore` (no DATABASE_URL / pool).
 *
 * Covers the behavioural guarantees that replaced the old shared
 * `STUB_PASSWORD` check: unknown identities are rejected, a valid password for
 * one identity never authenticates another, wrong passwords are rejected,
 * roles resolve from the store with a `'user'` default, and the
 * ADMIN_USER_IDS / AGENT_USER_IDS bootstrap accounts are seeded exactly once.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  getUserRole,
  resetUserStoreForTests,
  upsertUser,
  verifyUserCredentials,
} from './userStore';

const PASSWORD = 'correct-horse-battery-staple';

beforeEach(() => {
  resetUserStoreForTests();
  delete process.env.ADMIN_USER_IDS;
  delete process.env.AGENT_USER_IDS;
  delete process.env.ADMIN_BOOTSTRAP_PASSWORD;
  delete process.env.AGENT_BOOTSTRAP_PASSWORD;
  delete process.env.STUB_PASSWORD;
});

afterEach(() => {
  resetUserStoreForTests();
  delete process.env.ADMIN_USER_IDS;
  delete process.env.AGENT_USER_IDS;
  delete process.env.ADMIN_BOOTSTRAP_PASSWORD;
  delete process.env.AGENT_BOOTSTRAP_PASSWORD;
  delete process.env.STUB_PASSWORD;
});

describe('userStore (in-memory fallback)', () => {
  it('rejects an unknown userId regardless of password', async () => {
    await expect(verifyUserCredentials('ghost', PASSWORD)).resolves.toBe(false);
    await expect(verifyUserCredentials('ghost', '')).resolves.toBe(false);
  });

  it('does not authenticate a different identity with another user\'s valid password', async () => {
    await upsertUser('alice', PASSWORD, 'user');
    await upsertUser('bob', 'bob-password', 'user');

    await expect(verifyUserCredentials('alice', PASSWORD)).resolves.toBe(true);
    await expect(verifyUserCredentials('bob', PASSWORD)).resolves.toBe(false);
  });

  it('rejects an incorrect password for a known user', async () => {
    await upsertUser('alice', PASSWORD, 'user');

    await expect(verifyUserCredentials('alice', 'wrong-password')).resolves.toBe(false);
  });

  it('resolves the role from the store and defaults new users to "user"', async () => {
    await upsertUser('alice', PASSWORD, 'admin');
    await upsertUser('bob', PASSWORD, 'agent');

    await expect(getUserRole('alice')).resolves.toBe('admin');
    await expect(getUserRole('bob')).resolves.toBe('agent');
    await expect(getUserRole('never-seen')).resolves.toBe('user');
  });

  it('seeds ADMIN_USER_IDS / AGENT_USER_IDS bootstrap accounts on first use only', async () => {
    process.env.ADMIN_USER_IDS = 'admin-1, admin-2';
    process.env.AGENT_USER_IDS = 'agent-1';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'admin-bootstrap';
    process.env.AGENT_BOOTSTRAP_PASSWORD = 'agent-bootstrap';

    await expect(getUserRole('admin-1')).resolves.toBe('admin');
    await expect(getUserRole('admin-2')).resolves.toBe('admin');
    await expect(getUserRole('agent-1')).resolves.toBe('agent');
    await expect(verifyUserCredentials('admin-1', 'admin-bootstrap')).resolves.toBe(true);
    await expect(verifyUserCredentials('agent-1', 'agent-bootstrap')).resolves.toBe(true);

    // Seeding is one-time: a later env change must not overwrite the store.
    process.env.ADMIN_USER_IDS = 'admin-3';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'rotated-bootstrap';

    await expect(getUserRole('admin-3')).resolves.toBe('user');
    await expect(verifyUserCredentials('admin-1', 'admin-bootstrap')).resolves.toBe(true);
    await expect(verifyUserCredentials('admin-1', 'rotated-bootstrap')).resolves.toBe(false);
  });

  it('does not overwrite an existing account when seeding bootstrap operators', async () => {
    await upsertUser('admin-1', 'existing-password', 'user');

    process.env.ADMIN_USER_IDS = 'admin-1';
    process.env.ADMIN_BOOTSTRAP_PASSWORD = 'admin-bootstrap';

    await expect(getUserRole('admin-1')).resolves.toBe('user');
    await expect(verifyUserCredentials('admin-1', 'existing-password')).resolves.toBe(true);
    await expect(verifyUserCredentials('admin-1', 'admin-bootstrap')).resolves.toBe(false);
  });
});
