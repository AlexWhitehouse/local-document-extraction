export const MIN_ACCOUNT_PASSWORD_LENGTH = 8;

export const MAX_ACCOUNT_PASSWORD_LENGTH = 128;

const requirements = [
  {
    id: "min_length",
    code: "PASSWORD_TOO_SHORT",
    label: `At least ${MIN_ACCOUNT_PASSWORD_LENGTH} characters`,
    test: (password: string) => password.length >= MIN_ACCOUNT_PASSWORD_LENGTH,
  },
  {
    id: "max_length",
    code: "PASSWORD_TOO_LONG",
    label: `At most ${MAX_ACCOUNT_PASSWORD_LENGTH} characters`,
    test: (password: string) => password.length <= MAX_ACCOUNT_PASSWORD_LENGTH,
  },
  { id: "uppercase", label: "One uppercase letter", test: (password: string) => /[A-Z]/.test(password) },
  { id: "number", label: "One number", test: (password: string) => /[0-9]/.test(password) },
  { id: "special", label: "One special character", test: (password: string) => /[^A-Za-z0-9]/.test(password) },
] as const;

export function unmetAccountPasswordRequirements(password: string) {
  return requirements.filter((requirement) => !requirement.test(password));
}
