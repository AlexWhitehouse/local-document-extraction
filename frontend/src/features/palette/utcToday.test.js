import { describe, expect, it, vi } from "vitest";
import { lexCommand } from "./commandLexer.js";
import { interpretLocally } from "./commandParser.js";
import { describeFilter } from "./describeFilter.js";
import { resolveRelativeDate } from "./paletteCalendar.js";
import { utcToday } from "./utcToday.js";

describe("Palette UTC day", () => {
  it("reads the UTC day from an explicit instant", () => {
    expect(utcToday(new Date("2026-01-01T01:00:00+02:00"))).toBe("2025-12-31");
  });

  it("samples the clock for each default and keeps a supplied day", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2025-12-31T23:59:59Z"));
    const filter = { uploaded_from: "2025-12-31" };

    expect(utcToday()).toBe("2025-12-31");
    expect(resolveRelativeDate("today")).toEqual({ from: "2025-12-31", to: "2025-12-31" });
    expect(describeFilter(filter, null)).toBe("uploaded since 31 Dec");

    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    expect(utcToday()).toBe("2026-01-01");
    expect(resolveRelativeDate("today")).toEqual({ from: "2026-01-01", to: "2026-01-01" });
    expect(resolveRelativeDate("today", "2025-12-31")).toEqual({ from: "2025-12-31", to: "2025-12-31" });
    expect(describeFilter(filter, null)).toBe("uploaded since 31 Dec 2025");
    expect(describeFilter(filter, null, { today: "2025-12-31" })).toBe("uploaded since 31 Dec");

    const segments = lexCommand("find documents uploaded today", null);

    expect(interpretLocally(segments, null).interpretation.filter).toMatchObject({ uploaded_from: "2026-01-01" });
    expect(interpretLocally(segments, null, { today: "2025-12-31" }).interpretation.filter).toMatchObject({ uploaded_from: "2025-12-31" });
  });
});
