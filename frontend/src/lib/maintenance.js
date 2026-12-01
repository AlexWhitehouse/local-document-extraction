import { createContext, useContext } from "react";

export const MaintenanceContext = createContext(false);

export function useMaintenance() {
  return useContext(MaintenanceContext);
}
