#!/usr/bin/env node

import { parseArgs } from "./lib/args";
import { version } from "../package.json";
import { formatMailClientSettings, runInboxCommand, type MailClientSettings } from "./commands/inbox";
import { runPodCommand } from "./commands/pod";
import { runDomainCommand } from "./commands/domain";
import { runPolicyCommand } from "./commands/policy";
import { runAttachmentsCommand } from "./commands/attachments";
import { runMessagesCommand } from "./commands/messages";
import { runFoldersCommand } from "./commands/folders";
import { runThreadsCommand } from "./commands/threads";
import { runDraftsCommand } from "./commands/drafts";
import { runSendCommand } from "./commands/send";
import { runScheduledCommand } from "./commands/scheduled";
import { runInitCommand } from "./commands/init";
import { ctxFromConfig, resolveGlobalConfig } from "./lib/config";
import { readCliState } from "./lib/state";
import { ApiError, OpenMailHttpClient } from "./lib/http";
import { printData, logError } from "./lib/output";
import { resolveInboxIdWithFallback } from "./lib/inbox-default";
import { runFeedbackCommand } from "./commands/feedback";
import { runUpdateCommand } from "./commands/update";
import { notifyIfUpdateAvailable } from "./lib/update-check";
import {
  REMOVED_OPENCLAW_COMMANDS,
  findLegacyBridgeService,
  legacyBridgeNotice,
  removedCommandMessage,
} from "./lib/legacy-openclaw";

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const globalConfig = resolveGlobalConfig(parsed);
  const ctx = ctxFromConfig(globalConfig);

  const command = parsed.command[0];
  if (REMOVED_OPENCLAW_COMMANDS.has(command)) {
    logError(ctx, removedCommandMessage(command), { removedIn: "0.7.0", replacement: "@openmail/openclaw" });
    process.exitCode = 1;
    return;
  }
  if (
    command === "version" ||
    command === "-v" ||
    parsed.flags.version === true ||
    parsed.flags.v === true
  ) {
    process.stdout.write(`${version}\n`);
    return;
  }
  if (!command) {
    printHelp();
    return;
  }

  if (command === "help" || command === "--help") {
    printHelp(parsed.command[1]);
    return;
  }

  if (parsed.flags.help === true || parsed.flags.h === true) {
    printHelp(command);
    return;
  }

  if (command === "update" || command === "upgrade") {
    const output = await runUpdateCommand({
      ctx,
      currentVersion: version,
    });
    const legacyBridge = findLegacyBridgeService();
    if (ctx.output === "human") {
      if (output.status === "up_to_date") {
        process.stdout.write(`Already up to date (${output.to}).\n`);
      } else {
        process.stdout.write(`Updated to ${output.to}.\n`);
      }
      if (legacyBridge) process.stderr.write(`\n${legacyBridgeNotice(legacyBridge)}\n`);
      return;
    }
    printData(ctx, { ...output, ...(legacyBridge ? { legacyBridgeService: legacyBridge } : {}) });
    return;
  }

  // Reject unknown commands before the API key gate so removed names
  // (setup, status, doctor, ws, …) surface as "unknown command" instead of
  // implying they still exist and merely need a key.
  const knownCommands = new Set([
    "init",
    "inbox",
    "pod",
    "domain",
    "policy",
    "attachments",
    "send",
    "drafts",
    "scheduled",
    "messages",
    "folders",
    "threads",
    "feedback",
  ]);
  if (!knownCommands.has(command)) {
    throw new Error(`unknown command: ${command}`);
  }

  const apiKey =
    globalConfig.apiKey ??
    (await readCliState(globalConfig.statePath)).savedApiKey;
  if (!apiKey) {
    throw new Error("missing API key (set --api-key or OPENMAIL_API_KEY)");
  }
  const client = new OpenMailHttpClient({
    baseUrl: globalConfig.baseUrl,
    apiKey,
  });

  let output: unknown;
  if (command === "init") {
    output = await runInitCommand({
      client,
      parsed,
      apiKey,
      statePath: globalConfig.statePath,
      ctx,
    });
  } else if (command === "inbox") {
    output = await runInboxCommand(client, parsed);
  } else if (command === "pod") {
    output = await runPodCommand(client, parsed);
  } else if (command === "domain") {
    output = await runDomainCommand(client, parsed);
  } else if (command === "policy") {
    output = await runPolicyCommand(client, parsed);
  } else if (command === "attachments") {
    output = await runAttachmentsCommand(client, parsed);
  } else if (command === "send") {
    const inboxId = await resolveInboxIdWithFallback({
      client,
      parsed,
      statePath: globalConfig.statePath,
      ctx,
    });
    output = await runSendCommand(client, parsed, inboxId);
  } else if (command === "drafts") {
    output = await runDraftsCommand(client, parsed);
  } else if (command === "scheduled") {
    const inboxId = await resolveInboxIdWithFallback({
      client,
      parsed,
      statePath: globalConfig.statePath,
      ctx,
    });
    output = await runScheduledCommand(client, parsed, inboxId);
  } else if (command === "folders") {
    output = await runFoldersCommand({ client, parsed, statePath: globalConfig.statePath, ctx });
  } else if (command === "messages") {
    // Only `list` and `search` are inbox-scoped; `delete` takes a message id and must not
    // trip the inbox fallback (which can prompt or fail on a fresh install).
    const action = parsed.command[1];
    const inboxId =
      action === "list" || action === "search"
        ? await resolveInboxIdWithFallback({
            client,
            parsed,
            statePath: globalConfig.statePath,
            ctx,
          })
        : undefined;
    output = await runMessagesCommand(client, parsed, inboxId);
  } else if (command === "threads") {
    const action = parsed.command[1];
    const inboxId =
      action === "list"
        ? await resolveInboxIdWithFallback({
            client,
            parsed,
            statePath: globalConfig.statePath,
            ctx,
          })
        : undefined;
    output = await runThreadsCommand(client, parsed, inboxId);
  } else if (command === "feedback") {
    output = await runFeedbackCommand(client, parsed);
  } else {
    throw new Error(`unknown command: ${command}`);
  }

  if (ctx.output === "human" && command === "inbox" && parsed.command[1] === "mail-client") {
    process.stdout.write(formatMailClientSettings(output as MailClientSettings));
  } else {
    printData(ctx, output);
  }

  // After the command's own output: a one-line nudge when a newer CLI is
  // published (cached, once-a-day registry hit, never in --json mode).
  await notifyIfUpdateAvailable(ctx, globalConfig.statePath, version);
}

main().catch((err: unknown) => {
  const parsed = parseArgs(process.argv.slice(2));
  const ctx = ctxFromConfig(resolveGlobalConfig(parsed));
  if (err instanceof ApiError) {
    logError(ctx, err.message, { status: err.status, body: err.body });
    process.exitCode = 1;
    return;
  }
  logError(ctx, err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

function printHelp(topic?: string) {
  const usage = topic ? topic.trim().toLowerCase() : "";
  const globalFlags = [
    "Global flags:",
    "  --api-key <key>    Override OPENMAIL_API_KEY",
    "  --base-url <url>   Override OPENMAIL_BASE_URL (default: https://api.openmail.sh)",
    "  --state-path <p>   Override OPENMAIL_STATE_PATH (default: ~/.openmail-cli/state.json)",
    "  --json             JSON logs/output",
    "  --verbose          Verbose logging",
    "  --help             Show help for a command",
    "",
  ];

  if (!usage) {
    process.stdout.write(
      [
        ...getAsciiLogo(),
        "",
        "openmail.sh CLI",
        "",
        "Usage:",
        "  openmail <command> [subcommand] [flags]",
        "  openmail help <command>",
        "",
        "Commands:",
        "  init       Create a new inbox and set as default",
        "  inbox      Manage inboxes, inbox API keys, and webhooks",
        "  pod        Manage pods and pod API keys",
        "  domain     Manage custom sending domains",
        "  policy     Correspondent policy: who may email an inbox, who it may email",
        "  send       Send an email, or hold it until a time with --send-at",
        "  drafts     Create, list, review, edit, send and delete saved drafts",
        "  scheduled  List, reschedule, or cancel a held send",
        "  messages   List/delete messages for an inbox",
        "  folders    Browse and manage folders, move messages and restore mail",
        "  threads    List/get/delete threads",
        "  attachments  Download or extract text from an attachment",
        "  feedback   Report a bug, friction, or feature request to the OpenMail team",
        "  update     Update the CLI to the latest version",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "init") {
    process.stdout.write(
      [
        "openmail init",
        "",
        "Usage:",
        "  init [--mailbox-name <name>] [--display-name <sender name>]",
        "",
        "Creates a new inbox and sets it as the default. Prompts interactively for mailbox name and display name when run without flags.",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "inbox") {
    process.stdout.write(
      [
        "openmail inbox",
        "",
        "Subcommands:",
        "  create [--mailbox-name <name>] [--display-name <sender name>] [--domain <domain>] [--pod-id <pod_id>]",
        "  list [--pod-id <pod_id>] [--limit <n>] [--offset <n>]",
        "  get --inbox-id <inbox_id>",
        "  update --inbox-id <inbox_id> --display-name <sender name>",
        "  delete --inbox-id <inbox_id>",
        "  keys create --inbox-id <inbox_id> [--name <name>] [--mail-access]",
        "  keys list --inbox-id <inbox_id>",
        "  keys update --inbox-id <inbox_id> --key-id <key_id> --mail-access true|false",
        "  keys revoke --inbox-id <inbox_id> --key-id <key_id>",
        "  mail-client --inbox-id <inbox_id>",
        "  webhook set --inbox-id <inbox_id> --url <url>",
        "  webhook clear --inbox-id <inbox_id>",
        "  webhook rotate-secret --inbox-id <inbox_id>",
        "  webhook test --inbox-id <inbox_id>",
        "",
        "create: --domain picks a verified custom domain for the address; --pod-id",
        "places the inbox in a pod (a pod-scoped key always creates in its own pod).",
        "",
        "keys: inbox-scoped API keys are confined to that one inbox — read, send,",
        "and look up its parent pod; nothing outside it. Needs an account-wide or",
        "pod-scoped key; inbox-scoped keys cannot mint keys. The token is shown",
        "once at creation and never retrievable again.",
        "",
        "mail apps: Apple Mail, Outlook or Thunderbird can read (IMAP) and send",
        "(SMTP) as the inbox. `mail-client` prints the servers and ports (SSL/TLS).",
        "Sign in with the inbox address and an inbox key with mail access: create",
        "one with `keys create --mail-access`, or turn it on or off for an existing",
        "key with `keys update --mail-access true|false`. Turning it off signs mail",
        "apps out at once; the key keeps working for the API. Turn it off before",
        "revoking the key.",
        "",
        "webhook: where the inbox POSTs events (new message, delivery, bounce).",
        "Set it only if you want to react in real time; otherwise poll with",
        "`threads list --is-read false`. Account-wide key only.",
        "",
        "Examples:",
        "  openmail inbox create --display-name \"Research agent\" --json",
        "  openmail inbox keys create --inbox-id inb_xxx --name research --json",
        "  openmail inbox keys create --inbox-id inb_xxx --name \"Apple Mail\" --mail-access --json",
        "  openmail inbox mail-client --inbox-id inb_xxx",
        "  openmail inbox webhook set --inbox-id inb_xxx --url https://example.com/hooks/openmail",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "pod") {
    process.stdout.write(
      [
        "openmail pod",
        "",
        "Subcommands:",
        "  create [--name <label>] [--client-id <your id>]",
        "  list [--limit <n>] [--offset <n>]",
        "  get --pod-id <pod_id>",
        "  update --pod-id <pod_id> [--name <label>] [--client-id <your id>]",
        "  delete --pod-id <pod_id>",
        "  keys create --pod-id <pod_id> [--name <name>]",
        "  keys list --pod-id <pod_id>",
        "  keys revoke --pod-id <pod_id> --key-id <key_id>",
        "",
        "A pod groups inboxes and domains. Use one pod per agent (or per tenant)",
        "and give that agent a pod-scoped key: it can create and use inboxes in",
        "its pod and nothing outside it. --client-id is your own stable id for the",
        "pod and can be used in place of the pod id everywhere. Pod management",
        "needs an account-wide key. Key tokens are shown once at creation.",
        "",
        "Examples:",
        "  openmail pod create --name research --json",
        "  openmail pod keys create --pod-id pod_xxx --name research --json",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "domain") {
    process.stdout.write(
      [
        "openmail domain",
        "",
        "Subcommands:",
        "  add --domain <mail.example.com> [--pod-id <pod_id>]",
        "  list [--limit <n>] [--offset <n>]",
        "  get --domain-id <domain_id>",
        "  verify --domain-id <domain_id>",
        "  update --domain-id <domain_id> (--pod-id <pod_id> | --all-pods)",
        "  delete --domain-id <domain_id>",
        "",
        "add returns the DNS records to publish; verify re-checks them. Once",
        "verified, create inboxes on it with `inbox create --domain`. --pod-id",
        "restricts the domain to one pod; omit it for an account-wide domain.",
        "update changes that later without touching DNS: --all-pods always works;",
        "--pod-id works while every inbox on the domain is already in that pod.",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "policy") {
    process.stdout.write(
      [
        "openmail policy",
        "",
        "Subcommands:",
        "  get [--pod-id <id> | --inbox-id <id>]",
        "  mode --direction inbound|outbound --mode none|allowlist|inherit [--pod-id | --inbox-id]",
        "  allow --value <addr|domain|*.domain> --direction inbound|outbound [--pod-id | --inbox-id]",
        "  block --value <addr|domain|*.domain> --direction inbound|outbound [--pod-id | --inbox-id]",
        "  rules remove --rule-id <rule_id> [--pod-id | --inbox-id]",
        "  audit [--action <a>] [--direction inbound|outbound] [--since <iso>] [--until <iso>] [--limit <n>] [--offset <n>]",
        "",
        "Correspondent policy controls who may email an inbox (inbound) and who",
        "it may email (outbound, enforced on To/Cc/Reply-To). Scope defaults to",
        "the account; --pod-id or --inbox-id targets one pod or inbox. Modes:",
        "  none       no filtering",
        "  allowlist  only allowed correspondents (an empty allowlist denies all)",
        "  inherit    defer to the parent scope (pod, then account)",
        "A pod-scoped key may only change its own pod and its inboxes, and cannot",
        "set `none` or add allows beyond a parent allowlist. Inbox keys cannot",
        "read or change policy.",
        "",
        "Examples:",
        "  openmail policy mode --inbox-id inb_xxx --direction inbound --mode allowlist",
        "  openmail policy allow --inbox-id inb_xxx --direction inbound --value marc@example.com",
        "  openmail policy block --direction outbound --value *.competitor.com",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "attachments") {
    process.stdout.write(
      [
        "openmail attachments",
        "",
        "Subcommands:",
        "  text --message-id <id> --attachment-id <id>",
        "  get --message-id <id> --attachment-id <id> [--out <path>]",
        "",
        "text extracts plain text from PDF, DOCX, XLSX, PPTX and images (OCR) —",
        "use this to read an attachment without parsing the file yourself.",
        "get downloads the raw file (default: the attachment's filename in cwd).",
        "Read the message's id and its attachments[].id from `threads get` or `messages list`.",
        "For an older message without attachment IDs, --filename <name> selects the first matching file.",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "send") {
    process.stdout.write(
      [
        "openmail send",
        "",
        "Usage:",
        "  send --to <email> --subject <text> --body <text> [--inbox-id <id>]  (--subject optional with --thread-id)",
        "       [--cc <email>] [--bcc <email>] [--thread-id <id>] [--no-quote]",
        "       [--idempotency-key <key>] [--reply-to <email>] [--attach <file>]",
        "       [--send-at <iso-8601>]",
        "",
        "Options:",
        "  --to <email>        Primary recipient (repeat the flag for each address)",
        "  --cc <email>        Additional recipient (repeatable for multiple people)",
        "  --bcc <email>       Blind copy, hidden from To/Cc (repeatable). For CRM",
        "                      logging addresses such as HubSpot or Salesforce.",
        "  --body <text>       Plain text or HTML (HTML is auto-detected and rendered)",
        "  --thread-id <id>    Reply in a thread; quotes the previous message by default",
        "  --no-quote          Send only your reply text (skip auto-quoted history)",
        "  --reply-to <email>  Address replies should go to. Free plan: must be the",
        "                      address of an inbox you own. Pro+: any address.",
        "  --attach <file>     Attach a file (repeatable for multiple files)",
        "  --send-at <time>   Hold the email until this ISO-8601 time (30 seconds",
        "                     to 30 days ahead). The response is the scheduled send.",
        "",
        "Examples:",
        "  openmail send --to user@example.com --subject Hi --body Hello",
        "  openmail send --to a@example.com --to b@example.com --cc c@example.com --subject Hi --body Hello",
        "  openmail send --to user@example.com --bcc crm@hubspot.example --subject Hi --body Hello",
        "  openmail send --to user@example.com --subject Hi --body \"<p>Hello</p>\"",
        "  openmail send --to user@example.com --subject Hi --body Hello --attach report.pdf",
        "  openmail send --to user@example.com --subject Hi --body Hello --attach a.pdf --attach b.png",
        "  openmail send --to user@example.com --subject Hi --body Hello --reply-to support@yourdomain.com",
        "  openmail send --to user@example.com --subject Hi --body Hello --send-at 2026-11-24T06:00:00Z",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "scheduled") {
    process.stdout.write(
      [
        "openmail scheduled",
        "",
        "Subcommands:",
        "  list [--status <list>] [--inbox-id <id>]",
        "  reschedule --send-id <id> --send-at <iso-8601> [--inbox-id <id>]",
        "  cancel --send-id <id> [--inbox-id <id>]",
        "",
        "list defaults to emails that have not gone out. --status is a comma-separated",
        "list (scheduled, failed, cancelled, sending, sent). reschedule changes the",
        "time only. cancel stops a send that has not gone out.",
        "",
        "Examples:",
        "  openmail scheduled list",
        "  openmail scheduled reschedule --send-id 9f3a1b2c-0000-4000-8000-000000000001 --send-at 2026-11-24T06:00:00Z",
        "  openmail scheduled cancel --send-id 9f3a1b2c-0000-4000-8000-000000000001",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "drafts") {
    console.log([
      "openmail drafts",
      "",
      "  create --inbox-id <id> [--to <email>] [--cc <email>] [--bcc <email>] [--subject <text>]",
      "         [--body-html <html>] [--attach <file>] [--inline-image <content-id>=<file>]",
      "         [--thread-id <reply-thread>] [--source-thread-id <origin-thread>]",
      "  list [--inbox-id <id>] [--pod-id <id>] [--source-thread-id <id>] [--query <text>] [--limit <1-100>] [--offset <n>]",
      "  get --draft-id <id>",
      "  edit --draft-id <id> --updated-at <current updatedAt> [--inbox-id <owning-inbox>]",
      "       [--to <email> | --clear-to] [--cc <email> | --clear-cc] [--bcc <email> | --clear-bcc]",
      "       [--subject <text>] [--body-html <html>]",
      "  send --draft-id <id> --updated-at <reviewed updatedAt> [--inbox-id <owning-inbox>] [--send-at <iso-8601>]",
      "  delete --draft-id <id> --updated-at <reviewed updatedAt> [--inbox-id <owning-inbox>]",
      "",
      "Create requires only the sending inbox. Use --thread-id for a reply, or --source-thread-id alone for a forward.",
      "Repeat --to for each primary recipient. Editing --to replaces the full list.",
      "--cc, --bcc, --attach and --inline-image are repeatable. Use cid:inline-<UUID>@openmail in HTML for each inline upload.",
      "List searches all accessible inboxes by default. Send always uses the saved inbox.",
      "An optional --inbox-id on edit, send or delete checks the owner. All actions accept --json.",
      "Create and edit accept only --body-html for body content; the API generates plain text. Edit never sends.",
      "Get the current updatedAt before editing. A stale edit returns 409; reconcile changes before trying again.",
      "Review with get before sending. Pass its exact updatedAt; changed versions return 409.",
      "Sending uses stored recipients/content, removes the draft on success and retains it on failure.",
      "Delete permanently discards the draft and its files without sending. Stale versions and active sends block deletion.",
    ].join("\n"));
    return;
  }

  if (usage === "folders") {
    process.stdout.write(
      [
        "openmail folders",
        "",
        "  list [--inbox-id <id>]",
        "  create --name <name>",
        "  rename --folder-id <id> --name <name>",
        "  delete --folder-id <id>",
        "  move --message-id <id> --folder-id <id>",
        "  restore --message-id <id>",
        "  messages --folder-id <id> [--inbox-id <id>] [--limit <1-100>] [--offset <n>]",
        "",
        "List standard and custom folders in the selected inbox. Pass a numeric ID",
        "from that list to messages to read up to 50 items by default, newest first.",
        "In Drafts, kind identifies each item as a message or an editable draft.",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "messages") {
    process.stdout.write(
      [
        "openmail messages",
        "",
        "Subcommands:",
        "  list [--inbox-id <id>] [--direction inbound|outbound] [--query <words>] [--limit <n>] [--offset <n>]",
        "  search --query <words> [--inbox-id <id>] [--direction inbound|outbound] [--limit <n>] [--offset <n>]",
        "                               Messages holding every word in the subject, body, sender or To address",
        "  delete --message-id <id>     Delete a message (account or pod key)",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "threads") {
    process.stdout.write(
      [
        "openmail threads",
        "",
        "Subcommands:",
        "  list [--inbox-id <id>] [--is-read true|false] [--limit <n>] [--offset <n>]",
        "  get --thread-id <id> [--limit <1-100>] [--before <message-id>]",
        "    Get the newest 50 messages by default, oldest first within the page.",
        "    When hasMore is true, pass data[0].id as --before for older messages.",
        "  read --thread-id <id>        Mark a thread as read",
        "  unread --thread-id <id>      Mark a thread as unread",
        "  delete --thread-id <id>      Move a thread to Trash (account or pod key)",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "feedback") {
    process.stdout.write(
      [
        "openmail feedback",
        "",
        "Usage:",
        "  feedback --type bug|friction|feature_request --message <text>",
        "           [--endpoint <api path>] [--error-code <code>] [--request-id <id>]",
        "",
        "Reports a problem or suggestion about OpenMail itself directly to the",
        "OpenMail team. Use it when an API call fails unexpectedly, a response",
        "looks wrong, or something would make the service work better for you.",
        "",
        "Types:",
        "  bug              Something broken or a response that looks wrong",
        "  friction         Works, but confusing or harder than it should be",
        "  feature_request  A capability OpenMail lacks",
        "",
        "Examples:",
        "  openmail feedback --type bug --message \"send returned 500 for a plain text email\" --endpoint /v1/inboxes/{id}/send --error-code internal_error",
        "  openmail feedback --type feature_request --message \"let me filter threads by label\"",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  if (usage === "update" || usage === "upgrade") {
    process.stdout.write(
      [
        "openmail update",
        "",
        "Usage:",
        "  update",
        "",
        "Updates the globally installed @openmail/cli to the latest published",
        "version (npm install -g). `upgrade` is an alias.",
        "",
        "A one-line notice is printed after any command when a newer version",
        "is available (checked against the npm registry at most once per day).",
        "",
        ...globalFlags,
      ].join("\n"),
    );
    return;
  }

  process.stdout.write(`Unknown help topic: ${usage}\n`);
  process.stdout.write("Run `openmail help` to list available commands.\n");
}

function getAsciiLogo(): string[] {
  return [
    " ██████╗ ██████╗ ███████╗███╗   ██╗███╗   ███╗ █████╗ ██╗██╗     ",
    "██╔═══██╗██╔══██╗██╔════╝████╗  ██║████╗ ████║██╔══██╗██║██║     ",
    "██║   ██║██████╔╝█████╗  ██╔██╗ ██║██╔████╔██║███████║██║██║     ",
    "██║   ██║██╔═══╝ ██╔══╝  ██║╚██╗██║██║╚██╔╝██║██╔══██║██║██║     ",
    "╚██████╔╝██║     ███████╗██║ ╚████║██║ ╚═╝ ██║██║  ██║██║███████╗",
    " ╚═════╝ ╚═╝     ╚══════╝╚═╝  ╚═══╝╚═╝     ╚═╝╚═╝  ╚═╝╚═╝╚══════╝",
  ];
}
