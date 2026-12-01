import { createInstallationSourceFiles } from "../installationSourceFiles";
import { onFixtureTestFinished } from "./fixtureTest";
import { startFakeS3Server } from "./fakeS3Server";

export function startTestSourceStorage(stateDirectory: string) {
  const s3 = startFakeS3Server();

  const configuration = {
    endpoint: s3.endpoint,
    bucket: "sources",
    prefix: "",
    region: "us-east-1",
    accessKeyId: "test",
    secretAccessKey: "test",
    forcePathStyle: true,
  };

  const namespace = "installation";
  const files = createInstallationSourceFiles({ stateDirectory, configuration, namespace });

  return { s3, configuration, namespace, files, stop: s3.stop };
}

export function createTestSourceStorage(stateDirectory: string) {
  const fixture = startTestSourceStorage(stateDirectory);

  onFixtureTestFinished(async () => { void fixture.stop(); }, { allowUnwrapped: true });

  return fixture;
}
