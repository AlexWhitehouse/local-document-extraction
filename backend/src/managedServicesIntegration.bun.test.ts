import { expect, test } from "bun:test";
import { readLocalConfiguration } from "./localConfiguration";
import { checkPostgres } from "./postgresConnection";
import { checkS3BucketPolicy } from "./s3Client";
import { probeS3SourceStorage } from "./s3SourceObjectStore";
import { createPostgresSchemaFixture } from "./testing/postgresFixture";

const { postgresUrl, objectStorage } = readLocalConfiguration();

test.skipIf(!postgresUrl)("managed PostgreSQL uses a Unix socket and supports private test schemas", async () => {
  await checkPostgres(postgresUrl!);
  const fixture = await createPostgresSchemaFixture(postgresUrl!);

  try {
    const connected = await fixture.pool.query<{ socket: boolean; superuser: string }>(
      "SELECT inet_server_addr() IS NULL AS socket, current_setting('is_superuser') AS superuser",
    );

    expect(connected.rows[0]).toEqual({ socket: true, superuser: "off" });
    await fixture.pool.query("CREATE TABLE fixture (id integer)");
    const table = await fixture.pool.query("SELECT table_schema FROM information_schema.tables WHERE table_name = 'fixture'");
    expect(table.rows).toEqual([{ table_schema: expect.stringMatching(/^test_[0-9a-f]+$/) }]);
  } finally {
    await fixture.close();
  }
});

test.skipIf(!objectStorage)("RustFS passes the installation storage check and rejects a duplicate conditional PUT", async () => {
  await checkS3BucketPolicy(objectStorage!);
  await probeS3SourceStorage(objectStorage!, { writeOnce: true });
});
