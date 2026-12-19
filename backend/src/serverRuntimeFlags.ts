const codeGenerationFlag = "--disallow-code-generation-from-strings";

/** Bun flags for every launch of `server.ts` outside development (BACKEND-0037). */
export const serverRuntimeFlags = [`${codeGenerationFlag}=strict`];

/** The code-generation level this process started with, from the command line or `BUN_OPTIONS`. */
export function codeGenerationFromStrings(execArgv: readonly string[]) {
  const flag = execArgv.filter((argument) => argument === codeGenerationFlag || argument.startsWith(`${codeGenerationFlag}=`)).at(-1);

  if (!flag) return "allowed";

  return flag === `${codeGenerationFlag}=strict` ? "strict" : "disallowed";
}
