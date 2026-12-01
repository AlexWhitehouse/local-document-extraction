import React, { useEffect, useState } from "react";
import "./ConnectivityBanner.css";

export function ConnectivityBanner({ message }) {
  const [announcement, setAnnouncement] = useState("");

  useEffect(() => {
    setAnnouncement(message);
  }, [message]);

  return (
    <div role="status" aria-atomic="true" className={announcement ? "connectivity-banner" : "sr-only"}>
      {announcement}
    </div>
  );
}
