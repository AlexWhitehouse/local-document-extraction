# Start using the app

## Install and start

Use the [release installer](https://github.com/AlexWhitehouse/local-document-extraction#install). It prints the launcher path. For a source checkout, follow [source setup](https://github.com/AlexWhitehouse/local-document-extraction/blob/main/CONTRIBUTING.md#set-up).

Open `http://127.0.0.1:8787` or the address printed by your installation.

## Create your account

Sign up with your name, email address, and password. Google sign-in appears only when the operator enables it.

Email and password accounts must verify their email by default. Open the verification link to finish setup.

- With Cloudflare email delivery, find the link in your inbox.
- With local email capture, ask the installation operator for the link. Operators can use the launcher’s `mail` command or read the server log in a source installation.

Local email does not send messages. Keep verification links private because they give access to your account.

## Choose a Workspace

Select an accepted Workspace. In open sign-up mode, new accounts receive a personal Workspace with an example invoice template. On an invite-only installation, ordinary invitees use their invited Workspace. See [Accounts and Workspaces](../usage/accounts-and-workspaces.md).

**Configure a Workspace model before you upload documents.** The next guide gives the procedure.

Continue with [your first extraction](first-extraction.md).
