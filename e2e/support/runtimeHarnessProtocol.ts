export const runtimeHarnessProtocol = {
  readyPrefix: "E2E_RUNTIME_READY ",
  parentPidVariable: "E2E_PARENT_PID",
  shutdownPath: "/__e2e/shutdown",
  invitationEmailCooldownPath: "/__e2e/invitation-email-cooldown",
  expireUploadPath: "/__e2e/expire-upload",
  mailPath: "/__e2e/mail",
  gatewayApiKey: "browser-journey-key",
} as const;

export type RuntimeHarnessReady = {
  bunVersion: string;
  controlOrigin: string;
  origin: string;
  stateDirectory: string;
};
