type JobEvent = {
  templateId: string;
  templateVersion: number;
  extractionJobId: string;
  attempt: number;
  sourceMimeType: string;
};

export type LocalWorkspaceProductAnalyticsEvent = { workspaceId: string } & (
  | {
      type: "workspace_invitation_email_sent" | "workspace_invitation_email_failed" | "workspace_invitation_email_rate_limited";
      trigger: "create" | "resend";
      provider: "local" | "cloudflare";
    }
  | {
      type: "template_created" | "template_updated";
      templateId: string;
      templateVersion: number;
      status: string;
      fieldCount: number;
    }
  | (JobEvent & { type: "document_submitted"; status: "queued"; sourceByteSize: number })
  | (JobEvent & { type: "extraction_completed"; status: "completed"; sourceByteSize: number; modelName: string; fieldCount: number })
  | (JobEvent & { type: "extraction_failed"; status: "failed"; errorCode: string; fieldCount: number })
);

type LocalProductAnalyticsLogger = {
  warn(message: string, cause: unknown): void;
};

export type LocalProductAnalytics = {
  flush(): Promise<void>;
  /** Never throws. Callers record after durable writes, and analytics must not change their outcome. */
  record(event: LocalWorkspaceProductAnalyticsEvent): void;
};

export function createLocalProductAnalytics({
  appendWorkspace,
  logger = console,
  now = () => new Date(),
}: {
  appendWorkspace: (workspaceId: string, lines: string[]) => Promise<void>;
  logger?: LocalProductAnalyticsLogger;
  now?: () => Date;
}): LocalProductAnalytics {
  const pending: Array<{ day: string; workspaceId: string; line: string; bytes: number }> = [];
  let pendingBytes = 0;
  let dropped = 0;
  let writing: Promise<void> | null = null;

  const warn: LocalProductAnalyticsLogger["warn"] = (message, detail) => {
    try {
      logger.warn(message, detail);
    } catch {
      // A failing logger cannot change the product outcome that emitted the event.
    }
  };

  const drain = () => {
    if (writing) return writing;
    writing = Promise.resolve()
      .then(async () => {
        while (pending.length) {
          const first = pending.shift()!;
          const lines = [first.line];
          let bytes = first.bytes;
          pendingBytes -= first.bytes;

          while (pending[0]?.day === first.day && pending[0].workspaceId === first.workspaceId && bytes + pending[0].bytes <= 64 * 1024) {
            const next = pending.shift()!;
            lines.push(next.line);
            bytes += next.bytes;
            pendingBytes -= next.bytes;
          }

          try {
            await appendWorkspace(first.workspaceId, lines);
          } catch (error) {
            warn("Local product analytics write failed", error);
          }
        }

        if (dropped) {
          warn("Local product analytics buffer full", { droppedEvents: dropped });
          dropped = 0;
        }
      })
      .finally(() => {
        writing = null;

        if (pending.length) void drain();
      });

    return writing;
  };

  return {
    flush: async () => {
      do {
        await drain();
      } while (pending.length || writing);
    },
    record: (event) => {
      let day: string, line: string;

      try {
        const occurredAt = now();
        day = occurredAt.toISOString().slice(0, 10);
        line = `${JSON.stringify(serializeEvent(event, occurredAt))}\n`;
      } catch (error) {
        warn("Local product analytics emission failed", error);

        return;
      }

      const bytes = Buffer.byteLength(line);

      if (bytes > 64 * 1024 || pendingBytes + bytes > 1024 * 1024) {
        dropped += 1;
        void drain();

        return;
      }

      pending.push({ day, workspaceId: event.workspaceId, line, bytes });
      pendingBytes += bytes;
      void drain();
    },
  };
}

function serializeEvent(event: LocalWorkspaceProductAnalyticsEvent, occurredAt: Date) {
  const base = { occurred_at: occurredAt.toISOString(), type: event.type, workspace_id: event.workspaceId };

  if ("trigger" in event) return { ...base, trigger: event.trigger, provider: event.provider };

  const template = {
    ...base,
    template_id: event.templateId,
    template_version: event.templateVersion,
    status: event.status,
    field_count: "fieldCount" in event ? event.fieldCount : undefined,
  };

  if (!("extractionJobId" in event)) return template;

  return {
    ...template,
    extraction_job_id: event.extractionJobId,
    attempt: event.attempt,
    source_mime_type: event.sourceMimeType,
    source_byte_size: "sourceByteSize" in event ? event.sourceByteSize : undefined,
    model_name: "modelName" in event ? event.modelName : undefined,
    error_code: "errorCode" in event ? event.errorCode : undefined,
  };
}
