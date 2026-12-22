import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express, { Application } from 'express';
import { v4 as uuidv4 } from 'uuid';
import {
  idempotencyMiddleware,
  clearIdempotencyCache,
  hashRequestBody,
} from '../middleware/idempotency';

/**
 * SR-049 concurrency and body-binding behaviour of the idempotency middleware.
 *
 * The middleware claims the key with an in-flight record before the handler
 * runs, so concurrent duplicates wait on the original instead of executing a
 * second time, and the body hash is canonicalised so key order is irrelevant.
 */
describe('Idempotency concurrency and body binding (SR-049)', () => {
  let app: Application;
  let callCount: number;
  let handlerDelayMs: number;

  beforeEach(() => {
    callCount = 0;
    handlerDelayMs = 0;
    clearIdempotencyCache();

    app = express();
    app.use(express.json());
    app.use(idempotencyMiddleware);

    app.post('/api/remittances', (_req, res) => {
      callCount++;
      const respond = () =>
        res.json({
          success: true,
          data: { id: `remittance-${callCount}`, status: 'Pending' },
        });
      if (handlerDelayMs > 0) {
        setTimeout(respond, handlerDelayMs);
      } else {
        respond();
      }
    });
  });

  afterEach(() => {
    clearIdempotencyCache();
  });

  it('executes the operation exactly once for concurrent identical requests', async () => {
    const key = uuidv4();
    handlerDelayMs = 50;

    const [first, second] = await Promise.all([
      request(app).post('/api/remittances').set('Idempotency-Key', key).send({ amount: 100 }),
      request(app).post('/api/remittances').set('Idempotency-Key', key).send({ amount: 100 }),
    ]);

    expect(callCount).toBe(1);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replay']).toBe('true');
  });

  it('serialises three concurrent duplicates onto one execution', async () => {
    const key = uuidv4();
    handlerDelayMs = 50;

    const responses = await Promise.all([
      request(app).post('/api/remittances').set('Idempotency-Key', key).send({ amount: 100 }),
      request(app).post('/api/remittances').set('Idempotency-Key', key).send({ amount: 100 }),
      request(app).post('/api/remittances').set('Idempotency-Key', key).send({ amount: 100 }),
    ]);

    expect(callCount).toBe(1);
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(response.body).toEqual(responses[0].body);
    }
  });

  it('does not serialise requests using different keys', async () => {
    handlerDelayMs = 50;

    const [first, second] = await Promise.all([
      request(app).post('/api/remittances').set('Idempotency-Key', uuidv4()).send({ amount: 100 }),
      request(app).post('/api/remittances').set('Idempotency-Key', uuidv4()).send({ amount: 100 }),
    ]);

    expect(callCount).toBe(2);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.data.id).not.toBe(second.body.data.id);
  });

  it('returns 409 IdempotencyConflict for the same key with a different body', async () => {
    const key = uuidv4();

    const first = await request(app)
      .post('/api/remittances')
      .set('Idempotency-Key', key)
      .send({ amount: 100 });

    const second = await request(app)
      .post('/api/remittances')
      .set('Idempotency-Key', key)
      .send({ amount: 200 });

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('IdempotencyConflict');
    expect(callCount).toBe(1);
  });

  it('returns 409 IdempotencyConflict when only a nested value differs', async () => {
    const key = uuidv4();

    const first = await request(app)
      .post('/api/remittances')
      .set('Idempotency-Key', key)
      .send({ amount: 100, recipient: { bank: 'GTB', account: '0123456789' } });

    const second = await request(app)
      .post('/api/remittances')
      .set('Idempotency-Key', key)
      .send({ amount: 100, recipient: { bank: 'GTB', account: '9876543210' } });

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('IdempotencyConflict');
    expect(callCount).toBe(1);
  });

  it('hashes the body independently of key order', () => {
    const a = hashRequestBody({ amount: 100, recipient: { bank: 'GTB', account: '0123456789' } });
    const b = hashRequestBody({ recipient: { account: '0123456789', bank: 'GTB' }, amount: 100 });

    expect(a).toBe(b);
  });

  it('replays the same body sent with keys in a different order', async () => {
    const key = uuidv4();

    const first = await request(app)
      .post('/api/remittances')
      .set('Idempotency-Key', key)
      .send({ amount: 100, recipient: { bank: 'GTB', account: '0123456789' } });

    const second = await request(app)
      .post('/api/remittances')
      .set('Idempotency-Key', key)
      .send({ recipient: { account: '0123456789', bank: 'GTB' }, amount: 100 });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replay']).toBe('true');
    expect(callCount).toBe(1);
  });
});
