import { readLocalConfiguration } from "../backend/src/localConfiguration";
import { rotateServicesCa } from "../backend/src/managedServiceCaRotation";
import { withPostgresDataOperation } from "../backend/src/postgresConnection";

const phaseMessages = {
  trust: "Waiting for machines to install the new CA alongside the old CA.",
  reissue: "Reissuing the managed service certificates and checking their TLS listeners.",
  reconnect: "Waiting for machines to verify connections using the new CA.",
  retire: "Waiting for machines to remove the old CA.",
  abort: "Waiting for machines to restore trust in the original CA.",
  complete: "CA rotation complete. The old CA private key has been deleted.",
  aborted: "CA rotation aborted. The installation trusts the original CA.",
};

async function run(args: string[]) {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--abort" && args[0] !== "--help"))
    throw new Error("Usage: document-extraction rotate-ca [--abort]");

  if (args[0] === "--help") {
    console.log("Usage: document-extraction rotate-ca [--abort]");

    return;
  }

  const configuration = readLocalConfiguration();

  if (!configuration.postgresUrl) throw new Error("PostgreSQL must be configured to rotate the services CA.");
  let previous = "";

  await withPostgresDataOperation(configuration.postgresUrl, (db) =>
    rotateServicesCa(db, configuration, args[0] === "--abort", ({ phase, waiting, error }) => {
      const report = [
        phaseMessages[phase],
        ...(waiting ?? []).map(({ id, address }) =>
          `  ${id}  ${address ?? "stopped. Start it to continue, or remove it explicitly. Removed peers need a fresh join."}`),
        ...(error ? [`  ${error.message} Retrying.`] : []),
      ].join("\n");

      if (report !== previous) console.log(report);
      previous = report;
    }),
  );
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not rotate the services CA.");
  process.exitCode = 1;
}
