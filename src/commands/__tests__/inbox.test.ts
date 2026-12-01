import { describe, expect, it } from "vitest";
import { parseArgs } from "../../lib/args";
import { ApiError, type OpenMailHttpClient } from "../../lib/http";
import { formatMailClientSettings, runInboxCommand } from "../inbox";

type Call = { method: string; path: string; body?: unknown; query?: unknown };

function fakeClient(error?: ApiError) {
  const calls: Call[] = [];
  const client = {
    async post(path: string, body?: unknown) {
      calls.push({ method: "POST", path, body });
      if (error) throw error;
      return {};
    },
    async get(path: string, query?: unknown) {
      calls.push({ method: "GET", path, query });
      if (error) throw error;
      return {};
    },
    async delete(path: string) {
      calls.push({ method: "DELETE", path });
      if (error) throw error;
      return { ok: true };
    },
    async patch(path: string, body?: unknown) {
      calls.push({ method: "PATCH", path, body });
      if (error) throw error;
      return {};
    },
  } as unknown as OpenMailHttpClient;
  return { client, calls };
}

const unavailable = () =>
  new ApiError("OpenMail API error (403)", 403, {
    error: "mail_client_access_unavailable",
    message: "IMAP / SMTP access isn't available for this organisation.",
  });

describe("inbox create", () => {
  it("forwards only the flags that were given", async () => {
    const { client, calls } = fakeClient();
    await runInboxCommand(
      client,
      parseArgs([
        "inbox",
        "create",
        "--mailbox-name",
        "bob",
        "--domain",
        "mail.example.com",
        "--pod-id",
        "pod_1",
      ]),
    );
    expect(calls[0]).toEqual({
      method: "POST",
      path: "/v1/inboxes",
      body: { mailboxName: "bob", domain: "mail.example.com", podId: "pod_1" },
    });
  });

  it("sends an empty body when no flags are given", async () => {
    const { client, calls } = fakeClient();
    await runInboxCommand(client, parseArgs(["inbox", "create"]));
    expect(calls[0]).toEqual({ method: "POST", path: "/v1/inboxes", body: {} });
  });
});

describe("inbox list", () => {
  it("passes --pod-id through as a query filter", async () => {
    const { client, calls } = fakeClient();
    await runInboxCommand(client, parseArgs(["inbox", "list", "--pod-id", "pod_1", "--limit", "5"]));
    expect(calls[0]).toEqual({
      method: "GET",
      path: "/v1/inboxes",
      query: { limit: 5, offset: undefined, podId: "pod_1" },
    });
  });
});

describe("inbox get/delete", () => {
  it("uses --inbox-id", async () => {
    const { client, calls } = fakeClient();
    await runInboxCommand(client, parseArgs(["inbox", "get", "--inbox-id", "inb_1"]));
    await runInboxCommand(client, parseArgs(["inbox", "delete", "--inbox-id", "inb_1"]));
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ["GET", "/v1/inboxes/inb_1"],
      ["DELETE", "/v1/inboxes/inb_1"],
    ]);
  });

  it("still accepts the legacy --id alias", async () => {
    const { client, calls } = fakeClient();
    await runInboxCommand(client, parseArgs(["inbox", "get", "--id", "inb_1"]));
    expect(calls[0].path).toBe("/v1/inboxes/inb_1");
  });

  it("errors without an inbox id", async () => {
    const { client } = fakeClient();
    await expect(runInboxCommand(client, parseArgs(["inbox", "get"]))).rejects.toThrow(
      "missing --inbox-id",
    );
  });
});

describe("inbox update / webhook", () => {
  it("patches display name and webhook url, posts rotate/test", async () => {
    const { client, calls } = fakeClient();
    const run = (argv: string[]) => runInboxCommand(client, parseArgs(argv));
    await run(["inbox", "update", "--inbox-id", "inb_1", "--display-name", "Bot"]);
    await run(["inbox", "webhook", "set", "--inbox-id", "inb_1", "--url", "https://x.io/h"]);
    await run(["inbox", "webhook", "clear", "--inbox-id", "inb_1"]);
    await run(["inbox", "webhook", "rotate-secret", "--inbox-id", "inb_1"]);
    await run(["inbox", "webhook", "test", "--inbox-id", "inb_1"]);
    expect(calls).toEqual([
      { method: "PATCH", path: "/v1/inboxes/inb_1", body: { displayName: "Bot" } },
      { method: "PATCH", path: "/v1/inboxes/inb_1", body: { webhookUrl: "https://x.io/h" } },
      { method: "PATCH", path: "/v1/inboxes/inb_1", body: { webhookUrl: null } },
      { method: "POST", path: "/v1/inboxes/inb_1/webhook/rotate-secret", body: undefined },
      { method: "POST", path: "/v1/inboxes/inb_1/webhook/test", body: undefined },
    ]);
  });

  it("requires --url on webhook set", async () => {
    const { client } = fakeClient();
    await expect(
      runInboxCommand(client, parseArgs(["inbox", "webhook", "set", "--inbox-id", "inb_1"])),
    ).rejects.toThrow("missing --url");
  });
});

describe("inbox keys", () => {
  it("creates, lists and revokes keys under the inbox", async () => {
    const { client, calls } = fakeClient();
    await runInboxCommand(
      client,
      parseArgs(["inbox", "keys", "create", "--inbox-id", "inb_1", "--name", "n"]),
    );
    await runInboxCommand(client, parseArgs(["inbox", "keys", "list", "--inbox-id", "inb_1"]));
    await runInboxCommand(
      client,
      parseArgs(["inbox", "keys", "revoke", "--inbox-id", "inb_1", "--key-id", "key_9"]),
    );
    expect(calls).toEqual([
      { method: "POST", path: "/v1/inboxes/inb_1/api-keys", body: { name: "n" } },
      { method: "GET", path: "/v1/inboxes/inb_1/api-keys", query: undefined },
      { method: "DELETE", path: "/v1/inboxes/inb_1/api-keys/key_9" },
    ]);
  });

  it("requires --inbox-id and --key-id", async () => {
    const { client } = fakeClient();
    await expect(
      runInboxCommand(client, parseArgs(["inbox", "keys", "list"])),
    ).rejects.toThrow("missing --inbox-id");
    await expect(
      runInboxCommand(client, parseArgs(["inbox", "keys", "revoke", "--inbox-id", "inb_1"])),
    ).rejects.toThrow("missing --key-id");
  });
});

describe("inbox keys mail access", () => {
  it("sends mailAccess on create only when --mail-access is given", async () => {
    const { client, calls } = fakeClient();
    const run = (argv: string[]) => runInboxCommand(client, parseArgs(["inbox", "keys", "create", "--inbox-id", "inb_1", ...argv]));
    await run(["--mail-access"]);
    await run(["--mail-access", "--name", "Mail"]);
    await run(["--mail-access", "true"]);
    await run(["--mail-access=false"]);
    await run([]);
    expect(calls.map((c) => c.body)).toEqual([
      { mailAccess: true },
      { name: "Mail", mailAccess: true },
      { mailAccess: true },
      {},
      {},
    ]);
  });

  it("rejects an unclear --mail-access value on create", async () => {
    const { client, calls } = fakeClient();
    await expect(
      runInboxCommand(client, parseArgs(["inbox", "keys", "create", "--inbox-id", "inb_1", "--mail-access", "yes"])),
    ).rejects.toThrow("--mail-access");
    expect(calls).toEqual([]);
  });

  it("turns mail access on and off for an existing key", async () => {
    const { client, calls } = fakeClient();
    const run = (value: string) =>
      runInboxCommand(
        client,
        parseArgs(["inbox", "keys", "update", "--inbox-id", "inb_1", "--key-id", "key_9", "--mail-access", value]),
      );
    await run("true");
    await run("false");
    expect(calls).toEqual([
      { method: "PATCH", path: "/v1/inboxes/inb_1/api-keys/key_9", body: { mailAccess: true } },
      { method: "PATCH", path: "/v1/inboxes/inb_1/api-keys/key_9", body: { mailAccess: false } },
    ]);
  });

  it.each([
    [["--key-id", "key_9"], "nothing to update"],
    [["--key-id", "key_9", "--mail-access"], "--mail-access requires true or false"],
    [["--key-id", "key_9", "--mail-access", "off"], "--mail-access requires true or false"],
    [["--mail-access", "true"], "missing --key-id"],
  ])("rejects update %j before requesting", async (flags, message) => {
    const { client, calls } = fakeClient();
    await expect(
      runInboxCommand(client, parseArgs(["inbox", "keys", "update", "--inbox-id", "inb_1", ...flags])),
    ).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });

  it("tells the user to turn mail access off when revoke hits api_key_in_use", async () => {
    const { client } = fakeClient(
      new ApiError("OpenMail API error (409)", 409, { error: "api_key_in_use", message: "This key is used for IMAP / SMTP." }),
    );
    await expect(
      runInboxCommand(client, parseArgs(["inbox", "keys", "revoke", "--inbox-id", "inb_1", "--key-id", "key_9"])),
    ).rejects.toMatchObject({
      status: 409,
      body: { error: "api_key_in_use" },
      message: expect.stringContaining(
        "openmail inbox keys update --inbox-id inb_1 --key-id key_9 --mail-access false",
      ),
    });
  });

  it("passes other revoke errors through unchanged", async () => {
    const error = new ApiError("OpenMail API error (404)", 404, { error: "not_found", message: "nope" });
    const { client } = fakeClient(error);
    await expect(
      runInboxCommand(client, parseArgs(["inbox", "keys", "revoke", "--inbox-id", "inb_1", "--key-id", "key_9"])),
    ).rejects.toBe(error);
  });

  it("explains when the organisation has no IMAP / SMTP access", async () => {
    const run = (argv: string[]) => runInboxCommand(fakeClient(unavailable()).client, parseArgs(argv));
    for (const argv of [
      ["inbox", "keys", "create", "--inbox-id", "inb_1", "--mail-access"],
      ["inbox", "keys", "update", "--inbox-id", "inb_1", "--key-id", "key_9", "--mail-access", "true"],
      ["inbox", "mail-client", "--inbox-id", "inb_1"],
    ]) {
      await expect(run(argv)).rejects.toMatchObject({
        status: 403,
        message: "IMAP / SMTP access isn't available for this organisation.",
      });
    }
  });
});

describe("inbox mail-client", () => {
  it("gets the inbox's mail app settings", async () => {
    const { client, calls } = fakeClient();
    await runInboxCommand(client, parseArgs(["inbox", "mail-client", "--inbox-id", "inb_1"]));
    expect(calls).toEqual([{ method: "GET", path: "/v1/inboxes/inb_1/mail-client", query: undefined }]);
  });

  it("requires --inbox-id", async () => {
    const { client } = fakeClient();
    await expect(runInboxCommand(client, parseArgs(["inbox", "mail-client"]))).rejects.toThrow(
      "missing --inbox-id",
    );
  });

  it("formats the settings for a mail app", () => {
    const text = formatMailClientSettings({
      inboxId: "inb_1",
      username: "bot@example.com",
      imap: { host: "imap.openmail.sh", port: 993 },
      smtp: { host: "smtp.openmail.sh", port: 465 },
    });
    expect(text).toContain("Username:  bot@example.com");
    expect(text).toMatch(/IMAP\)\n  Server:    imap\.openmail\.sh\n  Port:      993\n  Security:  SSL\/TLS/);
    expect(text).toMatch(/SMTP\)\n  Server:    smtp\.openmail\.sh\n  Port:      465\n  Security:  SSL\/TLS/);
    expect(text).toContain("API key for this inbox with mail access");
    expect(text).toContain("openmail inbox keys create --inbox-id inb_1 --mail-access");
  });
});
