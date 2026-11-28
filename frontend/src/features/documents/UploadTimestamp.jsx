import React from "react";

export function UploadTimestamp({ createdAt }) {
  const date = new Date(createdAt);

  if (Number.isNaN(date.getTime())) return null;

  return (
    <time dateTime={date.toISOString()}>
      {date.toLocaleString(undefined, {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })}
    </time>
  );
}
