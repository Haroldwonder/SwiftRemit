import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ApiError,
  CONTRACT_ERROR_MAP,
  mapContractError,
  generateCorrelationId,
  getCorrelationId,
  sendInternalError,
  errorHandler,
  correlationMiddleware,
} from './errorHandler';

function mockRes() {
  const captured: { status?: number; body?: any } = {};
  const res: any = {
    status(code: number) {
      captured.status = code;
      return res;
    },
    json(body: any) {
      captured.body = body;
      return res;
    },
  };
  return { res, captured };
}

const mockReq = (overrides: Record<string, any> = {}) => ({ headers: {}, ...overrides } as any);
const next = vi.fn();

describe('errorHandler', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('returns the standard envelope for ApiError', () => {
    const { res, captured } = mockRes();
    const req = mockReq({ correlationId: 'corr-1' });
    errorHandler(new ApiError(404, 'ESCROW_NOT_FOUND', 'Escrow not found'), req, res, next);

    expect(captured.status).toBe(404);
    expect(captured.body).toEqual({
      error: {
        code: 'ESCROW_NOT_FOUND',
        message: 'Escrow not found',
        correlation_id: 'corr-1',
      },
    });
  });

  it('includes details in ApiError when provided', () => {
    const { res, captured } = mockRes();
    const req = mockReq({ correlationId: 'corr-2' });
    const details = { field: 'amount', reason: 'must be positive' };
    errorHandler(new ApiError(400, 'INVALID_AMOUNT', 'Invalid amount', details), req, res, next);

    expect(captured.status).toBe(400);
    expect(captured.body.error.details).toEqual(details);
  });

  it('handles ZodError with validation details', () => {
    const { res, captured } = mockRes();
    const req = mockReq({ correlationId: 'corr-3' });
    const issues = [{ path: ['amount'], message: 'Required' }];
    const zodErr = Object.assign(new Error('validation failed'), { name: 'ZodError', issues });
    errorHandler(zodErr, req, res, next);

    expect(captured.status).toBe(400);
    expect(captured.body).toEqual({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: issues,
        correlation_id: 'corr-3',
      },
    });
  });

  it('returns the standard envelope for unknown errors without leaking details', () => {
    const { res, captured } = mockRes();
    const req = mockReq({ correlationId: 'corr-4' });
    const err = new Error('connection refused: postgres://user:pass@db:5432');
    errorHandler(err, req, res, next);

    expect(captured.status).toBe(500);
    expect(captured.body).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An internal error occurred',
        correlation_id: 'corr-4',
      },
    });
    const serialized = JSON.stringify(captured.body);
    expect(serialized).not.toContain('postgres://');
    expect(serialized).not.toContain('connection refused');
  });

  it('never leaks stack traces', () => {
    const { res, captured } = mockRes();
    const req = mockReq({ correlationId: 'corr-5' });
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at secretFile.ts:42:13';
    errorHandler(err, req, res, next);

    expect(JSON.stringify(captured.body)).not.toContain('secretFile.ts');
    expect(captured.body.error.stack).toBeUndefined();
  });

  it('generates a correlation id when the request has none', () => {
    const { res, captured } = mockRes();
    errorHandler(new ApiError(400, 'BAD', 'bad'), mockReq(), res, next);
    expect(typeof captured.body.error.correlation_id).toBe('string');
    expect(captured.body.error.correlation_id.length).toBeGreaterThan(0);
  });
});

describe('sendInternalError', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('returns a generic 500 body without internal error text', () => {
    const { res, captured } = mockRes();
    sendInternalError(res, new Error('connection refused: postgres://user:pass@db:5432'));
    expect(captured.status).toBe(500);
    expect(captured.body.error.code).toBe('INTERNAL_ERROR');
    expect(captured.body.error.message).toBe('An internal error occurred');
    expect(JSON.stringify(captured.body)).not.toContain('postgres://');
  });

  it('reuses the request correlation id when provided', () => {
    const { res, captured } = mockRes();
    const req = mockReq({ correlationId: 'corr-123' });
    sendInternalError(res, new Error('boom'), 'INTERNAL_ERROR', req);
    expect(captured.body.error.correlation_id).toBe('corr-123');
  });

  it('handles non-Error values', () => {
    const { res, captured } = mockRes();
    sendInternalError(res, 'string failure');
    expect(captured.status).toBe(500);
    expect(captured.body.error.message).toBe('An internal error occurred');
  });
});

describe('mapContractError', () => {
  it('maps all 35 contract error codes', () => {
    const codes = Object.keys(CONTRACT_ERROR_MAP).map(Number);
    expect(codes).toHaveLength(35);
    for (const code of codes) {
      const mapping = CONTRACT_ERROR_MAP[code];
      const err = mapContractError(code);
      expect(err).toBeInstanceOf(ApiError);
      expect(err.statusCode).toBe(mapping.status);
      expect(err.code).toBe(mapping.code);
      expect(err.message).toBe(mapping.message);
    }
  });

  it('maps unknown contract errors to 500', () => {
    const err = mapContractError(9999);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.statusCode).toBe(500);
    expect(err.code).toBe('UNKNOWN_CONTRACT_ERROR');
    expect(err.message).toContain('9999');
  });
});

describe('correlation middleware', () => {
  it('generates a correlation id when the header is absent', () => {
    const req = mockReq();
    correlationMiddleware(req, {} as any, next);
    expect(typeof req.correlationId).toBe('string');
    expect(req.correlationId.length).toBeGreaterThan(0);
    expect(next).toHaveBeenCalled();
  });

  it('reuses the incoming x-correlation-id header', () => {
    const req = mockReq({ headers: { 'x-correlation-id': 'incoming-id' } });
    correlationMiddleware(req, {} as any, next);
    expect(req.correlationId).toBe('incoming-id');
  });

  it('getCorrelationId returns the attached id or generates one', () => {
    expect(getCorrelationId(mockReq({ correlationId: 'attached' }))).toBe('attached');
    const generated = getCorrelationId(mockReq());
    expect(typeof generated).toBe('string');
    expect(generated.length).toBeGreaterThan(0);
  });

  it('generateCorrelationId returns unique ids', () => {
    expect(generateCorrelationId()).not.toBe(generateCorrelationId());
  });
});
