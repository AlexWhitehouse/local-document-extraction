export type LocalMailAddress = string | { email: string; name?: string };

export type LocalMailMessage = {
  type: "account_email_verification" | "account_password_reset" | "workspace_invitation";
  to: string;
  from: LocalMailAddress;
  subject: string;
  text: string;
  html?: string;
};

export type LocalMailSink = {
  capture(message: LocalMailMessage, workspaceId?: string): Promise<void>;
};

export type CapturedLocalMail = LocalMailMessage & { occurred_at: string; action_url?: string };

export type LocalMailLogger = {
  info(...args: unknown[]): void;
};

export function createLocalMailSink({
  write,
  logger = console,
  now = () => new Date(),
}: {
  write: (mail: CapturedLocalMail, workspaceId?: string) => Promise<void>;
  logger?: LocalMailLogger;
  now?: () => Date;
}): LocalMailSink {
  return {
    async capture(message, workspaceId) {
      const actionUrl = message.text.match(/https?:\/\/[^\s<>'"]+/)?.[0];

      const record: CapturedLocalMail = {
        occurred_at: now().toISOString(),
        type: message.type,
        to: message.to,
        from: message.from,
        subject: message.subject,
        text: message.text,
      };

      if (message.html) record.html = message.html;

      if (actionUrl) record.action_url = actionUrl;

      await write(record, workspaceId);

      logger.info(
        actionUrl
          ? `Local mail ${message.type} for ${message.to}: ${actionUrl}`
          : `Local mail ${message.type} captured for ${message.to}`,
      );
    },
  };
}
