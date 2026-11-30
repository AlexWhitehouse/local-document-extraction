import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

type WorkspaceProductAnalyticsEventBase = {
  workspaceId: string;
};

export type LocalWorkspaceProductAnalyticsEvent =
  | (WorkspaceProductAnalyticsEventBase & { type: "workspace_invitation_email_sent" | "workspace_invitation_email_failed" | "workspace_invitation_email_rate_limited"; trigger: "create" | "resend"; provider: "local" | "cloudflare" })
  | (WorkspaceProductAnalyticsEventBase & {
      type: "template_created" | "template_updated";
      templateId: string;
      templateVersion: number;
      status: string;
      fieldCount: number;
    })
  | (WorkspaceProductAnalyticsEventBase & {
      type: "document_submitted";
      templateId: string;
      templateVersion: number;
      extractionJobId: string;
      status: "queued";
      attempt: number;
      sourceMimeType: string;
      sourceByteSize: number;
    })
  | (WorkspaceProductAnalyticsEventBase & {
      type: "extraction_completed";
      templateId: string;
      templateVersion: number;
      extractionJobId: string;
      status: "completed";
      attempt: number;
      sourceMimeType: string;
      sourceByteSize: number;
      modelName: string;
      fieldCount: number;
    })
  | (WorkspaceProductAnalyticsEventBase & {
      type: "extraction_failed";
      templateId: string;
      templateVersion: number;
      extractionJobId: string;
      status: "failed";
      attempt: number;
      sourceMimeType: string;
      errorCode: string;
      fieldCount: number;
    });

type LocalProductAnalyticsLogger = {
  warn(message: string, cause: unknown): void;
};

type SerializedAnalyticsEvent = {
  occurred_at: string;
  type: string;
  workspace_id: string;
  trigger?: string;
  provider?: string;
  template_id?: string;
  template_version?: number;
  status?: string;
  field_count?: number;
  extraction_job_id?: string;
  attempt?: number;
  source_mime_type?: string;
  source_byte_size?: number;
  model_name?: string;
  error_code?: string;
};

export type LocalProductAnalytics = {
  flush(): Promise<void>;
  /** Never throws. Callers record after durable writes, and analytics must not change their outcome. */
  record(event: LocalWorkspaceProductAnalyticsEvent): void;
};

export function createLocalProductAnalytics({
  append = appendJsonl,
  appendWorkspace,
  logger = console,
  now = () => new Date(),
  stateDirectory,
}: {
  append?: (path: string, content: string) => Promise<void>;
  appendWorkspace?: (workspaceId: string, lines: string[]) => Promise<void>;
  logger?: LocalProductAnalyticsLogger;
  now?: () => Date;
  stateDirectory: string;
}): LocalProductAnalytics {
  const pending: Array<{ path: string; workspaceId: string; line: string; bytes: number }> = [];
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

          while (pending[0]?.path === first.path && (!appendWorkspace || pending[0].workspaceId === first.workspaceId) && bytes + pending[0].bytes <= 64 * 1024) {
            const next = pending.shift()!;
            lines.push(next.line);
            bytes += next.bytes;
            pendingBytes -= next.bytes;
          }

          try {
            if (appendWorkspace) await appendWorkspace(first.workspaceId, lines);
            else await append(first.path, lines.join(""));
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
      let path: string, line: string;

      try {
        const occurredAt = now();
        path = join(stateDirectory, "analytics", `${occurredAt.toISOString().slice(0, 10)}.jsonl`);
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

      pending.push({ path, workspaceId: event.workspaceId, line, bytes });
      pendingBytes += bytes;
      void drain();
    },
  };
}

function serializeEvent(event: LocalWorkspaceProductAnalyticsEvent, occurredAt: Date): SerializedAnalyticsEvent {
  if ("trigger" in event) return { occurred_at: occurredAt.toISOString(), type: event.type, workspace_id: event.workspaceId, trigger: event.trigger, provider: event.provider };

  const record: SerializedAnalyticsEvent = {
    occurred_at: occurredAt.toISOString(),
    type: event.type,
    workspace_id: event.workspaceId,
    template_id: event.templateId,
    template_version: event.templateVersion,
    status: event.status,
  };

  if ("fieldCount" in event) {
    record.field_count = event.fieldCount;
  }

  if ("extractionJobId" in event) {
    record.extraction_job_id = event.extractionJobId;
    record.attempt = event.attempt;
    record.source_mime_type = event.sourceMimeType;
  }

  if ("sourceByteSize" in event) {
    record.source_byte_size = event.sourceByteSize;
  }

  if ("modelName" in event) {
    record.model_name = event.modelName;
  }

  if ("errorCode" in event) {
    record.error_code = event.errorCode;
  }

  return record;
}

async function appendJsonl(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, content, "utf8");
}
