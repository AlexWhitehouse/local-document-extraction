import { COST_STAGE_IDS, costAmount, emptyStageCosts, type ProcessingCosts } from "../../shared/processingCosts";
import type { CostMetrics } from "../../shared/workspaceCosts";

export function emptyCosts(): ProcessingCosts {
  return {
    currency: "USD",
    total: costAmount(),
    ...emptyStageCosts(),
  };
}

export function emptyMetrics(): CostMetrics {
  return {
    costs: emptyCosts(),
    documents: 0,
    pages: 0,
    fullyCostedDocuments: 0,
    fullyCostedPages: 0,
    fullyCostedAmount: 0,
  };
}

export function addMetrics(a: CostMetrics, b: CostMetrics, sign = 1): CostMetrics {
  const result = emptyMetrics();

  for (const stage of [...COST_STAGE_IDS, "total"] as const) {
    const x = a.costs[stage],
      y = b.costs[stage];

    result.costs[stage] = costAmount(
      Math.max(0, (x.amount ?? 0) + sign * (y.amount ?? 0)),
      x.reported_calls + sign * y.reported_calls,
      x.unreported_calls + sign * y.unreported_calls,
    );
  }

  for (const key of ["documents", "pages", "fullyCostedDocuments", "fullyCostedPages", "fullyCostedAmount"] as const)
    result[key] = Math.max(0, a[key] + sign * b[key]);

  return result;
}
