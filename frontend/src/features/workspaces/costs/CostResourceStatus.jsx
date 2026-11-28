import React from "react";
import { ErrorState, LoadingState } from "../../ui/States.jsx";
import { Callout } from "../../ui/Callout.jsx";

export function CostResourceStatus({ resource }) {
  if (resource.error)
    return <ErrorState message={resource.error} onRetry={resource.reload} />;

  if (!resource.data && resource.loading) return <LoadingState label="Loading cost history…" />;

  if (resource.data?.updating)
    return (
      <Callout tone="info" role="status">
        {resource.data.historyBuilding
          ? "Cost history is still building. Figures may be incomplete."
          : "Recent costs are updating. Figures may be incomplete."}
      </Callout>
    );

  return null;
}
