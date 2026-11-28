import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { COST_STAGES } from "../../../../../shared/processingCosts.ts";
import { costLabel, percent } from "./costFormat.js";
import { PRESETS, todayUTC, validCustomRange } from "./costRange.js";
import { PlusIcon } from "../../layout/Icons.jsx";
import { Button } from "../../ui/Button.jsx";
import { Segmented } from "../../ui/Tabs.jsx";
import { Popover } from "../../ui/Popover.jsx";
import { Badge } from "../../ui/Status.jsx";

/** Follows the pointer over a chart. It is visual only: the Table view carries the same values. */
export function ChartTip({ tip }) {
  const ref = useRef(null);
  const [position, setPosition] = useState(null);
  useLayoutEffect(() => {
    if (!tip || !ref.current) return;
    const box = ref.current.getBoundingClientRect();
    const left = Math.min(tip.x + 14, window.innerWidth - box.width - 8);
    const top = tip.y + 14 + box.height > window.innerHeight - 8 ? tip.y - box.height - 10 : tip.y + 14;
    setPosition({ left: Math.max(8, left), top: Math.max(8, top) });
  }, [tip]);

  if (!tip) return null;

  return createPortal(
    <div
      ref={ref}
      role="tooltip"
      className="ui-tooltip ui-tooltip-pointer is-open cp-tip"
      style={position || { left: tip.x + 14, top: tip.y + 14, visibility: "hidden" }}
    >
      {tip.content}
    </div>,
    document.body,
  );
}

/** Tooltip body for any document or packet: stage rows, then the total. */
export function StageTipRows({ costs, title, meta }) {
  return (
    <>
      {title ? <div className="cp-tip-title">{title}</div> : null}
      {meta ? <div className="cp-tip-meta">{meta}</div> : null}
      <dl>
        {COST_STAGES.map((stage) => (
          <div key={stage.id}>
            <dt>
              <i className={`cp-swatch cp-stage-${stage.id}`} />
              {stage.label}
            </dt>
            <dd>{costLabel(costs[stage.id], "—")}</dd>
          </div>
        ))}
        <div className="cp-tip-total">
          <dt>Total</dt>
          <dd>{costLabel(costs.total)}</dd>
        </div>
      </dl>
    </>
  );
}

export function StageLegend({ costs }) {
  const total = costs?.total.amount || 0;

  return (
    <ul className="cp-legend" aria-label="Cost stages">
      {COST_STAGES.map((stage) => (
        <li key={stage.id}>
          <i className={`cp-swatch cp-stage-${stage.id}`} aria-hidden="true" />
          <span>{stage.label}</span>
          {costs ? (
            <strong>
              {costs[stage.id].reported_calls + costs[stage.id].unreported_calls ? (
                <>
                  {costLabel(costs[stage.id], "—")}
                  {total ? <small> · {percent((costs[stage.id].amount || 0) / total)}</small> : null}
                </>
              ) : (
                "—"
              )}
            </strong>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** A horizontal stacked bar, 2px surface gaps between stages, scaled to `max`. */
export function StageBar({ costs, max, height = 8, label }) {
  const total = costs.total.amount;

  if (total === null)
    return (
      <span className="cp-stagebar cp-stagebar-unavailable" role="img" aria-label={`${label || "Cost"} unavailable`}>
        <span style={{ height }} />
      </span>
    );
  const share = max ? Math.max(total / max, total > 0 ? 0.01 : 0) : 1;

  return (
    <span
      className="cp-stagebar"
      role="img"
      aria-label={`${label || "Cost"}: ${COST_STAGES.map((stage) => `${stage.label} ${costLabel(costs[stage.id], "unavailable")}`).join(", ")}`}
    >
      <span className="cp-stagebar-fill" style={{ width: `${share * 100}%`, height }}>
        {COST_STAGES.flatMap((stage) =>
          costs[stage.id].amount > 0
            ? [
                <span
                  key={stage.id}
                  className={`cp-stage-${stage.id}`}
                  style={{ flexGrow: (1000 * costs[stage.id].amount) / total }}
                />,
              ]
            : [],
        )}
      </span>
      {!costs.total.complete ? (
        <span className="cp-stagebar-partial" title="Some calls did not report cost" aria-hidden="true">
          <PlusIcon size={10} />
        </span>
      ) : null}
    </span>
  );
}

/**
 * Headline figures in the Studio idiom: one hairline strip, mono labels, display-weight values.
 * `compact` is the same strip at document-header scale.
 */
export function FigureStrip({ figures, compact = false, label }) {
  return (
    <dl className={compact ? "cp-figures cp-figures-compact" : "cp-figures"} aria-label={label}>
      {figures.map((figure) => (
        <div key={figure.label} className={figure.hero ? "cp-figure cp-figure-hero" : "cp-figure"}>
          <dt>{figure.label}</dt>
          <dd>
            <strong>{figure.value}</strong>
            {figure.chip ? <Badge>{figure.chip}</Badge> : null}
          </dd>
          {figure.trend ? <Sparkline values={figure.trend} label={`${figure.label} trend`} /> : null}
          {figure.detail ? <small title={figure.detail}>{figure.detail}</small> : null}
        </div>
      ))}
    </dl>
  );
}

/** A de-emphasised trend line; the latest step carries the accent. */
function Sparkline({ values, label }) {
  const max = Math.max(...values, 0) || 1;
  const step = values.length > 1 ? 100 / (values.length - 1) : 0;
  const points = values.map((value, index) => `${index * step},${22 - (value / max) * 20}`);

  return (
    <svg className="cp-sparkline" viewBox="0 0 100 24" preserveAspectRatio="none" role="img" aria-label={label}>
      <polyline points={points.join(" ")} vectorEffect="non-scaling-stroke" />
      {points.length > 1 ? (
        <polyline
          className="cp-sparkline-latest"
          points={points.slice(-2).join(" ")}
          vectorEffect="non-scaling-stroke"
        />
      ) : null}
    </svg>
  );
}

/** Presets and a bounded custom range, shared by both tabs; all retained history is selectable. */
export function RangePicker({ range, onChange }) {
  const TODAY = todayUTC();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState({ from: range.from || TODAY, to: range.to || TODAY });
  const valid = validCustomRange(draft.from, draft.to, TODAY);

  return (
    <Segmented
      label="Date range"
      value={range.preset}
      items={PRESETS.map((preset) => ({ value: preset.value, label: preset.label }))}
      onChange={(value) => {
        onChange({ preset: value });
        setOpen(false);
      }}
    >
      {/* Custom opens a form, so it is a popover trigger rather than a radio option. */}
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        label="Custom date range"
        panelClassName="cp-range-popover"
        trigger={(triggerProps) => (
          <button
            type="button"
            aria-pressed={range.preset === "custom"}
            aria-haspopup="dialog"
            onClick={() => setOpen((current) => !current)}
            {...triggerProps}
          >
            {range.preset === "custom"
              ? range.from === range.to
                ? range.from.slice(5)
                : `${range.from.slice(5)} – ${range.to.slice(5)}`
              : "Custom…"}
          </button>
        )}
      >
        <form
          className="cp-range-form"
          onSubmit={(event) => {
            event.preventDefault();

            if (valid) {
              onChange({ preset: "custom", ...draft });
              setOpen(false);
            }
          }}
        >
          <label>
            From
            <input
              type="date"
              value={draft.from}
              max={TODAY}
              onChange={(event) => setDraft({ ...draft, from: event.target.value })}
            />
          </label>
          <label>
            To
            <input
              type="date"
              value={draft.to}
              max={TODAY}
              onChange={(event) => setDraft({ ...draft, to: event.target.value })}
            />
          </label>
          <p className="cp-muted">
            {valid
              ? draft.from === draft.to
                ? "One day is shown by hour."
                : "Shown by day."
              : "Choose past dates spanning no more than 366 days."}
          </p>
          <div className="cp-range-actions">
            <Button variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!valid}>
              Apply
            </Button>
          </div>
        </form>
      </Popover>
    </Segmented>
  );
}
