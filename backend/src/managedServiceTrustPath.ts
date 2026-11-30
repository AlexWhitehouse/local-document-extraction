import { join } from "node:path";

export function servicesCaFile(state: string, relocationId?: string) {
  return relocationId
    ? join(state, "tls", "relocations", relocationId, "services-ca.pem")
    : join(state, "tls", "services-ca.pem");
}
