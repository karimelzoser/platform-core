/**
 * Failure isolation for the worker's polling processors (audit P1-7).
 *
 * Previously one sequential loop awaited every processor with no
 * per-processor guard: a single throwing batch killed the process and
 * stalled outbox publication, webhooks, outbound dispatch, sync, provider
 * actions and SLA evaluation together. The supervisor runs each processor
 * independently: a failure is logged as a structured event, that processor
 * backs off exponentially (1s doubling to a 60s cap) while the others keep
 * running, and per-processor state is exposed for the health endpoint so a
 * stuck processor is visible instead of silent.
 */

export interface ProcessorDefinition {
  name: string;
  /** Returns how many items the batch processed. */
  run: () => Promise<number>;
  /** Minimum spacing between runs (e.g. SLA evaluation); default every pass. */
  intervalMs?: number;
}

export interface ProcessorState {
  name: string;
  runs: number;
  failures: number;
  consecutiveFailures: number;
  totalProcessed: number;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastError: string | null;
  nextAttemptAt: string | null;
}

export type SupervisorLogger = (event: Record<string, unknown>) => void;

/** Span-timing hook (queue item 20): one call per processor batch. */
export type ProcessorRunObserver = (run: {
  processor: string;
  durationMs: number;
  processed: number;
  status: 'ok' | 'error';
}) => void;

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

interface TrackedProcessor {
  definition: ProcessorDefinition;
  state: ProcessorState;
  nextAttemptMs: number;
}

export class ProcessorSupervisor {
  private readonly processors: TrackedProcessor[] = [];
  private readonly log: SupervisorLogger;
  private readonly onRun: ProcessorRunObserver | undefined;

  public constructor(log: SupervisorLogger = defaultLogger, onRun?: ProcessorRunObserver) {
    this.log = log;
    this.onRun = onRun;
  }

  public register(definition: ProcessorDefinition): void {
    if (this.processors.some((entry) => entry.definition.name === definition.name)) {
      throw new Error(`Duplicate processor registration: ${definition.name}`);
    }
    this.processors.push({
      definition,
      nextAttemptMs: 0,
      state: {
        name: definition.name,
        runs: 0,
        failures: 0,
        consecutiveFailures: 0,
        totalProcessed: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastError: null,
        nextAttemptAt: null,
      },
    });
  }

  /**
   * One supervision pass. Never throws because a processor failed; returns
   * the total items processed so the caller can idle when everything is
   * drained or backing off.
   */
  public async runOnce(nowMs: number = Date.now()): Promise<number> {
    let processedTotal = 0;
    for (const entry of this.processors) {
      if (nowMs < entry.nextAttemptMs) continue;
      entry.state.runs += 1;
      const startedAt = performance.now();
      try {
        const processed = await entry.definition.run();
        this.onRun?.({
          processor: entry.definition.name,
          durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
          processed,
          status: 'ok',
        });
        processedTotal += processed;
        entry.state.totalProcessed += processed;
        entry.state.consecutiveFailures = 0;
        entry.state.lastSuccessAt = new Date(nowMs).toISOString();
        entry.nextAttemptMs = nowMs + (entry.definition.intervalMs ?? 0);
      } catch (error) {
        this.onRun?.({
          processor: entry.definition.name,
          durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
          processed: 0,
          status: 'error',
        });
        entry.state.failures += 1;
        entry.state.consecutiveFailures += 1;
        entry.state.lastFailureAt = new Date(nowMs).toISOString();
        entry.state.lastError = error instanceof Error ? error.message : 'Unknown processor error';
        const backoffMs = Math.min(
          MAX_BACKOFF_MS,
          BASE_BACKOFF_MS * 2 ** (entry.state.consecutiveFailures - 1),
        );
        entry.nextAttemptMs = nowMs + backoffMs;
        this.log({
          level: 'error',
          event: 'worker_processor_failed',
          processor: entry.definition.name,
          consecutiveFailures: entry.state.consecutiveFailures,
          backoffMs,
          error: entry.state.lastError,
        });
      }
      entry.state.nextAttemptAt =
        entry.nextAttemptMs > nowMs ? new Date(entry.nextAttemptMs).toISOString() : null;
    }
    return processedTotal;
  }

  public snapshot(): ProcessorState[] {
    return this.processors.map((entry) => ({ ...entry.state }));
  }

  /** True while any processor is in failure backoff. */
  public degraded(): boolean {
    return this.processors.some((entry) => entry.state.consecutiveFailures > 0);
  }
}

function defaultLogger(event: Record<string, unknown>): void {
  console.error(JSON.stringify(event));
}
