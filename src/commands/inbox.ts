import type { ParsedArgs } from "../lib/args";
import { getNumberFlag, getStringFlag } from "../lib/args";
import { ApiError, type OpenMailHttpClient } from "../lib/http";

export type MailClientSettings = {
  inboxId: string;
  username: string;
  imap: { host: string; port: number };
  smtp: { host: string; port: number };
};

export async function runInboxCommand(client: OpenMailHttpClient, parsed: ParsedArgs) {
  const action = parsed.command[1];
  if (!action) {
    throw new Error("missing inbox action (create|list|get|update|delete|keys|mail-client|webhook)");
  }

  if (action === "create") {
    const mailboxName = getStringFlag(parsed.flags, "mailbox-name");
    const displayName = getStringFlag(parsed.flags, "display-name");
    const domain = getStringFlag(parsed.flags, "domain");
    const podId = getStringFlag(parsed.flags, "pod-id");
    return client.post("/v1/inboxes", {
      ...(mailboxName ? { mailboxName } : {}),
      ...(displayName ? { displayName } : {}),
      ...(domain ? { domain } : {}),
      ...(podId ? { podId } : {}),
    });
  }

  if (action === "list") {
    const limit = getNumberFlag(parsed.flags, "limit");
    const offset = getNumberFlag(parsed.flags, "offset");
    const podId = getStringFlag(parsed.flags, "pod-id");
    return client.get("/v1/inboxes", { limit, offset, podId });
  }

  if (action === "get") {
    return client.get(inboxPath(parsed));
  }

  if (action === "delete") {
    return client.delete(inboxPath(parsed));
  }

  if (action === "update") {
    const displayName = getStringFlag(parsed.flags, "display-name");
    if (!displayName) {
      throw new Error("nothing to update (pass --display-name)");
    }
    return client.patch(inboxPath(parsed), { displayName });
  }

  if (action === "keys") {
    return runInboxKeysCommand(client, parsed);
  }

  if (action === "mail-client") {
    return withMailAccessHint(() => client.get(`${inboxPath(parsed)}/mail-client`));
  }

  if (action === "webhook") {
    return runInboxWebhookCommand(client, parsed);
  }

  throw new Error(`unknown inbox action: ${action}`);
}

/**
 * `inbox webhook set|clear|rotate-secret|test --inbox-id <id>`: the webhook
 * an inbox POSTs events to. Set after creating the inbox, only if the agent
 * wants to react to mail in real time. Account-wide key only (API rule).
 */
async function runInboxWebhookCommand(client: OpenMailHttpClient, parsed: ParsedArgs) {
  const action = parsed.command[2];
  if (!action) {
    throw new Error("missing inbox webhook action (set|clear|rotate-secret|test)");
  }
  const base = inboxPath(parsed);

  if (action === "set") {
    const url = getStringFlag(parsed.flags, "url");
    if (!url) {
      throw new Error("missing --url");
    }
    return client.patch(base, { webhookUrl: url });
  }

  if (action === "clear") {
    return client.patch(base, { webhookUrl: null });
  }

  if (action === "rotate-secret") {
    return client.post(`${base}/webhook/rotate-secret`);
  }

  if (action === "test") {
    return client.post(`${base}/webhook/test`);
  }

  throw new Error(`unknown inbox webhook action: ${action}`);
}

/**
 * `inbox keys create|list|update|revoke --inbox-id <id>`: manage inbox-scoped
 * API keys. Needs an account-wide or pod-scoped key; an inbox-scoped key
 * cannot mint further keys (the API answers 403). The raw token is returned
 * once, at creation, and never retrievable again. `--mail-access` lets a key
 * sign in to mail apps over IMAP / SMTP.
 */
async function runInboxKeysCommand(client: OpenMailHttpClient, parsed: ParsedArgs) {
  const action = parsed.command[2];
  if (!action) {
    throw new Error("missing inbox keys action (create|list|update|revoke)");
  }
  const base = `${inboxPath(parsed)}/api-keys`;

  if (action === "create") {
    const name = getStringFlag(parsed.flags, "name");
    const mailAccess = getMailAccessFlag(parsed, { allowBare: true });
    return withMailAccessHint(() =>
      client.post(base, { ...(name ? { name } : {}), ...(mailAccess ? { mailAccess } : {}) }),
    );
  }

  if (action === "list") {
    return client.get(base);
  }

  if (action === "update") {
    const keyId = getStringFlag(parsed.flags, "key-id");
    if (!keyId) {
      throw new Error("missing --key-id");
    }
    const mailAccess = getMailAccessFlag(parsed, { allowBare: false });
    if (mailAccess === undefined) {
      throw new Error("nothing to update (pass --mail-access true|false)");
    }
    return withMailAccessHint(() =>
      client.patch(`${base}/${encodeURIComponent(keyId)}`, { mailAccess }),
    );
  }

  if (action === "revoke") {
    const keyId = getStringFlag(parsed.flags, "key-id");
    if (!keyId) {
      throw new Error("missing --key-id");
    }
    try {
      return await client.delete(`${base}/${encodeURIComponent(keyId)}`);
    } catch (err) {
      if (err instanceof ApiError && apiErrorBody(err).error === "api_key_in_use") {
        const inboxId = getStringFlag(parsed.flags, "inbox-id") ?? getStringFlag(parsed.flags, "id");
        const message =
          "This key is used for IMAP / SMTP, so it can't be revoked yet. Turn mail access off first: " +
          `openmail inbox keys update --inbox-id ${inboxId} --key-id ${keyId} --mail-access false`;
        throw new ApiError(message, err.status, { ...(err.body as Record<string, unknown>), message });
      }
      throw err;
    }
  }

  throw new Error(`unknown inbox keys action: ${action}`);
}

function getMailAccessFlag(parsed: ParsedArgs, options: { allowBare: boolean }): boolean | undefined {
  if (!("mail-access" in parsed.flags)) return undefined;
  const value = parsed.flags["mail-access"];
  if (value === true && options.allowBare) return true;
  if (value === "true" || value === "false") return value === "true";
  throw new Error(options.allowBare ? "--mail-access takes no value, or true|false" : "--mail-access requires true or false");
}

function apiErrorBody(err: ApiError): { error?: unknown; message?: unknown } {
  return typeof err.body === "object" && err.body !== null ? err.body : {};
}

// The default ApiError message is only "OpenMail API error (403)"; surface the
// API's explanation when IMAP / SMTP is turned off for the organisation.
async function withMailAccessHint(request: () => Promise<unknown>) {
  try {
    return await request();
  } catch (err) {
    if (err instanceof ApiError && apiErrorBody(err).error === "mail_client_access_unavailable") {
      const { message } = apiErrorBody(err);
      throw new ApiError(
        typeof message === "string" && message ? message : "IMAP / SMTP access isn't available for this organisation.",
        err.status,
        err.body,
      );
    }
    throw err;
  }
}

/** Human-readable settings for `inbox mail-client`; `--json` prints the API response instead. */
export function formatMailClientSettings(settings: MailClientSettings): string {
  const inboxId = settings.inboxId;
  return [
    `Mail app settings for ${settings.username}`,
    "",
    `Username:  ${settings.username}`,
    "Password:  an API key for this inbox with mail access turned on",
    "",
    "Incoming mail (IMAP)",
    `  Server:    ${settings.imap.host}`,
    `  Port:      ${settings.imap.port}`,
    "  Security:  SSL/TLS",
    "",
    "Outgoing mail (SMTP)",
    `  Server:    ${settings.smtp.host}`,
    `  Port:      ${settings.smtp.port}`,
    "  Security:  SSL/TLS",
    "  Sign in with the same username and password.",
    "",
    "Need a password? Create a key with mail access (the token is shown once):",
    `  openmail inbox keys create --inbox-id ${inboxId} --mail-access`,
    "Or turn it on for an existing key:",
    `  openmail inbox keys update --inbox-id ${inboxId} --key-id <key_id> --mail-access true`,
    "",
  ].join("\n");
}

// `--id` is accepted as an undocumented alias so existing `inbox get|delete
// --id` invocations in installed skills keep working.
function inboxPath(parsed: ParsedArgs): string {
  const inboxId = getStringFlag(parsed.flags, "inbox-id") ?? getStringFlag(parsed.flags, "id");
  if (!inboxId) {
    throw new Error("missing --inbox-id");
  }
  return `/v1/inboxes/${encodeURIComponent(inboxId)}`;
}
