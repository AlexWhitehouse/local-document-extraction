import { createByteBudget } from "../lib/byteBudget";
import { readLocalMemoryLimits } from "../localConfiguration";

let preparationBudget: ReturnType<typeof createByteBudget> | undefined;

export function initializeModelPreparationBudget(maxBytes: number) {
  if (preparationBudget) throw new Error("Model preparation budget is already initialized");
  preparationBudget = createByteBudget(maxBytes);

  return preparationBudget;
}

export function getModelPreparationBudget() {
  return preparationBudget ??= createByteBudget(readLocalMemoryLimits().preparationMaxBytes);
}

export function getModelPreparationSnapshot() {
  return getModelPreparationBudget().snapshot();
}
