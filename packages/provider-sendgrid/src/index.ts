import { createPublicKey, verify, type KeyObject } from "node:crypto";
import type {
  DeliveryResult,
  Logger,
  NotificationDispatchedPayload,
  Transport,
  WebhookEvent,
} from "notifkit";

/** SendGrid's global API. EU subusers use https://api.eu.sendgrid.com. */
const DEFAULT_BASE_URL = "https://api.sendgrid.com";

/** Route the webhook is mounted at, once a verification key is configured. */
const WEBHOOK_PATH = "/webhooks/sendgrid";

const SIGNATURE_HEADER = "x-twilio-email-event-webhook-signature";
const TIMESTAMP_HEADER = "x-twilio-email-event-webhook-timestamp";

/**
 * One plain address. Anything else (a list, a display name, a line break) is
 * refused before it reaches SendGrid.
 */
const ADDRESS = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

/** Headers SendGrid refuses in `headers`: it sets them itself. */
const RESERVED_HEADERS = new Set([
  "x-sg-id",
  "x-sg-eid",
  "received",
  "dkim-signature",
  "content-type",
  "content-transfer-encoding",
  "to",
  "from",
  "subject",
  "reply-to",
  "cc",
  "bcc",
]);

/**
 * `dropped` reasons that say SendGrid already holds the address as dead or
 * opted out, mapped to what put it there. Any other drop (a template that
 * failed to render, a message that expired) says nothing about the address.
 */
const DROPPED: Record<string, { status: WebhookEvent["status"]; hard?: true }> = {
  "Bounced Address": { status: "bounced", hard: true },
  Invalid: { status: "bounced", hard: true },
  "Unsubscribed Address": { status: "unsubscribed" },
  "Group Unsubscribe": { status: "unsubscribed" },
  "Spam Reporting Address": { status: "complained" },
};

export interface SendGridTransportOptions {
  /** A SendGrid API key with Mail Send access, sent as a bearer token. */
  apiKey: string;
  /**
   * Sender used for any template that does not name its own: a verified
   * sender, as `no-reply@example.com` or `Acme <no-reply@example.com>`. A
   * template may override it with a `from` in its content.
   */
  from: string;
  /** `https://api.sendgrid.com` by default; `https://api.eu.sendgrid.com` for EU subusers. */
  baseUrl?: string;
  /**
   * The Event Webhook's verification key (Mail Settings → Event Webhooks →
   * Security features), as the dashboard shows it. The webhook route is only
   * mounted when it is set, because an unverifiable event is an anonymous,
   * forgeable write into delivery history.
   */
  webhookPublicKey?: string;
  logger?: Logger;
  limits?: { limit: number; windowSeconds: number };
}

export class SendGridTransport implements Transport {
  readonly channel = "email" as const;
  readonly webhookPath?: string;
  readonly limits?: { limit: number; windowSeconds: number };

  private readonly sendUrl: string;
  private readonly apiKey: string;
  private readonly from: { email: string; name?: string };
  private readonly webhookKey?: KeyObject;
  private readonly logger?: Logger;

  constructor({
    apiKey,
    from,
    baseUrl = DEFAULT_BASE_URL,
    webhookPublicKey,
    logger,
    limits = { limit: 1000, windowSeconds: 10 },
  }: SendGridTransportOptions) {
    // A wrong setting fails every send the same way: fail at startup instead.
    if (!apiKey?.trim()) throw new Error("SendGrid apiKey is required");
    const sender = parseAddress(from);
    if (!sender) {
      throw new Error(
        `SendGrid from must be an address or "Name <address>", got ${JSON.stringify(from)}`,
      );
    }
    const url = new URL(baseUrl);
    if (url.protocol !== "https:") {
      throw new Error(`SendGrid baseUrl must be an https URL, got ${url.protocol}`);
    }
    if (webhookPublicKey?.trim()) {
      try {
        this.webhookKey = publicKey(webhookPublicKey);
      } catch {
        throw new Error(
          "SendGrid webhookPublicKey is not a public key: paste the verification key as the dashboard shows it",
        );
      }
      this.webhookPath = WEBHOOK_PATH;
    }

    this.sendUrl = `${url.href.replace(/\/+$/, "")}/v3/mail/send`;
    this.apiKey = apiKey.trim();
    this.from = sender;
    this.logger = logger;
    this.limits = limits;
  }

  async send(task: NotificationDispatchedPayload): Promise<DeliveryResult> {
    // `destination` is optional on the contract, so a malformed task can reach
    // a transport without one.
    const to = task.destination?.trim();
    if (!to) {
      return {
        success: false,
        retryable: false,
        error: "No destination (recipient address) on task",
      };
    }
    if (!ADDRESS.test(to)) {
      // An address that can't be one is dead for every send.
      return {
        success: false,
        invalidToken: true,
        retryable: false,
        error: "Destination is not a single email address",
      };
    }

    const content = task.renderedContent.content as Record<string, unknown>;
    const text = firstText(content["text"], content["body"]);
    const html = firstText(content["htmlBody"], content["html"]);
    if (!text && !html) {
      return { success: false, retryable: false, error: "No message body on task" };
    }

    // A template may carry its own sender, so one transport can serve
    // no-reply@ for receipts and news@ for campaigns.
    const from = parseAddress(firstText(content["from"])) ?? this.from;
    const replyTo = parseAddress(firstText(content["replyTo"]));
    // The List-Unsubscribe pair the engine attaches to topic-bearing mail,
    // minus the headers SendGrid refuses to have set for it.
    const headers = Object.fromEntries(
      Object.entries(task.deliveryOptions?.headers ?? {}).filter(
        ([name]) => !RESERVED_HEADERS.has(name.toLowerCase()),
      ),
    );

    try {
      const res = await fetch(this.sendUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: to }] }],
          from,
          ...(replyTo ? { reply_to: replyTo } : {}),
          subject: firstText(content["subject"], content["title"]) ?? "Notification",
          // SendGrid wants text/plain before text/html. A text-only template
          // gets an HTML part built from its text, escaped: the text was
          // rendered unescaped, so a variable holding markup would otherwise
          // become live HTML.
          content: [
            ...(text ? [{ type: "text/plain", value: text }] : []),
            { type: "text/html", value: html ?? textToHtml(text!) },
          ],
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        }),
        // SendGrid answers the request itself. A redirect would turn the POST
        // into a GET that sends nothing.
        redirect: "manual",
        // Delivery aborts this when the send runs past its timeout. Called on
        // its own, a send gets the same timeout.
        signal:
          (task as { signal?: AbortSignal }).signal ??
          AbortSignal.timeout(task.deliveryOptions?.timeoutMs ?? 10_000),
      });
      const body = await res.text().catch(() => "");

      if (!res.ok) {
        const errors = apiErrors(body);
        const reason = errorReason(errors, body) ?? `HTTP ${res.status}`;
        // SendGrid names the field it refuses. A 400 about the recipient is
        // the address itself being wrong, not the account or the moment.
        const invalidToken =
          res.status === 400 && errors.some((e) => /^personalizations\.\d+\.to\b/.test(e.field));
        this.logger?.warn(
          { taskId: task.taskId, status: res.status, error: reason, invalidToken },
          "SendGrid send failed",
        );
        return {
          success: false,
          ...(invalidToken ? { invalidToken: true } : {}),
          ...(isPermanentStatus(res.status) ? { retryable: false } : {}),
          ...(res.status === 429 ? { throttled: true } : {}),
          error: `SendGrid error ${res.status}: ${reason}`,
        };
      }

      // SendGrid answers 202 with an empty body and the message id in a
      // header. A reply without it came from something else, so there is no
      // sign the message was accepted.
      const id = res.headers.get("x-message-id")?.trim();
      if (!id) {
        this.logger?.warn(
          { taskId: task.taskId, status: res.status },
          "SendGrid reply has no message id",
        );
        return {
          success: false,
          retryable: false,
          error: `SendGrid answered ${res.status} without an X-Message-Id, so the send is unconfirmed`,
        };
      }
      this.logger?.debug({ taskId: task.taskId, providerMessageId: id }, "SendGrid email accepted");
      return { success: true, providerMessageId: id };
    } catch (err) {
      // A network error or a timeout: worth another attempt.
      const error = err as Error;
      this.logger?.warn({ taskId: task.taskId, error: error.message }, "SendGrid send threw");
      return { success: false, error: error.message };
    }
  }

  /**
   * Signature gate for the route mounted at `webhookPath`.
   *
   * SendGrid signs the timestamp header followed by the raw body with ECDSA
   * (SHA-256) and sends the signature, base64, in another header. It is
   * checked against the verification key. Fail closed on every missing piece.
   */
  verifyWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>): boolean {
    if (!this.webhookKey) {
      this.logger?.error(
        "SendGrid webhook rejected: webhookPublicKey is not configured, cannot verify signature",
      );
      return false;
    }
    const signature = header(headers, SIGNATURE_HEADER);
    const timestamp = header(headers, TIMESTAMP_HEADER);
    if (!signature || !timestamp) {
      this.logger?.warn("SendGrid webhook rejected: missing signature headers");
      return false;
    }
    let valid = false;
    try {
      valid = verify(
        "sha256",
        Buffer.from(timestamp + rawBody),
        { key: this.webhookKey, dsaEncoding: "der" },
        Buffer.from(signature, "base64"),
      );
    } catch {
      // A signature that isn't one.
    }
    if (!valid) this.logger?.warn("SendGrid webhook signature verification failed");
    return valid;
  }

  async parseWebhook(
    _payload: unknown,
    rawBody?: string,
    headers?: Record<string, string | string[] | undefined>,
  ): Promise<WebhookEvent[]> {
    // Verify again rather than trusting the caller, and read the verified body.
    if (rawBody === undefined || !headers || !this.verifyWebhook(rawBody, headers)) return [];
    const batch = parseJson(rawBody);
    if (!Array.isArray(batch)) {
      this.logger?.warn("SendGrid webhook is not an array of events");
      return [];
    }

    const events: WebhookEvent[] = [];
    for (const entry of batch) {
      const event = this.mapEvent(entry);
      if (event) events.push(event);
    }
    this.logger?.info(
      { received: batch.length, mapped: events.length },
      "SendGrid webhook mapped to notifkit statuses",
    );
    return events;
  }

  /** One SendGrid event as a notifkit one, or undefined for an event notifkit doesn't track. */
  private mapEvent(entry: unknown): WebhookEvent | undefined {
    if (!isRecord(entry)) return undefined;
    const name = entry["event"];
    const providerMessageId = messageId(entry["sg_message_id"]);
    if (typeof name !== "string" || !providerMessageId) return undefined;

    let status: WebhookEvent["status"];
    let bounceType: WebhookEvent["bounceType"] | undefined;
    switch (name) {
      case "bounce":
        status = "bounced";
        // Hard only when the mailbox is gone. `blocked` is the receiving
        // server refusing this message, and SendGrid's own classification
        // tells an invalid address from a reputation, content or technical
        // refusal: none of those may suppress an address that works.
        bounceType =
          entry["type"] === "bounce" &&
          (entry["bounce_classification"] === undefined ||
            entry["bounce_classification"] === "Invalid Address")
            ? "hard"
            : "soft";
        break;
      case "deferred":
        status = "bounced";
        bounceType = "soft";
        break;
      case "dropped": {
        // SendGrid did not send: the address is on one of its suppression
        // lists, or the message itself was wrong.
        const known = typeof entry["reason"] === "string" ? DROPPED[entry["reason"]] : undefined;
        status = known?.status ?? "bounced";
        if (status === "bounced") bounceType = known?.hard ? "hard" : "soft";
        break;
      }
      case "spamreport":
        status = "complained";
        break;
      case "unsubscribe":
      case "group_unsubscribe":
        status = "unsubscribed";
        break;
      case "open":
        status = "opened";
        break;
      case "click":
        status = "clicked";
        break;
      default:
        // processed, delivered…: progress the delivery log already infers.
        return undefined;
    }

    const metadata: Record<string, unknown> = { event: name };
    for (const key of ["type", "reason", "status", "bounce_classification", "response"]) {
      if (typeof entry[key] === "string" && entry[key]) metadata[key] = entry[key];
    }
    if (status === "clicked" && typeof entry["url"] === "string") metadata["url"] = entry["url"];
    if (entry["sg_machine_open"] === true) metadata["machineOpen"] = true;

    const recipient = typeof entry["email"] === "string" ? entry["email"] : undefined;
    const at = Number(entry["timestamp"]);
    return {
      providerMessageId,
      status,
      timestamp: Number.isFinite(at) && at > 0 ? new Date(at * 1000) : new Date(),
      ...(recipient ? { recipient } : {}),
      ...(bounceType ? { bounceType } : {}),
      metadata,
    };
  }
}

/**
 * The verification key as a key object. The dashboard shows it as base64 of a
 * DER public key; a PEM block is accepted too.
 */
function publicKey(value: string): KeyObject {
  const trimmed = value.trim();
  if (trimmed.includes("BEGIN PUBLIC KEY")) return createPublicKey(trimmed);
  return createPublicKey({ key: Buffer.from(trimmed, "base64"), format: "der", type: "spki" });
}

/**
 * The id a send returned (`X-Message-Id`), from an event's `sg_message_id`,
 * which is that id followed by the server that handled the message
 * (`<id>.recvd-…` or `<id>.filter…`).
 */
function messageId(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\.(?:recvd|filter)[^.]*\..*$/, "");
}

/** `{ email, name }` from `address` or `Name <address>`; undefined if it is neither. */
function parseAddress(value: string | undefined): { email: string; name?: string } | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  const named = /^(.*)<([^<>]+)>$/.exec(trimmed);
  const email = (named ? named[2]! : trimmed).trim();
  if (!ADDRESS.test(email)) return undefined;
  const name = named?.[1]?.trim().replace(/^"(.*)"$/, "$1");
  return name ? { email, name } : { email };
}

function header(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return (Array.isArray(value) ? value[0] : value)?.trim();
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first argument that is a non-blank string. */
function firstText(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function textToHtml(text: string): string {
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
  return `<p>${escaped.replace(/\r?\n/g, "<br>")}</p>`;
}

/**
 * Whether a refusal with this HTTP status is final. A 4xx says the request
 * itself is wrong, so sending it again cannot succeed; 408 and 429 are the
 * exceptions (the request was fine, the moment was not), as is every 5xx. A
 * 3xx is final too: the redirect was not followed, and would not be next time.
 */
function isPermanentStatus(status: number): boolean {
  return status >= 300 && status < 500 && status !== 408 && status !== 429;
}

/** SendGrid's `errors` list (`[{ message, field }]`), empty for any other body. */
function apiErrors(body: string): { message: string; field: string }[] {
  const data = parseJson(body);
  const errors = isRecord(data) ? data["errors"] : undefined;
  if (!Array.isArray(errors)) return [];
  return errors.filter(isRecord).map((e) => ({
    message: typeof e["message"] === "string" ? e["message"] : "",
    field: typeof e["field"] === "string" ? e["field"] : "",
  }));
}

/** The errors as one line, or a body that isn't SendGrid's JSON cut to 200 characters. */
function errorReason(
  errors: { message: string; field: string }[],
  body: string,
): string | undefined {
  const messages = errors
    .filter((e) => e.message)
    .map((e) => (e.field ? `${e.message} (${e.field})` : e.message));
  if (messages.length) return messages.join("; ");
  if (errors.length || parseJson(body) !== undefined) return undefined;
  const trimmed = body.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
