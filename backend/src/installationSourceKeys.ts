export const installationStagingPrefix = "staging/";

const stagingKey = /^staging\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-]+$/;

export function isInstallationStagingKey(key: string) {
  return stagingKey.test(key);
}
