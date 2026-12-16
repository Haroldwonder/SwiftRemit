import {
  evaluateEnv,
  isPlaceholder,
  isPositiveInt,
  BACKEND_REQUIREMENTS,
} from '../env-guard';

const validEnv: Record<string, string> = {
  DATABASE_URL: 'postgres://realuser:realpass@db.internal:5432/swiftremit',
  STELLAR_NETWORK: 'testnet',
  HORIZON_URL: 'https://horizon-testnet.stellar.org',
  SOROBAN_RPC_URL: 'https://soroban-testnet.stellar.org',
  NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  CONTRACT_ID: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  ADMIN_SECRET_KEY: 'SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN',
  AML_RESCREEN_BATCH_SIZE: '200',
  TRAVEL_RULE_BATCH_SIZE: '100',
  VERIFICATION_INTERVAL_HOURS: '24',
};

const ORIGINAL_ENV = { ...process.env };

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('env-guard', () => {
  describe('evaluateEnv', () => {
    it('passes a fully configured production environment', () => {
      const result = evaluateEnv(BACKEND_REQUIREMENTS, validEnv, 'production');

      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
    });

    it('errors when an always-required variable holds a placeholder', () => {
      const placeholderEnvs = [
        'postgresql://user:password@localhost:5432/db',
        'change-me',
      ];

      for (const value of placeholderEnvs) {
        const env = { ...validEnv, DATABASE_URL: value };

        const devResult = evaluateEnv(BACKEND_REQUIREMENTS, env, 'development');
        expect(devResult.errors.some((e) => e.includes('DATABASE_URL'))).toBe(true);

        const prodResult = evaluateEnv(BACKEND_REQUIREMENTS, env, 'production');
        expect(prodResult.errors.some((e) => e.includes('DATABASE_URL'))).toBe(true);
      }
    });

    it('errors when an always-required variable is missing', () => {
      const env = { ...validEnv };
      delete env.DATABASE_URL;

      const devResult = evaluateEnv(BACKEND_REQUIREMENTS, env, 'development');
      expect(devResult.errors.some((e) => e.includes('DATABASE_URL'))).toBe(true);

      const prodResult = evaluateEnv(BACKEND_REQUIREMENTS, env, 'production');
      expect(prodResult.errors.some((e) => e.includes('DATABASE_URL'))).toBe(true);
    });

    it('only warns about production-required variables in development', () => {
      const env = { ...validEnv };
      delete env.CONTRACT_ID;
      delete env.ADMIN_SECRET_KEY;

      const result = evaluateEnv(BACKEND_REQUIREMENTS, env, 'development');

      expect(result.errors).toEqual([]);
      expect(result.warnings.some((w) => w.includes('CONTRACT_ID'))).toBe(true);
      expect(result.warnings.some((w) => w.includes('ADMIN_SECRET_KEY'))).toBe(true);
    });

    it('promotes production-required variables to errors in production', () => {
      const env = { ...validEnv };
      delete env.CONTRACT_ID;
      delete env.ADMIN_SECRET_KEY;

      const result = evaluateEnv(BACKEND_REQUIREMENTS, env, 'production');

      expect(result.errors.some((e) => e.includes('CONTRACT_ID'))).toBe(true);
      expect(result.errors.some((e) => e.includes('ADMIN_SECRET_KEY'))).toBe(true);
    });

    it('skips variables that a secrets manager injects later', () => {
      process.env.SECRETS_MANAGER_ENABLED = 'true';

      const env = { ...validEnv };
      delete env.CONTRACT_ID;
      delete env.ADMIN_SECRET_KEY;

      const result = evaluateEnv(BACKEND_REQUIREMENTS, env, 'production');

      expect(result.errors.some((e) => e.includes('CONTRACT_ID'))).toBe(false);
      expect(result.errors.some((e) => e.includes('ADMIN_SECRET_KEY'))).toBe(false);
      expect(result.warnings.some((w) => w.includes('CONTRACT_ID'))).toBe(false);
      expect(result.warnings.some((w) => w.includes('ADMIN_SECRET_KEY'))).toBe(false);
    });

    it('errors when a numeric scheduler variable is not a positive integer', () => {
      for (const value of ['0', '-5', 'abc', '1.5']) {
        const env = { ...validEnv, AML_RESCREEN_BATCH_SIZE: value };

        const result = evaluateEnv(BACKEND_REQUIREMENTS, env, 'production');

        const matching = result.errors.filter((e) =>
          e.includes('AML_RESCREEN_BATCH_SIZE'),
        );
        expect(matching.length).toBeGreaterThan(0);
        expect(
          matching.some((e) => e.toLowerCase().includes('positive integer')),
        ).toBe(true);
      }
    });
  });

  describe('isPlaceholder', () => {
    it('treats empty and whitespace values as placeholders', () => {
      expect(isPlaceholder('')).toBe(true);
      expect(isPlaceholder('   ')).toBe(true);
      expect(isPlaceholder('\t\n')).toBe(true);
    });

    it('detects common placeholder markers', () => {
      expect(isPlaceholder('change-me')).toBe(true);
      expect(isPlaceholder('your_secret')).toBe(true);
      expect(isPlaceholder('postgresql://user:password@host')).toBe(true);
      expect(isPlaceholder('<CONTRACT_ID>')).toBe(true);
      expect(isPlaceholder('placeholder')).toBe(true);
      expect(isPlaceholder('example.com')).toBe(true);
    });

    it('returns false for real values', () => {
      expect(isPlaceholder('postgres://realuser:realpass@db.internal:5432/swiftremit')).toBe(
        false,
      );
      expect(isPlaceholder('CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC')).toBe(
        false,
      );
      expect(isPlaceholder('SBGWSG6BTNCKCOB3DIFBGCVMUPQFYPA2G4O34RMTB343OYPXU5DJDVMN')).toBe(
        false,
      );
      expect(isPlaceholder('https://horizon-testnet.stellar.org')).toBe(false);
    });
  });

  describe('isPositiveInt', () => {
    it('accepts positive integers', () => {
      expect(isPositiveInt('1')).toBe(true);
      expect(isPositiveInt('200')).toBe(true);
      expect(isPositiveInt('1000000')).toBe(true);
    });

    it('rejects non-positive or non-integer values', () => {
      expect(isPositiveInt('0')).toBe(false);
      expect(isPositiveInt('-5')).toBe(false);
      expect(isPositiveInt('1.5')).toBe(false);
      expect(isPositiveInt('abc')).toBe(false);
      expect(isPositiveInt('')).toBe(false);
      expect(isPositiveInt('  ')).toBe(false);
      expect(isPositiveInt('1e3')).toBe(false);
    });
  });
});