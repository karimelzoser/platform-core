import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { KeycloakJwtVerifier } from './index.js';

/**
 * Adversarial JWT checks against a locally served JWKS: expired, exp-less,
 * wrong-audience, wrong-issuer and alg-confused tokens must all reject,
 * while a well-formed token verifies. Test keys are generated per run and
 * never leave the loopback server.
 */
void test('JWT verifier rejects expired, exp-less, wrong-aud/iss and alg=none tokens', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
  const server: Server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const issuer = 'https://issuer.example.test/realms/platform';
    const verifier = new KeycloakJwtVerifier({
      issuer,
      audience: 'platform-web',
      jwksUrl: new URL(`http://127.0.0.1:${String(address.port)}/certs`),
    });
    const sign = (
      claims: Record<string, unknown>,
      overrides: { aud?: string; iss?: string; exp?: number | null } = {},
    ) => {
      const jwt = new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer(overrides.iss ?? issuer)
        .setAudience(overrides.aud ?? 'platform-web')
        .setSubject('subject-1')
        .setIssuedAt();
      if (overrides.exp !== null)
        jwt.setExpirationTime(overrides.exp ?? Math.floor(Date.now() / 1000) + 300);
      return jwt.sign(privateKey);
    };

    const good = await sign({});
    assert.equal((await verifier.verify(good)).sub, 'subject-1');

    await assert.rejects(verifier.verify(await sign({}, { exp: null })), /exp/);
    await assert.rejects(
      verifier.verify(await sign({}, { exp: Math.floor(Date.now() / 1000) - 60 })),
    );
    await assert.rejects(verifier.verify(await sign({}, { aud: 'other-client' })));
    await assert.rejects(
      verifier.verify(await sign({}, { iss: 'https://evil.example.test/realms/platform' })),
    );

    // alg=none forgery with the real payload shape.
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const noneToken = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
      sub: 'subject-1',
      iss: issuer,
      aud: 'platform-web',
      exp: Math.floor(Date.now() / 1000) + 300,
    })}.`;
    await assert.rejects(verifier.verify(noneToken));

    // Tampered payload on a real signature.
    const [header, , signature] = good.split('.');
    assert.ok(header && signature);
    const tampered = `${header}.${encode({
      sub: 'admin',
      iss: issuer,
      aud: 'platform-web',
      exp: Math.floor(Date.now() / 1000) + 300,
    })}.${signature}`;
    await assert.rejects(verifier.verify(tampered));
  } finally {
    await new Promise<void>((resolve) =>
      server.close(() => {
        resolve();
      }),
    );
  }
});
