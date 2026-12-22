/**
 * SR-047 negative auth cases.
 *
 * Six ways an attacker presents a token that must never be accepted, plus the
 * issuer-claim check that stops cross-service replay. Every case is asserted
 * through the real middleware (`verifyAccessToken` / `requireAuth`) and the
 * real token store — no test-only bypass.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../app';
import {
  JWT_ALGORITHM,
  JWT_AUDIENCE,
  JWT_ISSUER,
  verifyAccessToken,
} from '../middleware/auth';
import {
  issueRefreshToken,
  rotateRefreshToken,
  getRefreshRecord,
  resetTokenStore,
} from '../services/tokenStore';
import {
  TEST_JWT_SECRET,
  makeAccessToken,
  makeAlgNoneToken,
  useTestJwtSecret,
} from './helpers/authTestUtils';

const PASSWORD = 'correct-horse-battery-staple';

function makeApp() {
  useTestJwtSecret();
  process.env.STUB_PASSWORD = PASSWORD;
  return createApp();
}

function refreshCookie(res: request.Response): string {
  const cookies = (res.headers['set-cookie'] as unknown as string[]) ?? [];
  const cookie = cookies.find((c) => c.startsWith('swiftremit_refresh'));
  if (!cookie) throw new Error('no refresh cookie on response');
  return cookie;
}

beforeEach(() => {
  resetTokenStore();
  useTestJwtSecret();
  process.env.STUB_PASSWORD = PASSWORD;
  process.env.NODE_ENV = 'test';
  delete process.env.ADMIN_USER_IDS;
  delete process.env.AGENT_USER_IDS;
});

describe('SR-047 negative auth cases', () => {
  it('rejects an expired token', async () => {
    const token = makeAccessToken('alice', { expiresInSeconds: -60 });

    const result = verifyAccessToken(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.code).toBe('TOKEN_EXPIRED');
    }

    const res = await request(makeApp())
      .get('/api/remittances')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('rejects a token signed with the wrong secret', async () => {
    const token = makeAccessToken('alice', { secret: 'not-the-real-signing-secret' });

    const result = verifyAccessToken(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.code).toBe('INVALID_TOKEN');
    }

    const res = await request(makeApp())
      .get('/api/remittances')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  it('rejects an unsigned alg:none token', async () => {
    const token = makeAlgNoneToken('alice', 'admin');

    const result = verifyAccessToken(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.code).toBe('INVALID_TOKEN');
    }

    const res = await request(makeApp())
      .get('/api/remittances')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  it('rejects a token with a missing Authorization header', async () => {
    const res = await request(makeApp()).get('/api/remittances');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects a garbage token', async () => {
    const res = await request(makeApp())
      .get('/api/remittances')
      .set('Authorization', 'Bearer not.a.jwt');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  it('rejects a token whose jti has been revoked (post-logout use)', async () => {
    const app = makeApp();
    const login = await request(app)
      .post('/api/auth/login')
      .send({ userId: 'alice', password: PASSWORD });
    const accessToken = login.body.data.access_token as string;

    const logout = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${accessToken}`)
      .set('Cookie', refreshCookie(login))
      .send({});
    expect(logout.status).toBe(200);

    const res = await request(app)
      .get('/api/remittances')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_REVOKED');
  });

  it('rejects a replayed refresh token and revokes the whole family', async () => {
    const app = makeApp();
    const login = await request(app)
      .post('/api/auth/login')
      .send({ userId: 'alice', password: PASSWORD });
    const cookie = refreshCookie(login);

    // First redemption succeeds and rotates the token.
    const first = await request(app).post('/api/auth/refresh').set('Cookie', cookie).send({});
    expect(first.status).toBe(200);

    // Replaying the spent token is treated as a leak.
    const replay = await request(app).post('/api/auth/refresh').set('Cookie', cookie).send({});
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('REFRESH_TOKEN_REUSED');

    // The replacement token issued by the first rotation is dead too: the
    // entire family was revoked, not just the replayed token.
    const rotated = refreshCookie(first);
    const afterRevoke = await request(app)
      .post('/api/auth/refresh')
      .set('Cookie', rotated)
      .send({});
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.body.error.code).toBe('INVALID_REFRESH_TOKEN');
  });

  it('revokes the family at the store level on refresh-token reuse', () => {
    const { token, familyId } = issueRefreshToken('alice', 'user');
    const rotated = rotateRefreshToken(token);
    expect(rotated.ok).toBe(true);

    const replay = rotateRefreshToken(token);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.reason).toBe('reused');

    // Every token in the family is now unusable.
    const next = rotateRefreshToken(rotated.nextToken as string);
    expect(next.ok).toBe(false);
    if (!next.ok) expect(next.reason).toBe('family_revoked');

    expect(getRefreshRecord(token)?.familyId).toBe(familyId);
  });
});

describe('SR-047 issuer claim validation', () => {
  it('rejects a token minted for a different issuer', async () => {
    const token = makeAccessToken('alice', { issuer: 'some-other-service' });

    const result = verifyAccessToken(token);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(401);
      expect(result.code).toBe('INVALID_TOKEN');
    }

    const res = await request(makeApp())
      .get('/api/remittances')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  it('rejects a token minted for a different audience', async () => {
    const token = makeAccessToken('alice', { audience: 'some-other-client' });

    const result = verifyAccessToken(token);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_TOKEN');
  });

  it('rejects a token with no issuer claim at all', async () => {
    const token = jwt.sign({ role: 'user' }, TEST_JWT_SECRET, {
      algorithm: JWT_ALGORITHM,
      subject: 'alice',
      audience: JWT_AUDIENCE,
      expiresIn: 900,
      jwtid: 'no-issuer-jti',
    });

    const result = verifyAccessToken(token);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_TOKEN');
  });

  it('accepts a token carrying the expected issuer and audience', () => {
    const token = makeAccessToken('alice', { issuer: JWT_ISSUER, audience: JWT_AUDIENCE });

    const result = verifyAccessToken(token);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.auth.userId).toBe('alice');
      expect(result.auth.role).toBe('user');
    }
  });
});
