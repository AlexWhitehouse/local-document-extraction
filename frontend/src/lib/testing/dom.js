import { act, fireEvent, screen, within } from "@testing-library/react";

export function mainNavigationLink(name) {
  return within(screen.getByRole("navigation", { name: "Main navigation" })).getByRole("link", { name });
}

export function unloadPrevented() {
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);

  return unload.defaultPrevented;
}

export async function answerDialog(name) {
  const button = await screen.findByRole("button", { name });
  await act(async () => {
    fireEvent.click(button);
  });
}

export async function answerDialogAfterUpdates(name) {
  await act(async () => {});
  fireEvent.click(screen.getByRole("button", { name }));
  await act(async () => {});
}

// Field errors are linked through aria-describedby.
export function describedText(element) {
  return (element.getAttribute("aria-describedby") || "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent || "")
    .join(" ");
}

export function openCandidateMenu(index = 1) {
  return fireEvent.click(screen.getByRole("button", { name: `Candidate ${index} options` }));
}
