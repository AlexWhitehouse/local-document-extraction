# Start using the app

## Install and start

Run the [release installer](https://github.com/AlexWhitehouse/local-document-extraction#install-in-one-command) (it prints the launcher path when it finishes), or follow [source setup](https://github.com/AlexWhitehouse/local-document-extraction/blob/main/CONTRIBUTING.md#set-up) if you're running from a git checkout.

Then open `http://127.0.0.1:8787` (or the URL printed during install).

## Create your account

Sign up with your name, email, and password. Google sign-in also appears if the operator turned it on.

New email/password accounts need to verify their email before signing in:

- **Cloudflare email enabled:** Check your inbox for the verification link.
- **Local email (the default):** Nothing is actually emailed. Grab the link with `document-extraction mail`, or check the server log in a source checkout.

Keep verification links private — anyone with the link can verify and access the account.

## Pick a Workspace

With open sign-up, your new account automatically gets a personal Workspace with a sample invoice template ready to try. On invite-only installations, you'll land straight in the Workspace you were invited to. See [Accounts and Workspaces](../usage/accounts-and-workspaces.md) for roles and invitations.

Before uploading files, you'll need to **connect a model to your Workspace**. Next up: [your first extraction](first-extraction.md).
