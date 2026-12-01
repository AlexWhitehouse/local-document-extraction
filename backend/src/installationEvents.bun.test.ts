import { expect, test } from "bun:test";
import { eventChannels, postgresEventPublisher, startInstallationEvents, type InstallationEvent } from "./installationEvents";
import { createLocalLiveUpdateHub } from "./localLiveUpdateHub";
import { createTestControlDatabase } from "./testing/controlDatabaseFixture";

test("PostgreSQL notifications deliver only committed, valid installation events and reconnect after loss", async () => {
  await using database = await createTestControlDatabase();
  const { admin } = database;
  const machineId = crypto.randomUUID();
  const workspaceId = machineId + "-workspace";
  const installationId = machineId + "-installation";
  const rotationId = machineId + "-rotation";
  const jobId = "job";
  const documentId = "document";
  const received: InstallationEvent[] = [];
  const subscribed = Promise.withResolvers<void>();
  const reconnected = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const deliveredAfterReconnect = Promise.withResolvers<void>();
  let subscriptions = 0;

  const events = startInstallationEvents(database.url, database.secret, machineId, {
    revalidate() {},
    subscribed() {
      subscriptions += 1;

      if (subscriptions === 1) subscribed.resolve();
      else reconnected.resolve();
    },
    event(event) {
      // PostgreSQL notification channels are shared between test schemas.
      if (!Object.values(event).some((value) => value.startsWith(machineId))) return;
      received.push(event);

      if (event.kind === "servicesCa") delivered.resolve();

      if (event.kind === "job" && event.jobId === "after-reconnect") deliveredAfterReconnect.resolve();
    },
  });

  const expected: InstallationEvent[] = [
    { kind: "job", workspaceId, jobId },
    { kind: "workspace", workspaceId },
    { kind: "model", workspaceId },
    { kind: "evaluation", workspaceId, documentId },
    { kind: "deletion", workspaceId, documentId },
    { kind: "deletion", workspaceId },
    { kind: "relocation", machineId },
    { kind: "settings", installationId },
    { kind: "servicesCa", rotationId },
  ];

  try {
    await subscribed.promise;
    await expect(admin.transaction(async (tx) => {
      await postgresEventPublisher(tx)({ kind: "job", workspaceId, jobId: "rolled-back" });
      throw new Error("Rollback notification");
    })).rejects.toThrow("Rollback notification");

    await admin.transaction(async (tx) => {
      for (const [channel, payload] of [
        [eventChannels.workspace, "{broken"],
        [eventChannels.workspace, JSON.stringify([workspaceId])],
        [eventChannels.model, JSON.stringify({ workspaceId: 42 })],
        [eventChannels.job, JSON.stringify({ workspaceId, jobId: 42 })],
        [eventChannels.evaluation, JSON.stringify({ workspaceId })],
        [eventChannels.deletion, JSON.stringify({ workspaceId, documentId: null })],
        [eventChannels.relocation, JSON.stringify({ workspaceId, machineId: 42 })],
      ]) await tx.run("SELECT pg_notify($1, $2)", channel, payload);

      const publish = postgresEventPublisher(tx);

      for (const event of expected) await publish(event);
    });
    await delivered.promise;
    expect(received).toEqual(expected);

    const terminated = await database.get<{ terminated: boolean }>(
      "SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity WHERE application_name = $1",
      `de-events:${machineId}`,
    );

    expect(terminated?.terminated).toBe(true);
    await reconnected.promise;
    await postgresEventPublisher(admin)({ kind: "job", workspaceId, jobId: "after-reconnect" });
    await deliveredAfterReconnect.promise;
    expect(received.at(-1)).toEqual({ kind: "job", workspaceId, jobId: "after-reconnect" });
  } finally {
    await events.close();
  }
});

test("a failed Workspace event recovers through live revalidation without another notification", async () => {
  await using database = await createTestControlDatabase();
  const machineId = crypto.randomUUID();
  const delivered = Promise.withResolvers<string>();
  const subscribed = Promise.withResolvers<void>();
  const workspaceId = machineId + "-affected";
  const hub = createLocalLiveUpdateHub();
  const unrelated: string[] = [];
  let recoveries = 0;

  hub.subscribe({ workspaceId, socket: {
    send(message) { delivered.resolve(message);

 return 1; },
  } });
  hub.subscribe({ workspaceId: machineId + "-unrelated", socket: {
    send(message) { unrelated.push(message);

 return 1; },
  } });

  const events = startInstallationEvents(database.url, database.secret, machineId, {
    subscribed: subscribed.resolve,
    event(event) {
      if (event.kind === "job" && event.workspaceId === workspaceId) throw new Error("Could not read job");
    },
    revalidate(id) {
      if (++recoveries === 1) throw new Error("Transient revalidation error");

      return hub.revalidate(id);
    },
  });

  try {
    await subscribed.promise;
    await postgresEventPublisher(database.admin)({ kind: "job", workspaceId, jobId: "updated" });
    expect(JSON.parse(await delivered.promise)).toEqual({ version: 1, events: [{ type: "workspace_live_revalidate" }] });
    expect(recoveries).toBe(2);
    expect(unrelated).toEqual([]);
  } finally {
    await events.close();
    hub.closeAll();
  }
});
