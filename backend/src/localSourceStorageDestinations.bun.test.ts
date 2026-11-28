import { expect, test } from "bun:test";

import { newOriginalRetentionBlocker, type WorkspaceSourceStorage } from "./localSourceStorageDestinations";

test.each([
  ["none", false, false, "storage_unconfigured"],
  ["none", false, true, "storage_unconfigured"],
  ["none", true, false, "storage_unconfigured"],
  ["none", true, true, "storage_unconfigured"],
  ["local", false, false, "retention_disabled"],
  ["local", false, true, "retention_disabled"],
  ["local", true, false, null],
  ["local", true, true, "workspace_opted_out"],
  ["s3", true, false, null],
] as const)("new-original retention with %s storage, retention %s and opt-out %s returns %s", (provider, originalRetentionEnabled, optedOut, reason) => {
  const storage: WorkspaceSourceStorage = {
    provider,
    originalRetentionEnabled,
    location: provider === "s3" ? "workspace" : "installation",
  };

  expect(newOriginalRetentionBlocker(storage, optedOut)).toBe(reason);
});
