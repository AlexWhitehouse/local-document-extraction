import { join } from "node:path";

export function servicesCaFile(state: string) {
  return join(state, "tls/services-ca.pem");
}
