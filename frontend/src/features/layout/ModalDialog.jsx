import React from "react";
import { DISCARD_CHANGES, confirmDialog } from "../ui/confirm.jsx";
import { ModalSurface } from "./ModalSurface.jsx";

export { ModalDismiss, ModalFooter, ModalHeader } from "./ModalSurface.jsx";

const confirmDiscardChanges = () => confirmDialog(DISCARD_CHANGES);

export function ModalDialog({ isDirty = false, ...props }) {
  return <ModalSurface {...props} confirmClose={isDirty ? confirmDiscardChanges : undefined} />;
}
