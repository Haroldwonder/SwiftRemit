/**
 * Governance proposal lifecycle tests (Issue #2013).
 *
 * Covers:
 *  - proposal initiation (including high-risk operations)
 *  - admin authentication requirements
 *  - rejection of invalid operation types
 *  - initiator derivation from the verified token
 *  - multi-admin voting, including self-confirm blocking
 */

import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../app';
import { agentStore } from '../routes/agents';
import { bearer, useTestJwtSecret } from './helpers/authTestUtils';

const ADMIN_KEY = 'test-admin-key';
const ADMIN_A = 'admin-a';
const ADMIN_B = 'admin-b';

describe('governance proposal lifecycle', () => {
  beforeEach(() => {
    useTestJwtSecret();
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    agentStore.clear();
  });

  it('allows an admin to initiate a high-risk governance proposal', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/api/agents/governance/proposals')
      .set('Authorization', bearer(ADMIN_A, { role: 'admin' }))
      .send({ operation_type: 'RemoveAdmin', target: ADMIN_B });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({
      operation_type: 'RemoveAdmin',
      status: 'pending',
    });
  });

  it('rejects proposals without admin authentication', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/api/agents/governance/proposals')
      .send({ operation_type: 'RemoveAdmin', target: ADMIN_B });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('rejects proposals with an invalid operation type', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/api/agents/governance/proposals')
      .set('Authorization', bearer(ADMIN_A, { role: 'admin' }))
      .send({ operation_type: 'NotARealOperation', target: ADMIN_B });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('derives the initiator from the verified token', async () => {
    const app = createApp();
    const res = await request(app)
      .post('/api/agents/governance/proposals')
      .set('Authorization', bearer(ADMIN_A, { role: 'admin' }))
      .send({ operation_type: 'UpdateFee', fee_bps: 250, initiator: 'spoofed-admin' });

    expect(res.status).toBe(201);
    expect(res.body.data.initiator).toBe(ADMIN_A);
  });

  it('allows a second admin to confirm a pending proposal', async () => {
    const app = createApp();
    const created = await request(app)
      .post('/api/agents/governance/proposals')
      .set('Authorization', bearer(ADMIN_A, { role: 'admin' }))
      .send({ operation_type: 'RemoveAdmin', target: ADMIN_B });

    const proposalId = created.body.data.id;

    const confirmed = await request(app)
      .post(`/api/agents/governance/proposals/${proposalId}/confirm`)
      .set('Authorization', bearer(ADMIN_B, { role: 'admin' }));

    expect(confirmed.status).toBe(200);
    expect(confirmed.body.data.status).toBe('confirmed');
  });

  it('blocks the initiating admin from voting on their own proposal', async () => {
    const app = createApp();
    const created = await request(app)
      .post('/api/agents/governance/proposals')
      .set('Authorization', bearer(ADMIN_A, { role: 'admin' }))
      .send({ operation_type: 'RemoveAdmin', target: ADMIN_B });

    const proposalId = created.body.data.id;

    const selfConfirm = await request(app)
      .post(`/api/agents/governance/proposals/${proposalId}/confirm`)
      .set('Authorization', bearer(ADMIN_A, { role: 'admin' }));

    expect(selfConfirm.status).toBe(403);
    expect(selfConfirm.body.success).toBe(false);
  });
});
