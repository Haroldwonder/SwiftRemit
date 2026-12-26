/**
 * Zod validation tests (#874)
 *
 * Covers the validateRequest middleware and the zod schemas in
 * backend/src/schemas/zod.ts, with a focus on RemittanceCreateSchema:
 *   - accepts a valid remittance (positive integer amount, real Stellar keys,
 *     optional fee and memo)
 *   - rejects with 400: float amount, scientific-notation amount, zero amount,
 *     bad Stellar sender address, and missing required fields
 */

import { describe, it, expect, vi } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import type { Request, Response, NextFunction } from 'express';
import { validateRequest, validateQuery, validateParams } from '../middleware/validate';
import {
  RemittanceCreateSchema,
  RemittanceIdParamSchema,
  RemittanceGetQuerySchema,
  VerificationRequestSchema,
  ReportAssetSchema,
  BatchVerificationSchema,
  SettlementSimulationSchema,
  SimulateSettlementBodySchema,
  FxRateStoreSchema,
  FxRateTransactionParamSchema,
  FxRateCurrentQuerySchema,
  ProofOfPayoutValidationSchema,
  KycConfigSchema,
  KycStatusParamSchema,
  KycUserParamSchema,
  KycRegisterSchema,
  Sep24InitiateSchema,
  Sep24TransactionParamSchema,
  WebhookSubscriberParamSchema,
  AuditLogFilterSchema,
  AuditLogExportQuerySchema,
  AuditLogListQuerySchema,
  ContractEventsQuerySchema,
} from '../schemas/zod';

// Real Stellar ed25519 public keys (checksum-valid) generated per run.
const SENDER = Keypair.random().publicKey();
const AGENT = Keypair.random().publicKey();
const ISSUER = Keypair.random().publicKey();
const BAD_ADDRESS = 'G' + 'A'.repeat(55);

// ── Middleware harness ────────────────────────────────────────────────────────

function runMiddleware(
  middleware: (req: Request, res: Response, next: NextFunction) => unknown,
  req: Partial<Request>,
) {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  const next = vi.fn();
  middleware(req as Request, res as unknown as Response, next as NextFunction);
  return { res, next };
}

function validRemittance(overrides: Record<string, unknown> = {}) {
  return {
    sender: SENDER,
    agent: AGENT,
    amount: '1000',
    ...overrides,
  };
}

// ── validateRequest middleware ────────────────────────────────────────────────

describe('validateRequest middleware', () => {
  it('accepts a valid remittance with positive integer amount and real Stellar keys', () => {
    const req = { body: validRemittance() };
    const { res, next } = runMiddleware(validateRequest(RemittanceCreateSchema), req);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
    expect(req.body).toMatchObject({ sender: SENDER, agent: AGENT, amount: '1000' });
  });

  it('accepts optional fee and memo fields', () => {
    const req = { body: validRemittance({ fee: '25', memo: 'invoice-42' }) };
    const { res, next } = runMiddleware(validateRequest(RemittanceCreateSchema), req);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
    expect(req.body.fee).toBe('25');
    expect(req.body.memo).toBe('invoice-42');
  });

  it('rejects a float amount with 400', () => {
    const req = { body: validRemittance({ amount: '10.5' }) };
    const { res, next } = runMiddleware(validateRequest(RemittanceCreateSchema), req);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'Validation failed',
        details: expect.arrayContaining([expect.objectContaining({ field: 'amount' })]),
      }),
    );
  });

  it('rejects a scientific-notation amount with 400', () => {
    const req = { body: validRemittance({ amount: '1e5' }) };
    const { res, next } = runMiddleware(validateRequest(RemittanceCreateSchema), req);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'Validation failed',
        details: expect.arrayContaining([expect.objectContaining({ field: 'amount' })]),
      }),
    );
  });

  it('rejects a zero amount with 400', () => {
    const req = { body: validRemittance({ amount: '0' }) };
    const { res, next } = runMiddleware(validateRequest(RemittanceCreateSchema), req);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'Validation failed',
        details: expect.arrayContaining([expect.objectContaining({ field: 'amount' })]),
      }),
    );
  });

  it('rejects a bad Stellar sender address with 400', () => {
    const req = { body: validRemittance({ sender: BAD_ADDRESS }) };
    const { res, next } = runMiddleware(validateRequest(RemittanceCreateSchema), req);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'Validation failed',
        details: expect.arrayContaining([expect.objectContaining({ field: 'sender' })]),
      }),
    );
  });

  it('rejects missing required fields with 400', () => {
    const req = { body: {} };
    const { res, next } = runMiddleware(validateRequest(RemittanceCreateSchema), req);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    const payload = res.json.mock.calls[0][0];
    expect(payload.error).toBe('Validation failed');
    const fields = payload.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['sender', 'agent', 'amount']));
  });

  it('returns 500 for non-Zod errors', () => {
    const explodingSchema = {
      parse: () => {
        throw new Error('boom');
      },
    };
    const req = { body: {} };
    const { res, next } = runMiddleware(validateRequest(explodingSchema as never), req);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: 'Internal server error' });
  });
});

// ── validateQuery / validateParams middleware ─────────────────────────────────

describe('validateQuery middleware', () => {
  it('coerces numeric query strings and passes valid query', () => {
    const req = { query: { limit: '10', offset: '0' } } as unknown as Partial<Request>;
    const { res, next } = runMiddleware(validateQuery(RemittanceGetQuerySchema), req);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
    expect(req.query).toMatchObject({ limit: 10, offset: 0 });
  });

  it('rejects invalid query with 400', () => {
    const req = { query: { limit: '9999' } } as unknown as Partial<Request>;
    const { res, next } = runMiddleware(validateQuery(RemittanceGetQuerySchema), req);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Invalid query parameters' }),
    );
  });
});

describe('validateParams middleware', () => {
  it('passes valid route params', () => {
    const req = { params: { remittanceId: 'abc-123' } } as unknown as Partial<Request>;
    const { res, next } = runMiddleware(validateParams(RemittanceIdParamSchema), req);

    expect(next).toHaveBeenCalledOnce();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('rejects invalid route params with 400', () => {
    const req = { params: { remittanceId: '' } } as unknown as Partial<Request>;
    const { res, next } = runMiddleware(validateParams(RemittanceIdParamSchema), req);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: 'Invalid route parameters' }),
    );
  });
});
