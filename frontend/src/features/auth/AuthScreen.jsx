import React, { useEffect } from "react";
import { DEFAULT_RUNTIME_CONFIGURATION } from "../../lib/runtimeConfiguration";
import { useMaintenance } from "../../lib/maintenance";
import { ConnectivityBanner } from "../layout/ConnectivityBanner.jsx";
import { Button } from "../ui/Button.jsx";
import { Callout } from "../ui/Callout.jsx";
import { Field, TextInput } from "../ui/Field.jsx";
import "./AuthScreen.css";

const FIELD_IDS = {
  name: "auth-name",
  email: "auth-email",
  password: "auth-password",
  confirmPassword: "auth-confirm-password",
};

const REQUIREMENTS_ID = "auth-password-requirements";

export function AuthScreen({
  authOptions = DEFAULT_RUNTIME_CONFIGURATION.auth,
  mode,
  name,
  email,
  password,
  confirmPassword,
  isSigningIn,
  isCreatingAccount,
  isSendingResetLink,
  isAuthPending,
  fieldErrors = {},
  focusRequest,
  shouldShowPasswordRequirements,
  unmetPasswordRequirements,
  invitation = null,
  verificationEmail = "",
  onSubmit,
  onNameChange,
  onEmailChange,
  onPasswordChange,
  onConfirmPasswordChange,
  onPasswordTouched,
  onFieldBlur,
  onProviderSignIn,
  onSwitchMode,
}) {
  const maintenance = useMaintenance();
  // With sign-up off, only invited email addresses can create an account.
  const { emailPasswordEnabled, googleEnabled, signupEnabled } = authOptions;
  const isSignUp = emailPasswordEnabled && mode === "signup";
  const isResetRequest = emailPasswordEnabled && mode === "reset-request";
  const isSignIn = !isSignUp && !isResetRequest;
  const formTitle = isResetRequest ? "Reset password" : isSignIn ? "Sign in" : "Create account";
  const showRequirements = shouldShowPasswordRequirements && unmetPasswordRequirements.length > 0;

  // Focus the first invalid field after a rejected submit (the controller sets focusRequest).
  useEffect(() => {
    if (focusRequest) document.getElementById(FIELD_IDS[focusRequest.field])?.focus();
  }, [focusRequest]);

  return (
    <>
      <div className="auth-shell">
        <section className="auth-card">
          <div className="auth-header">
            <p className="eyebrow">Document Extraction</p>
            <h1>Studio</h1>
            <p>
              {isSignIn
                ? "Sign in to continue."
                : isResetRequest
                  ? "We'll email you a reset link."
                  : invitation
                    ? "Create an account to continue."
                    : signupEnabled
                      ? "Create an account to start extracting data from documents."
                      : "Create an account with the email address your invitation was sent to."}
            </p>
          </div>

          <ConnectivityBanner message={maintenance ? "Sign-in and account changes are paused during maintenance." : ""} />

          {invitation && !isResetRequest ? (
            <InvitationContext
              email={invitation.email}
              verificationEmail={verificationEmail}
              isSignUp={isSignUp}
              emailPasswordEnabled={emailPasswordEnabled}
              mailDelivery={authOptions.mailDelivery}
            />
          ) : null}

          <form className="panel auth-panel" onSubmit={(event) => maintenance ? event.preventDefault() : onSubmit(event)} noValidate>
            <h2>{formTitle}</h2>
            {emailPasswordEnabled ? null : <p className="muted">Use your identity provider to continue.</p>}
            {emailPasswordEnabled ? (
              <>
                <div className={isSignUp ? "row two-up auth-form-grid" : "row auth-form-grid"}>
                  {isSignUp ? (
                    <Field label="Name" invalid={Boolean(fieldErrors.name)}>
                      <TextInput
                        id={FIELD_IDS.name}
                        value={name}
                        autoComplete="name"
                        onChange={(event) => onNameChange(event.target.value)}
                        placeholder="Jane Doe"
                      />
                    </Field>
                  ) : null}
                  <Field label="Email" invalid={Boolean(fieldErrors.email)}>
                    <TextInput
                      id={FIELD_IDS.email}
                      type="email"
                      value={email}
                      autoComplete="email"
                      onChange={(event) => onEmailChange(event.target.value)}
                      onBlur={() => onFieldBlur("email")}
                      placeholder="jane@example.com"
                    />
                  </Field>
                  {isResetRequest ? null : (
                    <div className="auth-field">
                      <Field label="Password" invalid={Boolean(fieldErrors.password)}>
                        <TextInput
                          id={FIELD_IDS.password}
                          type="password"
                          value={password}
                          autoComplete={isSignUp ? "new-password" : "current-password"}
                          aria-describedby={showRequirements ? REQUIREMENTS_ID : undefined}
                          placeholder="••••••••"
                          onChange={(event) => {
                            onPasswordChange(event.target.value);

                            if (isSignUp) {
                              onPasswordTouched();
                            }
                          }}
                        />
                      </Field>
                      {isSignIn ? (
                        <SwitchModeButton
                          className="auth-forgot-password-link"
                          mode="reset-request"
                          disabled={isAuthPending}
                          onSwitchMode={onSwitchMode}
                        >
                          Forgot password?
                        </SwitchModeButton>
                      ) : null}
                    </div>
                  )}
                  {isSignUp ? (
                    <Field label="Confirm password" invalid={Boolean(fieldErrors.confirmPassword)}>
                      <TextInput
                        id={FIELD_IDS.confirmPassword}
                        type="password"
                        value={confirmPassword}
                        autoComplete="new-password"
                        placeholder="••••••••"
                        onChange={(event) => onConfirmPasswordChange(event.target.value)}
                        onBlur={() => onFieldBlur("confirmPassword")}
                      />
                    </Field>
                  ) : null}
                </div>
                {shouldShowPasswordRequirements && unmetPasswordRequirements.length > 0 ? (
                  <ul id={REQUIREMENTS_ID} className="auth-password-requirements">
                    {unmetPasswordRequirements.map((requirement) => (
                      <li key={requirement.label}>{requirement.label}</li>
                    ))}
                  </ul>
                ) : null}
                {isSignIn ? (
                  <>
                    <Button type="submit" disabled={maintenance} className="auth-primary-action" pending={isSigningIn} pendingLabel="Signing in…">
                      Sign in
                    </Button>
                    <p className="auth-switch-copy">
                      {signupEnabled ? "Don't have an account?" : "Have an invitation?"}{" "}
                      <SwitchModeButton mode="signup" disabled={isAuthPending} onSwitchMode={onSwitchMode}>
                        Sign up
                      </SwitchModeButton>
                    </p>
                  </>
                ) : isResetRequest ? (
                  <>
                    <Button type="submit" disabled={maintenance} className="auth-primary-action" pending={isSendingResetLink} pendingLabel="Sending link…">
                      Send reset link
                    </Button>
                    <p className="auth-switch-copy">
                      Remember your password?{" "}
                      <SwitchModeButton mode="signin" disabled={isAuthPending} onSwitchMode={onSwitchMode}>
                        Sign in
                      </SwitchModeButton>
                    </p>
                  </>
                ) : (
                  <>
                    <Button type="submit" disabled={maintenance} className="auth-primary-action" pending={isCreatingAccount} pendingLabel="Creating account…">
                      Create account
                    </Button>
                    <p className="auth-switch-copy">
                      Already have an account?{" "}
                      <SwitchModeButton mode="signin" disabled={isAuthPending} onSwitchMode={onSwitchMode}>
                        Sign in
                      </SwitchModeButton>
                    </p>
                  </>
                )}
              </>
            ) : null}
            {googleEnabled && isSignIn ? (
              <>
                {emailPasswordEnabled ? (
                  <div className="auth-divider" aria-hidden="true">
                    <span>or continue with</span>
                  </div>
                ) : null}
                <Button variant="secondary" className="auth-provider-action" disabled={isAuthPending || maintenance} onClick={onProviderSignIn}>
                  Sign in with Google
                </Button>
                {!emailPasswordEnabled && !signupEnabled ? (
                  <p className="muted">You need an invitation to sign in. Use the Google account it was sent to.</p>
                ) : null}
              </>
            ) : null}
          </form>
        </section>
      </div>
    </>
  );
}

// Why this screen opened from an invite link, and which address to use. After sign-up it says to
// verify first, since the verification link is what brings the person back to the invitation.
function InvitationContext({ email, verificationEmail, isSignUp, emailPasswordEnabled, mailDelivery }) {
  if (verificationEmail) {
    return (
      <Callout tone="info" className="auth-invitation" title="Check your email">
        {mailDelivery === "local"
          ? `Run \`document-extraction mail\` to open the verification link for ${verificationEmail}. It brings you back to your invitation.`
          : `Open the verification link we sent to ${verificationEmail}. It brings you back to your invitation.`}
      </Callout>
    );
  }

  const address = email || "the email address the invitation was sent to";

  return (
    <Callout tone="info" className="auth-invitation" title="You're invited to a workspace">
      {!emailPasswordEnabled
        ? `Sign in with the Google account for ${address} to accept it.`
        : isSignUp
          ? `Create an account with ${address} to accept it.`
          : `Sign in with ${address} to accept it.`}
    </Callout>
  );
}

function SwitchModeButton({ className = "", mode, disabled, onSwitchMode, children }) {
  return (
    <Button variant="text" className={`auth-text-button ${className}`.trim()} disabled={disabled} onClick={() => onSwitchMode(mode)}>
      {children}
    </Button>
  );
}
