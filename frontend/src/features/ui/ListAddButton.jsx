import React from "react";
import { PlusIcon } from "../layout/Icons.jsx";
import "./ListAddButton.css";

// A text-style "+ Add …" row at the end of a list. Use it for adding an item to the list it sits in.
export function ListAddButton({ children, className, ...props }) {
  return (
    <button type="button" className={["list-add-button", className].filter(Boolean).join(" ")} {...props}>
      <PlusIcon size={13} className="list-add-button-icon" />
      {children}
    </button>
  );
}
