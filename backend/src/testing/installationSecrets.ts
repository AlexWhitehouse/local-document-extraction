// Fixed, non-production keys let tests construct and reopen isolated installation state.
export const testInstallationSecrets = {
  BETTER_AUTH_SECRET: "test-only-installation-auth-secret-1234567890",
  MODEL_CREDENTIAL_KEY: "a1".repeat(32),
};
