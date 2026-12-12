import { readPostgresConfiguration } from "./localConfiguration";
import { readCapturedPostgresMail } from "./postgresCapturedMail";

try {
  const { postgresUrl } = readPostgresConfiguration();

  if (!postgresUrl) throw new Error("Set the PostgreSQL URL to read captured mail.");
  const records = await readCapturedPostgresMail(postgresUrl);

  if (records.length) {
    console.info("Recent local mail (private verification/reset links; do not share):");

    for (const { occurred_at, recipient, subject, action_url } of records) {
      console.info(`${occurred_at} | ${recipient} | ${subject}\n${action_url || "No action link"}`);
    }
  } else {
    console.info("No captured local mail. Sign up first, or check your configured external mailbox.");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not read captured mail.");
  process.exitCode = 1;
}
