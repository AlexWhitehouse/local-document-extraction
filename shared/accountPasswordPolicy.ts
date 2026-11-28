export const MIN_ACCOUNT_PASSWORD_LENGTH = 8;

const requirements = [
  {
    id: "min_length",
    label: `At least ${MIN_ACCOUNT_PASSWORD_LENGTH} characters`,
    test: (password: string) => password.length >= MIN_ACCOUNT_PASSWORD_LENGTH,
  },
  { id: "uppercase", label: "One uppercase letter", test: (password: string) => /[A-Z]/.test(password) },
  { id: "number", label: "One number", test: (password: string) => /[0-9]/.test(password) },
  { id: "special", label: "One special character", test: (password: string) => /[^A-Za-z0-9]/.test(password) },
] as const;

export function unmetAccountPasswordRequirements(password: string) {
  return requirements.filter((requirement) => !requirement.test(password));
}
