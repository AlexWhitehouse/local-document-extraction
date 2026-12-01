import { expect, test } from "bun:test";

import { createLocalMailSink, type CapturedLocalMail } from "./localMailSink";

test("the Local mail sink passes transactional records to its writer and logs their action link", async () => {
  const records: CapturedLocalMail[] = [];
  const logLines: string[] = [];
  const logger = { info: (...args: unknown[]) => logLines.push(args.join(" ")) };

  const sink = createLocalMailSink({
    write: async (record) => { records.push(record); },
    logger,
    now: () => new Date("2026-07-09T12:34:56.000Z"),
  });

  await sink.capture({
    type: "account_email_verification",
    to: "ada@example.com",
    from: { name: "Document Extraction", email: "no-reply@example.com" },
    subject: "Verify your Document Extraction account",
    text: "Open http://127.0.0.1:8787/api/auth/verify-email?token=verification-token",
    html: '<a href="http://127.0.0.1:8787/api/auth/verify-email?token=verification-token">Verify</a>',
  });

  expect(records).toEqual([
    expect.objectContaining({
      occurred_at: "2026-07-09T12:34:56.000Z",
      type: "account_email_verification",
      to: "ada@example.com",
      subject: "Verify your Document Extraction account",
      action_url: "http://127.0.0.1:8787/api/auth/verify-email?token=verification-token",
    }),
  ]);
  expect(logLines).toEqual([
    "Local mail account_email_verification for ada@example.com: http://127.0.0.1:8787/api/auth/verify-email?token=verification-token",
  ]);
});
