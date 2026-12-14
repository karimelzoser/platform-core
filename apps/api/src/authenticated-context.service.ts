import { Injectable } from '@nestjs/common';
import {
  KeycloakJwtVerifier,
  authAssuranceFromClaims,
  bearerToken,
  type AuthAssurance,
  type KeycloakClaims,
} from '@platform/auth';
import { resolveTenantAccess } from '@platform/database';
import type { TenantRequestContext } from '@platform/command-execution';
import { isApiKeyToken } from '@platform/developer';
import { currentTraceContext, deriveTraceId } from '@platform/observability';
import { randomUUID } from 'node:crypto';
import { ApiDatabaseService } from './api-database.service.js';
import { loadApiConfig } from './config.js';

export interface IdentitySubjectContext {
  subject: string;
  requestId: string;
  correlationId: string;
  claims: KeycloakClaims;
  assurance: AuthAssurance;
}

export interface AuthenticatedTenantContext extends TenantRequestContext {
  /**
   * 'user' = Keycloak JWT + tenant membership. 'api_key' = tenant API
   * key (Developer Platform) resolved to a scoped SERVICE identity; the
   * membership-shaped fields below carry the key id / empty tenant name
   * for shape compatibility and must not be treated as a membership.
   */
  authKind: 'user' | 'api_key';
  apiKeyId?: string;
  apiKeyPrefix?: string;
  membershipId: string;
  tenantName: string;
  roleCodes: readonly string[];
  mfaPolicy: 'OPTIONAL' | 'REQUIRED_FOR_PRIVILEGED' | 'REQUIRED_FOR_ALL';
  mfaSatisfied: boolean;
  authenticationMethods: readonly string[];
  tokenEmail?: string;
  tokenEmailVerified: boolean;
}

/**
 * Port implemented by DeveloperService. Kept structural so this service
 * does not import the developer module (which needs the command path).
 */
export interface ApiKeyAuthenticator {
  authenticateApiKey(input: {
    token: string;
    tenantIdHint: string | undefined;
    correlationId: string;
  }): Promise<TenantRequestContext & { apiKeyId: string; apiKeyPrefix: string }>;
}

/** Trace id for this request: the edge traceparent when present. */
function requestTraceId(correlationId: string): string {
  const context = currentTraceContext();
  return context && context.correlationId === correlationId
    ? context.traceId
    : deriveTraceId(correlationId);
}

@Injectable()
export class AuthenticatedContextService {
  private readonly config = loadApiConfig();
  private readonly verifier = new KeycloakJwtVerifier({
    issuer: this.config.KEYCLOAK_ISSUER,
    audience: this.config.KEYCLOAK_CLIENT_ID,
    jwksUrl: new URL(this.config.KEYCLOAK_JWKS_URL),
  });

  public constructor(
    private readonly database: ApiDatabaseService,
    private readonly apiKeys?: ApiKeyAuthenticator,
  ) {}

  public async resolveIdentity(input: {
    authorization: string | undefined;
    correlationId: string | undefined;
  }): Promise<IdentitySubjectContext> {
    const claims = await this.verifier.verify(bearerToken(input.authorization));
    const requestId = input.correlationId ?? randomUUID();
    return {
      subject: claims.sub,
      requestId,
      correlationId: requestId,
      claims,
      assurance: authAssuranceFromClaims(claims),
    };
  }

  public async resolve(input: {
    authorization: string | undefined;
    tenantId: string | undefined;
    correlationId: string | undefined;
  }): Promise<AuthenticatedTenantContext> {
    // Tenant API key (Developer Platform): the key itself resolves the
    // tenant and its scopes; x-tenant-id is optional and, when present,
    // must match the key's tenant. The resulting SERVICE context then
    // flows through the same RBAC/OPA/approval/idempotency/audit path
    // as a human user — keys never bypass it.
    const token = bearerToken(input.authorization);
    if (isApiKeyToken(token)) {
      if (!this.apiKeys) throw new Error('Invalid API key');
      const correlationId = input.correlationId ?? randomUUID();
      const keyContext = await this.apiKeys.authenticateApiKey({
        token,
        tenantIdHint: input.tenantId,
        correlationId,
      });
      return {
        ...keyContext,
        traceId: requestTraceId(keyContext.correlationId),
        authKind: 'api_key',
        membershipId: keyContext.apiKeyId,
        tenantName: '',
        roleCodes: ['api-key'],
        mfaPolicy: 'OPTIONAL',
        mfaSatisfied: true,
        authenticationMethods: ['api_key'],
        tokenEmailVerified: false,
      };
    }
    if (!input.tenantId) throw new Error('x-tenant-id is required');
    const identity = await this.resolveIdentity({
      authorization: input.authorization,
      correlationId: input.correlationId,
    });
    const access = await resolveTenantAccess(this.database.database, {
      tenantId: input.tenantId,
      subject: identity.subject,
      requestId: identity.requestId,
    });

    const privileged = access.roleCodes.some((code) => code === 'owner' || code === 'admin');
    const requiresMfa =
      access.mfaPolicy === 'REQUIRED_FOR_ALL' ||
      (access.mfaPolicy === 'REQUIRED_FOR_PRIVILEGED' && privileged);
    if (requiresMfa && !identity.assurance.mfaSatisfied) {
      throw new Error('Tenant MFA policy requires stronger authentication');
    }

    return {
      authKind: 'user',
      tenantId: access.tenantId,
      actorId: access.userId,
      subject: access.subject,
      requestId: identity.requestId,
      correlationId: identity.correlationId,
      traceId: requestTraceId(identity.correlationId),
      permissions: access.permissions,
      actorType: 'USER',
      membershipId: access.membershipId,
      tenantName: access.tenantName,
      roleCodes: access.roleCodes,
      mfaPolicy: access.mfaPolicy,
      mfaSatisfied: identity.assurance.mfaSatisfied,
      authenticationMethods: identity.assurance.methods,
      ...(identity.claims.email ? { tokenEmail: identity.claims.email } : {}),
      tokenEmailVerified: identity.claims.email_verified === true,
    };
  }
}
