import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import express, { Application } from 'express';
import { Pool } from 'pg';
import { createGraphQLRouter, resetGraphQLRateLimit } from '../routes/graphql';
import { createResolvers } from '../graphql/resolvers';
import {
  DEFAULT_MAX_DEPTH,
  configuredMaxDepth,
  configuredMaxComplexity,
  createDepthLimitRule,
  createComplexityRule,
  securityRules,
} from '../graphql/security';
import { bearer, useTestJwtSecret } from './helpers/authTestUtils';

// SR-050: transport authentication, depth limiting and complexity analysis.
const AUTH = () => bearer('graphql-admin', { role: 'admin' });

function buildApp(): Application {
  const app = express();
  app.use(express.json());

  const mockRemittanceStore = {
    queryWithCursor: async () => ({
      items: [
        {
          id: 1,
          sender: 'SENDER123',
          agent: 'AGENT456',
          amount: 1000,
          fee: 25,
          status: 'Completed',
          token: 'USDC',
          memo: 'Payment',
          created_at: '2025-06-01T00:00:00Z',
          updated_at: '2025-06-01T01:00:00Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    }),
  };

  const mockPool = {
    query: async () => ({ rows: [] }),
  } as unknown as Pool;

  app.use(
    '/api/graphql',
    createGraphQLRouter({ pool: mockPool, remittanceStore: mockRemittanceStore }),
  );
  return app;
}

describe('GraphQL security (SR-050)', () => {
  let app: Application;

  beforeEach(() => {
    useTestJwtSecret();
    resetGraphQLRateLimit();
    delete process.env.GRAPHQL_MAX_DEPTH;
    delete process.env.GRAPHQL_MAX_COMPLEXITY;
    app = buildApp();
  });

  afterEach(() => {
    delete process.env.GRAPHQL_MAX_DEPTH;
    delete process.env.GRAPHQL_MAX_COMPLEXITY;
  });

  describe('transport authentication', () => {
    it('rejects an unauthenticated query', async () => {
      const response = await request(app)
        .post('/api/graphql')
        .send({ query: 'query { remittances { id } }' });

      expect(response.status).toBe(401);
      expect(response.body.success).toBe(false);
      expect(response.body.error.code).toBe('UNAUTHORIZED');
    });

    it('rejects an invalid token', async () => {
      const response = await request(app)
        .post('/api/graphql')
        .set('Authorization', 'Bearer not-a-real-token')
        .send({ query: 'query { remittances { id } }' });

      expect(response.status).toBe(401);
      expect(response.body.success).toBe(false);
      expect(response.body.error.code).toBe('INVALID_TOKEN');
    });

    it('executes a valid query for an authenticated caller', async () => {
      const response = await request(app)
        .post('/api/graphql')
        .set('Authorization', AUTH())
        .send({ query: 'query { remittances { id sender } }' });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(Array.isArray(response.body.data.remittances)).toBe(true);
    });
  });

  describe('depth limiting', () => {
    it('rejects a deeply nested query before any resolver runs', async () => {
      const deepQuery = `query {
        remittances {
          id
          sender
          agent
          amount
          fee
          status
          token
          memo
          created_at
          updated_at
        }
      }`;

      // Depth budget of 1: the root field alone is depth 1, its children push past it.
      process.env.GRAPHQL_MAX_DEPTH = '1';

      const response = await request(app)
        .post('/api/graphql')
        .set('Authorization', AUTH())
        .send({ query: deepQuery });

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(response.body.errors[0].code).toBe('QUERY_TOO_DEEP');
      // Validation rejects before execution, so no data is returned.
      expect(response.body.data).toBeUndefined();
    });

    it('accepts a query within the depth budget', async () => {
      process.env.GRAPHQL_MAX_DEPTH = '3';

      const response = await request(app)
        .post('/api/graphql')
        .set('Authorization', AUTH())
        .send({ query: 'query { remittances { id sender } }' });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
    });

    it('honours a configured depth budget', () => {
      expect(configuredMaxDepth()).toBe(DEFAULT_MAX_DEPTH);
      process.env.GRAPHQL_MAX_DEPTH = '4';
      expect(configuredMaxDepth()).toBe(4);
    });

    it('reports QUERY_TOO_DEEP from the depth rule directly', () => {
      const rule = createDepthLimitRule(1);
      const errors: unknown[] = [];
      const context = {
        getDocument: () => ({
          definitions: [
            {
              kind: 'OperationDefinition',
              selectionSet: {
                kind: 'SelectionSet',
                selections: [
                  {
                    kind: 'Field',
                    name: { value: 'remittances' },
                    selectionSet: {
                      kind: 'SelectionSet',
                      selections: [{ kind: 'Field', name: { value: 'id' } }],
                    },
                  },
                ],
              },
            },
          ],
        }),
        reportError: (e: unknown) => errors.push(e),
      };

      const visitor = rule(context as never) as {
        OperationDefinition: (op: unknown) => void;
      };
      visitor.OperationDefinition({
        kind: 'OperationDefinition',
        selectionSet: {
          kind: 'SelectionSet',
          selections: [
            {
              kind: 'Field',
              name: { value: 'remittances' },
              selectionSet: {
                kind: 'SelectionSet',
                selections: [{ kind: 'Field', name: { value: 'id' } }],
              },
            },
          ],
        },
      });

      expect(errors).toHaveLength(1);
    });
  });

  describe('complexity analysis', () => {
    it('rejects a query that exceeds the complexity budget', async () => {
      process.env.GRAPHQL_MAX_COMPLEXITY = '5';

      const response = await request(app)
        .post('/api/graphql')
        .set('Authorization', AUTH())
        .send({ query: 'query { remittances(limit: 500) { id sender amount fee status } }' });

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(response.body.errors[0].code).toBe('QUERY_TOO_COMPLEX');
    });

    it('accepts a query within the complexity budget', async () => {
      process.env.GRAPHQL_MAX_COMPLEXITY = '100000';

      const response = await request(app)
        .post('/api/graphql')
        .set('Authorization', AUTH())
        .send({ query: 'query { remittances { id sender } }' });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
    });

    it('honours a configured complexity budget', () => {
      expect(configuredMaxComplexity()).toBeGreaterThan(0);
      process.env.GRAPHQL_MAX_COMPLEXITY = '250';
      expect(configuredMaxComplexity()).toBe(250);
    });

    it('reports QUERY_TOO_COMPLEX from the complexity rule directly', () => {
      const rule = createComplexityRule(1);
      const errors: unknown[] = [];
      const context = {
        getDocument: () => ({ definitions: [] }),
        reportError: (e: unknown) => errors.push(e),
      };

      const visitor = rule(context as never) as {
        OperationDefinition: (op: unknown) => void;
      };
      visitor.OperationDefinition({
        kind: 'OperationDefinition',
        selectionSet: {
          kind: 'SelectionSet',
          selections: [
            {
              kind: 'Field',
              name: { value: 'remittances' },
              arguments: [
                { name: { value: 'limit' }, value: { kind: 'IntValue', value: '500' } },
              ],
              selectionSet: {
                kind: 'SelectionSet',
                selections: [{ kind: 'Field', name: { value: 'id' } }],
              },
            },
          ],
        },
      });

      expect(errors).toHaveLength(1);
    });

    it('assembles the security rule set from configuration', () => {
      const rules = securityRules();
      expect(rules.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('resolver wiring', () => {
    it('creates resolvers for the schema root fields', () => {
      const resolvers = createResolvers({} as Pool);
      expect(typeof resolvers.remittances).toBe('function');
    });
  });
});
