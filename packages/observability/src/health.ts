import { connect } from 'node:net';

/**
 * Readiness semantics (queue item 20):
 * - live: the process answers; no dependency checks, never flaps on a
 *   downstream outage (restarting the process would not fix it).
 * - ready: critical dependencies answer within their timeout. A failed
 *   critical probe = "down" (not ready, HTTP 503). A failed non-critical
 *   probe = "degraded" (still ready, HTTP 200) so optional integrations
 *   do not take the whole service out of rotation. Unconfigured optional
 *   dependencies report "not_configured" and do not degrade readiness;
 *   the admin panel may still surface them as unknown.
 */

export type ProbeStatus = 'ok' | 'degraded' | 'down' | 'not_configured';

export interface HealthProbe {
  name: string;
  critical: boolean;
  /** Undefined = not configured in this deployment. */
  check?: () => Promise<boolean>;
  timeoutMs?: number;
}

export interface ComponentHealth {
  name: string;
  status: ProbeStatus;
  critical: boolean;
  latencyMs: number | null;
}

export interface ReadinessReport {
  status: 'ok' | 'degraded' | 'down';
  ready: boolean;
  checkedAt: string;
  components: ComponentHealth[];
}

const DEFAULT_TIMEOUT_MS = 1500;

async function runProbe(probe: HealthProbe): Promise<ComponentHealth> {
  if (!probe.check) {
    return {
      name: probe.name,
      status: 'not_configured',
      critical: probe.critical,
      latencyMs: null,
    };
  }
  const started = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    const ok = await Promise.race([
      probe.check(),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, probe.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      }),
    ]);
    return {
      name: probe.name,
      status: ok ? 'ok' : probe.critical ? 'down' : 'degraded',
      critical: probe.critical,
      latencyMs: Math.round(performance.now() - started),
    };
  } catch {
    return {
      name: probe.name,
      status: probe.critical ? 'down' : 'degraded',
      critical: probe.critical,
      latencyMs: Math.round(performance.now() - started),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function evaluateReadiness(
  probes: readonly HealthProbe[],
  now: () => Date = () => new Date(),
): Promise<ReadinessReport> {
  const components = await Promise.all(probes.map((probe) => runProbe(probe)));
  const down = components.some((component) => component.status === 'down');
  const degraded = components.some((component) => component.status === 'degraded');
  return {
    status: down ? 'down' : degraded ? 'degraded' : 'ok',
    ready: !down,
    checkedAt: now().toISOString(),
    components,
  };
}

/** HTTP probe: any 2xx/3xx answer counts; redirects are not followed. */
export function httpProbe(url: string, fetchFn: typeof fetch = fetch): () => Promise<boolean> {
  return async () => {
    const response = await fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
    return response.status < 400;
  };
}

/**
 * TCP reachability probe for NATS/Temporal-style host:port endpoints.
 * Proves the dependency accepts connections; protocol health stays with
 * the owning client (worker coordination state, NATS connection).
 */
export function tcpProbe(host: string, port: number): () => Promise<boolean> {
  return () =>
    new Promise<boolean>((resolve) => {
      const socket = connect({ host, port });
      const finish = (ok: boolean): void => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(DEFAULT_TIMEOUT_MS, () => {
        finish(false);
      });
      socket.once('connect', () => {
        finish(true);
      });
      socket.once('error', () => {
        finish(false);
      });
    });
}

/** Parse host:port (Temporal) or a URL (NATS) into a TCP target. */
export function tcpTarget(value: string | undefined): { host: string; port: number } | undefined {
  if (!value) return undefined;
  try {
    if (value.includes('://')) {
      const url = new URL(value);
      return { host: url.hostname, port: url.port ? Number(url.port) : 4222 };
    }
    const match = /^(.+):(\d{1,5})$/u.exec(value.trim());
    if (!match?.[1] || !match[2]) return undefined;
    return { host: match[1].replace(/^\[|\]$/gu, ''), port: Number(match[2]) };
  } catch {
    return undefined;
  }
}
