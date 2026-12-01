import { expect, test } from "bun:test";

import { newOriginalRetentionBlocker, type WorkspaceSourceStorage } from "./localSourceStorageDestinations";

test.each([
  [false, false, "retention_disabled"],
  [false, true, "retention_disabled"],
  [true, false, null],
  [true, true, "workspace_opted_out"],
] as const)("new-original retention with retention %s and opt-out %s returns %s", (originalRetentionEnabled, optedOut, reason) => {
  const storage: WorkspaceSourceStorage = {
    originalRetentionEnabled,
    location: "installation",
  };

  expect(newOriginalRetentionBlocker(storage, optedOut)).toBe(reason);
});
