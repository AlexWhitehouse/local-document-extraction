import { expect, type Locator, type Page } from "@playwright/test";

import type { JsonObject } from "../../shared/json";
import type { RuntimeHarness } from "./runtimeHarnessClient";
import { runtimeHarnessProtocol } from "./runtimeHarnessProtocol";

export type BrowserAccount = {
  email: string;
  name: string;
  password: string;
};

export const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

/** Submits the sign-up form; the caller asserts what happens next. */
export async function submitSignUp(page: Page, harness: RuntimeHarness, account: BrowserAccount): Promise<void> {
  await page.goto(harness.origin);
  await page.getByRole("button", { name: "Sign up", exact: true }).click();
  await page.getByLabel("Name").fill(account.name);
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);
  await page.getByLabel("Confirm Password").fill(account.password);
  await page.getByRole("button", { name: "Create Account" }).click();
}

/** Signs up where no email verification is required, landing on the new workspace. */
export async function signUp(page: Page, harness: RuntimeHarness, account: BrowserAccount): Promise<void> {
  await submitSignUp(page, harness, account);
  await expect(page.getByRole("heading", { name: "Workspace details" })).toBeVisible();
}

/** The next response to `method` on an API path. Start waiting before the action that sends the request. */
export function apiResponse(page: Page, method: string, pathname: string) {
  return page.waitForResponse(
    (response) => new URL(response.url()).pathname === pathname && response.request().method() === method,
  );
}

export async function signUpAndVerify(page: Page, harness: RuntimeHarness, account: BrowserAccount): Promise<void> {
  await submitSignUp(page, harness, account);
  await expect(page.locator("[data-sonner-toast]", { hasText: "to open the verification link" })).toBeVisible();

  const verificationMail = await harness.waitForVerificationMail(account.email);
  await page.goto(verificationMail.actionUrl);
  await expect(page.getByRole("heading", { name: "Workspace details" })).toBeVisible();
}

export async function saveModelGateway(page: Page, harness: RuntimeHarness, modelName: string): Promise<void> {
  await page
    .getByRole("article", { name: "Model gateway" })
    .getByRole("button", { name: "Edit", exact: true })
    .click();
  await page.getByLabel("Gateway URL", { exact: true }).fill(harness.gatewayOrigin);
  await page.getByLabel("Extraction model", { exact: true }).fill(modelName);
  await page.getByLabel("Gateway API key", { exact: true }).fill(runtimeHarnessProtocol.gatewayApiKey);
  await page.getByRole("button", { name: "Save configuration", exact: true }).click();
  await expect(page.getByText("Model gateway saved", { exact: true }).last()).toBeVisible();
}

export async function signIn(page: Page, account: BrowserAccount): Promise<void> {
  await page.getByLabel("Email").fill(account.email);
  await page.getByLabel("Password", { exact: true }).fill(account.password);

  const signInResponse = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/auth/sign-in/email" && response.request().method() === "POST",
  );

  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const response = await signInResponse;

  if (!response.ok()) {
    throw new Error(`Sign in failed (${response.status()}): ${await response.text()}`);
  }

  await expect(page.getByRole("heading", { name: "Workspace details" })).toBeVisible();
}

export async function signOut(page: Page, account: BrowserAccount): Promise<void> {
  await page
    .getByRole("button", { name: new RegExp(`${escapeRegExp(account.name)}.*${escapeRegExp(account.email)}`) })
    .click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Confirms an in-app ConfirmDialog by its title and confirm label; the dialog must close afterwards. */
export async function confirmInAppDialog(
  page: Page,
  title: string | RegExp,
  confirmLabel: string | RegExp,
): Promise<void> {
  const dialog = page.getByRole("alertdialog", { name: title });
  await dialog.getByRole("button", { name: confirmLabel, exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

/** Opens the page header's "More actions" menu and picks one item. */
export async function chooseMoreAction(page: Page, label: string | RegExp): Promise<void> {
  await page.getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: label, exact: true }).click();
}

export async function openTemplateJson(page: Page) {
  await page.locator(".ui-page-header").getByRole("button", { name: "More actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "View JSON" }).click();

  return page.getByRole("dialog", { name: "Export or import JSON" });
}

/** Opens Templates and saves a new template under `name`. Resolves with the response that created it. */
export async function createNamedTemplate(page: Page, name: string) {
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: /Templates/ }).click();
  await page.getByRole("button", { name: "Create template", exact: true }).click();
  await page.getByLabel("Template name", { exact: true }).fill(name);

  return saveCreatedTemplate(page, page.getByRole("button", { name: "Save new template", exact: true }));
}

/** Opens Templates and saves a new template from its JSON. Resolves with the response that created it. */
export async function createTemplateFromJson(page: Page, template: JsonObject) {
  await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: /Templates/ }).click();
  await page.getByRole("button", { name: "Create template", exact: true }).click();
  const json = await openTemplateJson(page);
  await json.getByRole("textbox", { name: "Template JSON", exact: true }).fill(JSON.stringify(template));

  return saveCreatedTemplate(page, json.getByRole("button", { name: "Save JSON", exact: true }));
}

async function saveCreatedTemplate(page: Page, save: Locator) {
  const creation = apiResponse(page, "POST", "/v1/templates");
  await save.click();
  const created = await creation;
  expect(created.status()).toBe(201);

  return created;
}

export async function inviteWorkspaceMember(page: Page, email: string): Promise<void> {
  const invite = page.getByRole("button", { name: "Invite user", exact: true });
  const address = page.getByLabel("Invite email", { exact: true });

  if (!(await address.count())) await invite.click();
  await expect(address).toBeVisible();
  await address.fill(email);
  await invite.click();
  await expect(page.getByText(`Invitation created for ${email}`, { exact: true })).toBeVisible();
}
