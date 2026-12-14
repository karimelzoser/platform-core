import { runBuiltInEvaluation } from './evaluation.js';

/**
 * Offline evaluation runner: `pnpm --filter @platform/knowledge eval`.
 * Deterministic (fake embedder, in-memory index); exits non-zero when any
 * case fails so CI can gate on it. Not provider evidence.
 */
const report = await runBuiltInEvaluation();
console.log(
  JSON.stringify(
    {
      embedder: report.embedderModelId,
      embedderIsFake: report.embedderIsFake,
      passed: `${String(report.passedCases)}/${String(report.totalCases)}`,
      recallAtK: report.recallAtK,
      citationAccuracy: report.citationAccuracy,
      refusalAccuracy: report.refusalAccuracy,
      isolationAccuracy: report.isolationAccuracy,
      injectionFlagAccuracy: report.injectionFlagAccuracy,
      meanLatencyMs: Number(report.meanLatencyMs.toFixed(3)),
      maxLatencyMs: Number(report.maxLatencyMs.toFixed(3)),
      totalEstimatedCost: report.totalEstimatedCost,
      costCurrency: report.costCurrency,
      failures: report.results
        .filter((result) => !result.passed)
        .map((result) => ({ caseId: result.caseId, failures: result.failures })),
    },
    null,
    2,
  ),
);
if (report.passedCases !== report.totalCases) process.exitCode = 1;
