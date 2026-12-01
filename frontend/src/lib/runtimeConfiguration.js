import { DEFAULT_MAX_SOURCE_FILE_BYTES } from "../../../shared/sourceFileTypes.ts";
import { readRuntimeError } from "./appRuntime";
import { isBoolean } from "../../../shared/json.ts";

export const DEFAULT_RUNTIME_CONFIGURATION = Object.freeze({
  maintenance: false,
  auth: Object.freeze({
    emailPasswordEnabled: true,
    googleEnabled: false,
    signupEnabled: true,
    requireEmailVerification: false,
    mailDelivery: "local",
  }),
  limits: Object.freeze({ maxSourceFileBytes: DEFAULT_MAX_SOURCE_FILE_BYTES }),
  sourceStorage: Object.freeze({ configured: false, retainsOriginals: false }),
});

export async function fetchRuntimeConfiguration(signal) {
  const response = await fetch("/v1/config", { cache: "no-store", signal });

  if (!response.ok) throw await readRuntimeError(response);
  const configuration = await response.json();
  const auth = configuration?.auth;

  if (
    !auth ||
    ["emailPasswordEnabled", "googleEnabled", "signupEnabled", "requireEmailVerification"].some(
      (key) => !isBoolean(auth[key]),
    ) ||
    !["local", "cloudflare"].includes(auth.mailDelivery) ||
    !Number.isSafeInteger(configuration?.limits?.maxSourceFileBytes) ||
    configuration.limits.maxSourceFileBytes < 1
  ) {
    throw new Error("Studio configuration is invalid.");
  }

  // Older servers omit Source storage; treat that as no installation storage.
  const sourceStorage = configuration.sourceStorage;

  return {
    ...configuration,
    maintenance: configuration.maintenance === true,
    sourceStorage: {
      configured: sourceStorage?.configured === true,
      retainsOriginals: sourceStorage?.retainsOriginals === true,
    },
  };
}
