'use strict';

// Run once with an administrative DATABASE_URL and a protected candidate
// RUNTIME_DATABASE_URL. Never log connection strings, passwords or SQL errors.
const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const { databaseTlsUrl } = require('./database-tls-url.cjs');
let phase = 'configuration';

async function main() {
  const adminUrl = new URL(process.env.DATABASE_URL);
  const runtimeUrl = new URL(process.env.RUNTIME_DATABASE_URL);
  assert(adminUrl.protocol === 'mysql:' && runtimeUrl.protocol === 'mysql:');
  assert(adminUrl.host === runtimeUrl.host && adminUrl.pathname === runtimeUrl.pathname,
    'Runtime and admin must target the same database');
  const user = decodeURIComponent(runtimeUrl.username);
  const password = decodeURIComponent(runtimeUrl.password);
  const database = runtimeUrl.pathname.slice(1);
  assert(/^[A-Za-z][A-Za-z0-9_]{2,31}$/.test(user));
  assert(/^[A-Za-z0-9_]+$/.test(database));
  assert(user !== decodeURIComponent(adminUrl.username));
  assert(password.length >= 32 && password !== decodeURIComponent(adminUrl.password));
  const isolatedTest = ['localhost', '127.0.0.1', 'mysql'].includes(adminUrl.hostname)
    && database === 'mem9_security_test';
  assert(isolatedTest || process.env.DATABASE_TLS_CA_FILE, 'Production requires verified TLS');
  const admin = new PrismaClient({ datasourceUrl: databaseTlsUrl(process.env) });
  const runtime = new PrismaClient({ datasourceUrl: databaseTlsUrl({
    ...process.env, DATABASE_URL: process.env.RUNTIME_DATABASE_URL,
  }) });
  // Restricted credentials avoid SQL quote/backslash ambiguity. Operational passwords
  // are generated as base64url; the CI fixture follows the same constraint.
  assert(/^[A-Za-z0-9_-]+$/.test(password));
  try {
    phase = 'inspect-existing-account';
    const existing = await admin.$queryRawUnsafe(
      'SELECT User, ssl_type FROM mysql.user WHERE User = ? AND Host = ?', user, '%');
    if (existing.length === 0) {
      phase = 'create-runtime-account';
      await admin.$executeRawUnsafe(
        `CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'${isolatedTest ? '' : ' REQUIRE SSL'}`);
      phase = 'grant-application-dml';
      await admin.$executeRawUnsafe(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON \`${database}\`.* TO '${user}'@'%'`);
    }
    if (existing.length && !isolatedTest) {
      assert(['ANY', 'X509', 'SPECIFIED'].includes(existing[0].ssl_type),
        'The existing runtime account must require TLS');
    }
    // Existing users are verified, never silently re-passworded or re-granted.
    phase = 'verify-runtime-authentication';
    await runtime.$connect();
    phase = 'verify-runtime-grants';
    const grants = (await runtime.$queryRawUnsafe('SHOW GRANTS'))
      .flatMap(row => Object.values(row).map(String));
    const prefix = `GRANT SELECT, INSERT, UPDATE, DELETE ON \`${database}\`.* TO `;
    assert(grants.some(grant => grant.startsWith(prefix)), 'Missing application DML grants');
    assert(grants.every(grant =>
      (grant.startsWith(prefix) || grant.startsWith('GRANT USAGE ON *.* TO '))
      && !grant.includes('WITH GRANT OPTION')), 'Unexpected runtime privilege or role');
    // Check a real application table without reading customer rows. Some older
    // deployments predate Prisma migration-history tracking.
    phase = 'verify-application-schema-read';
    await runtime.$queryRawUnsafe('SELECT id FROM `RequestAuditMeta` LIMIT 0');
    console.log(JSON.stringify({ account: user, database, dmlOnly: true,
      verifiedTlsRequired: !isolatedTest, schemaRead: true }));
  } finally {
    await Promise.all([admin.$disconnect(), runtime.$disconnect()]);
  }
}

main().catch(error => {
  console.error('Runtime database provisioning or privilege verification failed; credentials were not logged.');
  console.error(JSON.stringify({ phase, name: error.name, code: error.code,
    databaseCode: error.meta?.code,
    assertion: error instanceof assert.AssertionError ? error.message : undefined }));
  process.exitCode = 1;
});
