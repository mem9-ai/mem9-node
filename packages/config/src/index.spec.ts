import { loadConfig, loadDatabaseUrl } from './index';

describe('loadConfig', () => {
  const baseEnv = {
    DATABASE_URL: 'mysql://mem9:mem9@127.0.0.1:3306/mem9',
    REDIS_URL: 'redis://127.0.0.1:6379',
    APP_PEPPER: 'local-dev-pepper-1234567890',
    S3_BUCKET_ANALYSIS_PAYLOADS: 'mem9-analysis-payloads',
    SQS_ANALYSIS_BATCH_QUEUE_URL:
      'http://127.0.0.1:4566/000000000000/analysis-batch',
    SQS_ANALYSIS_BATCH_DLQ_URL:
      'http://127.0.0.1:4566/000000000000/analysis-batch-dlq',
    SQS_ANALYSIS_LLM_QUEUE_URL:
      'http://127.0.0.1:4566/000000000000/analysis-llm',
    SQS_ANALYSIS_LLM_DLQ_URL:
      'http://127.0.0.1:4566/000000000000/analysis-llm-dlq',
    GO_INTERNAL_SHARED_SECRET: 'local-secret',
  } satisfies NodeJS.ProcessEnv;

  const productionEnv = {
    ...baseEnv,
    NODE_ENV: 'production',
    REDIS_URL: 'rediss://cache.internal:6379',
    REDIS_PASSWORD: 'production-cache-password',
    DATABASE_URL: 'mysql://service:existing-password@db.internal:3306/mem9',
    APP_PEPPER: 'existing-production-pepper-1234567890',
    GO_INTERNAL_SHARED_SECRET: 'existing-production-shared-secret',
    QUEUE_CREDENTIAL_KEYRING: JSON.stringify({
      encryption_kid: 'k1',
      encryption_keys: { k1: Buffer.alloc(32, 7).toString('base64') },
    }),
    MEM9_SOURCE_API_BASE_URL: 'https://api.mem9.example/v1alpha2/mem9s',
    GO_VERIFY_BASE_URL: 'https://api.mem9.example',
  } satisfies NodeJS.ProcessEnv;

  it.each(['DATABASE_URL', 'APP_PEPPER', 'GO_INTERNAL_SHARED_SECRET'] as const)(
    'requires explicit %s in every environment',
    (key) => {
      for (const NODE_ENV of ['development', 'test', 'production']) {
        for (const value of [undefined, '']) {
          expect(() =>
            loadConfig({ ...productionEnv, NODE_ENV, [key]: value }),
          ).toThrow(key);
        }
      }
    },
  );

  it.each([
    ['APP_PEPPER', 'local-dev-pepper-1234567890'],
    ['APP_PEPPER', 'replace-with-32-char-random-secret'],
    ['APP_PEPPER', 'replace-with-32-plus-char-random-secret'],
    ['GO_INTERNAL_SHARED_SECRET', 'local-secret'],
    ['GO_INTERNAL_SHARED_SECRET', 'replace-me'],
    ['GO_INTERNAL_SHARED_SECRET', 'replace-with-strong-internal-shared-secret'],
    ['DATABASE_URL', baseEnv.DATABASE_URL],
    ['DATABASE_URL', 'mysql://mem9:mem9@db.internal:3306/production'],
    ['DATABASE_URL', 'mysql://%6dem9:%6dem9@db.internal:3306/production'],
  ])('rejects production example credentials for %s (%s)', (key, value) => {
    expect(() => loadConfig({ ...productionEnv, [key]: value })).toThrow(key);
  });

  it('preserves existing production credentials exactly', () => {
    const config = loadConfig(productionEnv);
    expect(config.app.pepper).toBe(productionEnv.APP_PEPPER);
    expect(config.database.url).toBe(productionEnv.DATABASE_URL);
    expect(config.goVerify.sharedSecret).toBe(
      productionEnv.GO_INTERNAL_SHARED_SECRET,
    );
  });

  it('allows explicitly configured local development credentials', () => {
    expect(loadConfig(baseEnv).database.url).toBe(baseEnv.DATABASE_URL);
  });

  it('validates seed database configuration without requiring API credentials', () => {
    expect(
      loadDatabaseUrl({
        NODE_ENV: 'production',
        DATABASE_URL: productionEnv.DATABASE_URL,
      }),
    ).toBe(productionEnv.DATABASE_URL);
    expect(loadDatabaseUrl({ DATABASE_URL: baseEnv.DATABASE_URL })).toBe(
      baseEnv.DATABASE_URL,
    );
    for (const DATABASE_URL of [
      undefined,
      '',
      'not-a-url',
      baseEnv.DATABASE_URL,
    ]) {
      expect(() =>
        loadDatabaseUrl({ NODE_ENV: 'production', DATABASE_URL }),
      ).toThrow(/DATABASE_URL/);
    }
  });

  it('does not include rejected database credentials in error messages', () => {
    const DATABASE_URL = 'invalid://service:private-password@db.internal';
    for (const load of [loadConfig, loadDatabaseUrl]) {
      try {
        load({ ...productionEnv, DATABASE_URL });
        throw new Error('Expected validation to fail');
      } catch (error) {
        expect(String(error)).toContain('DATABASE_URL');
        expect(String(error)).not.toContain('private-password');
      }
    }
  });

  it('allows AWS credentials to be omitted so the SDK can use the default provider chain', () => {
    const config = loadConfig(baseEnv);

    expect(config.aws.accessKeyId).toBeUndefined();
    expect(config.aws.secretAccessKey).toBeUndefined();
    expect(config.aws.sessionToken).toBeUndefined();
    expect(config.aws.forcePathStyle).toBe(false);
  });

  it('accepts a complete static credential set', () => {
    const config = loadConfig({
      ...baseEnv,
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'test',
      AWS_SESSION_TOKEN: 'session-token',
      AWS_FORCE_PATH_STYLE: 'true',
    });

    expect(config.aws.accessKeyId).toBe('test');
    expect(config.aws.secretAccessKey).toBe('test');
    expect(config.aws.sessionToken).toBe('session-token');
    expect(config.aws.forcePathStyle).toBe(true);
  });

  it('exposes the optional sentry dsn', () => {
    const config = loadConfig({
      ...baseEnv,
      SENTRY_DSN: 'https://examplePublicKey@o0.ingest.sentry.io/0',
    });

    expect(config.sentry.dsn).toBe(
      'https://examplePublicKey@o0.ingest.sentry.io/0',
    );
  });

  it('treats an empty sentry dsn as disabled', () => {
    const config = loadConfig({
      ...baseEnv,
      SENTRY_DSN: '',
    });

    expect(config.sentry.dsn).toBeUndefined();
  });

  it('rejects partial static AWS credentials', () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        AWS_ACCESS_KEY_ID: 'test',
      }),
    ).toThrow(
      'AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be provided together',
    );
  });

  it('defaults API key verification to remote with a short timeout', () => {
    const config = loadConfig(baseEnv);

    expect(config.goVerify.mode).toBe('remote');
    expect(config.goVerify.timeoutMs).toBe(3000);
  });

  it('rejects noop API key verification in production', () => {
    expect(() =>
      loadConfig({
        ...baseEnv,
        NODE_ENV: 'production',
        GO_VERIFY_MODE: 'noop',
      }),
    ).toThrow(/GO_VERIFY_MODE/);
  });

  it('allows remote API key verification in production', () => {
    const config = loadConfig({
      ...productionEnv,
      GO_VERIFY_MODE: 'remote',
      APP_PEPPER: 'production-test-pepper-1234567890',
      QUEUE_CREDENTIAL_KEYRING: JSON.stringify({
        encryption_kid: 'k1',
        encryption_keys: { k1: Buffer.alloc(32, 7).toString('base64') },
      }),
      GO_VERIFY_BASE_URL: 'https://api.mem9.example',
      MEM9_SOURCE_API_BASE_URL: 'https://api.mem9.example/v1alpha2/mem9s',
      GO_VERIFY_TIMEOUT_MS: '1500',
    });

    expect(config.goVerify.mode).toBe('remote');
    expect(config.goVerify.baseUrl).toBe('https://api.mem9.example');
    expect(config.goVerify.timeoutMs).toBe(1500);
  });

  it.each(['development', 'test', 'production'])('rejects noop verification in %s', (NODE_ENV) => {
    expect(() => loadConfig({ ...productionEnv, NODE_ENV, GO_VERIFY_MODE: 'noop' })).toThrow(/GO_VERIFY_MODE/);
  });

  it.each(['MEM9_SOURCE_API_BASE_URL', 'GO_VERIFY_BASE_URL'] as const)(
    'rejects plaintext credential transport in production for %s',
    (key) => {
      expect(() =>
        loadConfig({
          ...baseEnv,
          NODE_ENV: 'production',
          APP_PEPPER: 'production-test-pepper-1234567890',
          MEM9_SOURCE_API_BASE_URL: 'https://api.mem9.example/v1alpha2/mem9s',
          GO_VERIFY_BASE_URL: 'https://api.mem9.example',
          [key]: 'http://api.mem9.ai/v1alpha2/mem9s',
        }),
      ).toThrow(new RegExp(`${key} must use HTTPS`));
    },
  );

  it.each(['MEM9_SOURCE_API_BASE_URL', 'GO_VERIFY_BASE_URL', 'QWEN_API_BASE_URL'] as const)(
    'cannot disable HTTPS for a deployed or external %s', (key) => {
      for (const NODE_ENV of ['development', 'test', 'production']) {
        expect(() => loadConfig({ ...productionEnv, NODE_ENV, [key]: 'http://staging.example', UPSTREAM_HTTPS_REQUIRED: 'false' })).toThrow(new RegExp(`${key} must use HTTPS`));
      }
      expect(() => loadConfig({ ...productionEnv, [key]: 'http://127.0.0.1:8080', UPSTREAM_HTTPS_REQUIRED: 'false' })).toThrow(new RegExp(`${key} must use HTTPS`));
    },
  );

  it.each(['localhost', '127.0.0.1', '[::1]'])('allows loopback HTTP only in local development (%s)', (host) => {
    expect(loadConfig({ ...baseEnv, GO_VERIFY_BASE_URL: `http://${host}:8080` }).goVerify.baseUrl).toBe(`http://${host}:8080`);
    expect(() => loadConfig({ ...baseEnv, UPSTREAM_HTTPS_REQUIRED: 'true' })).toThrow(/must use HTTPS/);
  });

  it.each([undefined, '', '   ', '\t\n'])(
    'rejects missing or blank production Redis credentials (%p)', (REDIS_PASSWORD) => {
      expect(() => loadConfig({ ...productionEnv, REDIS_PASSWORD })).toThrow(/REDIS_PASSWORD is required/);
    },
  );

  it.each(['redis://cache.internal:6379', 'not-a-url', 'rediss://', 'https://cache.internal'])(
    'rejects invalid or plaintext production Redis endpoints (%s)', (REDIS_URL) => {
      expect(() => loadConfig({ ...productionEnv, REDIS_URL })).toThrow(/REDIS_URL must use rediss/);
    },
  );

  it('preserves the configured production Redis credential without trimming', () => {
    const REDIS_PASSWORD = ' private-cache-password ';
    expect(loadConfig({ ...productionEnv, REDIS_PASSWORD }).redis).toEqual({
      url: productionEnv.REDIS_URL, password: REDIS_PASSWORD,
    });
  });

  it.each(['development', 'test'])('allows passwordless local Redis in %s', NODE_ENV => {
    expect(loadConfig({ ...baseEnv, NODE_ENV }).redis).toEqual({ url: baseEnv.REDIS_URL });
  });

  it('does not expose credentials in Redis configuration errors', () => {
    try {
      loadConfig({ ...productionEnv, REDIS_URL: 'redis://user:private-url-password@cache.internal', REDIS_PASSWORD: 'private-separate-password' });
      throw new Error('Expected configuration rejection');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      expect(message).toContain('REDIS_URL must use rediss');
      expect(message).not.toContain('private-url-password');
      expect(message).not.toContain('private-separate-password');
    }
  });

  it('keeps the Redis password separate from the endpoint', () => {
    const config = loadConfig({ ...baseEnv, REDIS_URL: 'rediss://cache.example:6379', REDIS_PASSWORD: 'private-cache-password' });
    expect(config.redis).toEqual({ url: 'rediss://cache.example:6379', password: 'private-cache-password' });
  });

  it('rejects a misspelled upstream TLS policy instead of silently disabling it', () => {
    expect(() =>
      loadConfig({ ...baseEnv, UPSTREAM_HTTPS_REQUIRED: 'treu' }),
    ).toThrow(/UPSTREAM_HTTPS_REQUIRED/);
  });

  describe('QUEUE_CREDENTIAL_KEYRING', () => {
    const keyring = JSON.stringify({
      encryption_kid: 'k1',
      encryption_keys: { k1: Buffer.alloc(32, 7).toString('base64') },
    });
    it('is optional outside production', () => {
      expect(loadConfig(baseEnv).queueCredentialKeyring).toBeUndefined();
    });

    it('parses a configured keyring', () => {
      const config = loadConfig({ ...baseEnv, QUEUE_CREDENTIAL_KEYRING: keyring });

      expect(config.queueCredentialKeyring?.activeKid).toBe('k1');
      expect(config.queueCredentialKeyring?.keys.get('k1')).toEqual(Buffer.alloc(32, 7));
    });

    it('is required in production', () => {
      expect(() => loadConfig({ ...productionEnv, QUEUE_CREDENTIAL_KEYRING: undefined })).toThrow(/QUEUE_CREDENTIAL_KEYRING/);
    });

    it('accepts a valid keyring in production', () => {
      expect(
        loadConfig({ ...productionEnv, QUEUE_CREDENTIAL_KEYRING: keyring }).queueCredentialKeyring?.activeKid,
      ).toBe('k1');
    });

    it.each(['example', 'renamed', 'old-decryption-key'])('rejects the example bytes under kid %s in production', (kid) => {
      const example = Buffer.alloc(32).toString('base64');
      const configured = JSON.stringify({
        encryption_kid: kid === 'old-decryption-key' ? 'current' : kid,
        encryption_keys: {
          current: Buffer.alloc(32, 7).toString('base64'),
          [kid]: example,
        },
      });
      expect(() => loadConfig({ ...productionEnv, QUEUE_CREDENTIAL_KEYRING: configured }))
        .toThrow('Production QUEUE_CREDENTIAL_KEYRING must not contain the published example key');
      try {
        loadConfig({ ...productionEnv, QUEUE_CREDENTIAL_KEYRING: configured });
      } catch (error) {
        expect(String(error)).not.toContain(example);
        expect(String(error)).not.toContain(configured);
      }
    });

    it('keeps the documented local example usable outside production', () => {
      const config = loadConfig({
        ...baseEnv,
        QUEUE_CREDENTIAL_KEYRING: JSON.stringify({
          encryption_kid: 'local',
          encryption_keys: { local: Buffer.alloc(32).toString('base64') },
        }),
      });
      expect(config.queueCredentialKeyring?.keys.get('local')).toEqual(Buffer.alloc(32));
    });

    it('accepts a production rotation overlap with independent old and new keys', () => {
      const config = loadConfig({
        ...productionEnv,
        QUEUE_CREDENTIAL_KEYRING: JSON.stringify({
          encryption_kid: 'new',
          encryption_keys: {
            old: Buffer.alloc(32, 7).toString('base64'),
            new: Buffer.alloc(32, 9).toString('base64'),
          },
        }),
      });
      expect(config.queueCredentialKeyring?.activeKid).toBe('new');
      expect(config.queueCredentialKeyring?.keys.size).toBe(2);
    });

    it('rejects an invalid keyring at startup without echoing it', () => {
      const invalid = JSON.stringify({ encryption_kid: 'k1', encryption_keys: { k1: 'c2hvcnQ=' } });
      let message = '';
      try {
        loadConfig({ ...baseEnv, QUEUE_CREDENTIAL_KEYRING: invalid });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toMatch(/QUEUE_CREDENTIAL_KEYRING/);
      expect(message).not.toContain('c2hvcnQ=');
    });
  });

  it('exposes mem9 source hardening defaults', () => {
    const config = loadConfig(baseEnv);

    expect(config.analysis.mem9SourceRequestTimeoutMs).toBe(10000);
    expect(config.analysis.mem9SourceFetchRetries).toBe(2);
    expect(config.analysis.mem9SourceFetchRetryBaseMs).toBe(250);
    expect(config.analysis.mem9SourceDeleteConcurrency).toBe(4);
  });
});
