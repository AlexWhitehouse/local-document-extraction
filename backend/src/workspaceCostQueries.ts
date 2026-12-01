import type { CostRange } from "../../shared/workspaceCosts";

export type CostListQuery = CostRange & {
  sort: "recent" | "total" | "perPage";
  kind: "all" | "multi" | "single";
  search: string;
  cursor?: string | null;
};
