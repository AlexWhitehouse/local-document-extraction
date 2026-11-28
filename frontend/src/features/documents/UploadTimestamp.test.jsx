import React from "react";
import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { DocumentPage } from "./DocumentPage.jsx";
import { PacketPage } from "./PacketPage.jsx";

it.each([
  ["Document", (created_at) => <DocumentPage selectedDocument={{ job_id: "doc", status: "queued", created_at }} />],
  ["Packet", (created_at) => <PacketPage packet={{ packet_id: "packet", status: "queued", created_at }} />],
])("shows the %s upload time to the minute and omits invalid timestamps", (_kind, page) => {
  const createdAt = "2026-09-01T10:35:42.123+02:00";

  const label = new Intl.DateTimeFormat(undefined, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(createdAt));

  const { container, rerender } = render(page(createdAt));

  const timestamp = container.querySelector(".studio-document-summary > time");

  expect(timestamp.getAttribute("datetime")).toBe("2026-09-01T08:35:42.123Z");
  expect(timestamp.textContent).toBe(label);

  rerender(page("invalid"));
  expect(container.querySelector(".studio-document-summary time")).toBeNull();
});
