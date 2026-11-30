import { resolve } from "node:path";
import { parseS3SourceStorageLocation, type LocalConfiguration } from "../backend/src/localConfiguration";
import { setupQuestions, type SetupPrompt } from "./installerConfiguration";
import { askArchivePassphrase } from "./installationRecovery";
import { prepareScheduledExportTools } from "./installationDataBinaries";
import { saveExportSchedule } from "./scheduledInstallationExport";

function positiveInteger(answer: string, maximum: number) {
  const number = Number(answer);

  if (!/^\d+$/.test(answer) || !Number.isInteger(number) || number < 1 || number > maximum) {
    throw new Error(`Enter a whole number from 1 to ${maximum}.`);
  }

  return answer;
}

async function askTarget(prompt: SetupPrompt, defaultFolder: string, localOnly: boolean) {
  const { value } = setupQuestions(prompt);
  const identity = (answer: string) => answer;

  const destination = localOnly ? "1" : await value("Destination (1 for local folder, 2 for S3-compatible bucket)", (answer) => {
    if (answer !== "1" && answer !== "2") throw new Error("Enter 1 or 2.");

    return answer;
  }, false, "1");

  if (destination === "1") return { folder: await value("Export folder", (answer) => resolve(answer), false, defaultFolder) };

  const endpoint = (await prompt.ask("S3 endpoint URL (Enter for AWS S3)")).trim();
  const region = await value("S3 region", identity, false, "us-east-1");
  const bucket = await value("Backup bucket name", identity);

  const location = parseS3SourceStorageLocation({ bucket, region, endpoint, prefix: undefined, forcePathStyle: undefined },
    (field) => `Export bucket ${field}`);

  return { bucket: {
    ...location,
    accessKeyId: await value("S3 access key ID (hidden)", identity, true),
    secretAccessKey: await value("S3 secret access key (hidden)", identity, true),
  } };
}

export async function configureExportSchedule(
  configuration: LocalConfiguration,
  prompt: SetupPrompt,
  defaultFolder: string,
  localOnly = false,
) {
  const { value } = setupQuestions(prompt);
  const hours = localOnly ? 24 : Number(await value("Export interval in hours (24 for daily)", (answer) => positiveInteger(answer, 8760), false, "24"));

  const time = await value("Start time on this machine (HH:MM)", (answer) => {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(answer)) throw new Error("Enter a time from 00:00 to 23:59.");

    return answer;
  }, false, "02:00");

  const [hour, minute] = time.split(":").map(Number);
  const now = new Date();
  const firstRun = new Date(now);
  firstRun.setHours(hour!, minute!, 0, 0);

  if (firstRun <= now) {
    firstRun.setDate(firstRun.getDate() + 1);
    firstRun.setHours(hour!, minute!, 0, 0);
  }

  const target = await askTarget(prompt, defaultFolder, localOnly);
  const retain = Number(await value("Archives to keep", (answer) => positiveInteger(answer, 2_147_483_647), false, "7"));
  prompt.say("Keep the archive passphrase outside this installation so you can restore after losing a machine.");
  const passphrase = await askArchivePassphrase(prompt, true);
  const dailyTimeZone = hours === 24 ? Intl.DateTimeFormat().resolvedOptions().timeZone : null;

  await prepareScheduledExportTools(configuration);
  await saveExportSchedule(configuration, {
    target, intervalSeconds: hours * 3600, firstRun, retain, passphrase,
    dailyTime: dailyTimeZone ? time : null, dailyTimeZone,
  });
  prompt.say("Scheduled exports enabled.");
}
