# @notifkit/provider-sendgrid

[SendGrid](https://sendgrid.com) email transport for
[notifkit](https://github.com/devkitshq/notifkit), with signature-verified
event webhooks. No SDK: a send is one HTTP request.

```bash
npm install @notifkit/provider-sendgrid
```

```ts
import { NotifkitServer } from "notifkit";
import { SendGridTransport } from "@notifkit/provider-sendgrid";

const server = new NotifkitServer({
  services: ["all"],
  providers: [
    new SendGridTransport({
      apiKey: process.env.SENDGRID_API_KEY!,
      from: "Acme <no-reply@example.com>",
      webhookPublicKey: process.env.SENDGRID_WEBHOOK_PUBLIC_KEY,
    }),
  ],
});
```

## Options

| Option             | Required | Description                                                                                                                                         |
| ------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiKey`           | yes      | A SendGrid API key with Mail Send access, sent as a bearer token.                                                                                   |
| `from`             | yes      | Sender for any template without its own `from`: a verified sender, as `no-reply@example.com` or `Acme <no-reply@example.com>`.                      |
| `baseUrl`          | no       | `https://api.sendgrid.com` by default. EU subusers use `https://api.eu.sendgrid.com`.                                                               |
| `webhookPublicKey` | no       | The Event Webhook's verification key, as the dashboard shows it (Mail Settings → Event Webhooks). The webhook route is only mounted when it is set. |
| `limits`           | no       | Local send rate. Defaults to `{ limit: 1000, windowSeconds: 10 }`.                                                                                  |
| `logger`           | no       | A notifkit `Logger`.                                                                                                                                |

The key, sender, base URL and verification key are checked when the transport
is created, so a wrong one fails at startup rather than on every send.

## What is sent

One `POST {baseUrl}/v3/mail/send`:

- **to**: the contact's address. Anything other than one plain address (a list,
  a display name, a line break) is refused without a request.
- **from** and **reply_to**: the template's `from` and `replyTo`, or the
  transport's sender, as an address or `Name <address>`.
- **subject**: the template's `subject` (or `title`), `Notification` without one.
- **content**: the template's `text` (or `body`) as `text/plain`, then its
  `html` (or `htmlBody`) as `text/html`. A text-only template gets an HTML part
  built from its text, escaped.
- **headers**: the ones notifkit adds (`List-Unsubscribe` and
  `List-Unsubscribe-Post` on topic-bearing mail). Headers SendGrid sets itself
  (`Subject`, `Reply-To`, `Content-Type`…) are left out, since it refuses a
  request that names them.

SendGrid answers `202` with an empty body. The message id is in the
`X-Message-Id` header, recorded as the `providerMessageId`.

## Failed sends

- **A 400 about the recipient** (`personalizations.0.to…`), or a destination
  that isn't an address: the contact is flagged.
- **Other 4xx** (401 for the key, 403 for a sender that isn't verified, 413):
  permanent, not retried, not flagged.
- **429**: waits for capacity. **Timeouts, network errors and 5xx**: retried.
- **Redirects** are not followed, and a 2xx without an `X-Message-Id` is not a
  success.

SendGrid has no idempotency key for sends, so a retry after a timeout can send
the email twice, as with most providers.

## Webhooks

In SendGrid (Settings → Mail Settings → Event Webhooks), create a webhook for
`https://<your notifkit>/webhooks/sendgrid`, enable **signature verification**,
and pass the verification key it shows as `webhookPublicKey`.

| SendGrid event                                          | notifkit status                            |
| ------------------------------------------------------- | ------------------------------------------ |
| `bounce`, type `bounce`, an invalid address             | `bounced`, hard: the address is suppressed |
| `bounce`, type `blocked` or another classification      | `bounced`, soft: recorded only             |
| `deferred`                                              | `bounced`, soft                            |
| `dropped`, reason `Bounced Address` or `Invalid`        | `bounced`, hard                            |
| `dropped`, `Unsubscribed Address` / `Group Unsubscribe` | `unsubscribed`                             |
| `dropped`, `Spam Reporting Address`                     | `complained`                               |
| `dropped`, any other reason                             | `bounced`, soft                            |
| `spamreport`                                            | `complained`                               |
| `unsubscribe`, `group_unsubscribe`                      | `unsubscribed`                             |
| `open`, `click`                                         | `opened`, `clicked` (with the URL)         |
| `processed`, `delivered`, and others                    | ignored                                    |

Only a mailbox that is gone suppresses the address. SendGrid classifies each
bounce: `Invalid Address` is hard, while `Reputation`, `Content`, `Technical`,
`Frequency/Volume`, `Mailbox Unavailable` and `Unclassified` are refusals of
this message or this sender, and the address may still work. A bounce without a
classification is hard when its type is `bounce`.

A webhook carries a batch of events, and each is mapped on its own. An event's
`sg_message_id` is the send's `X-Message-Id` followed by the server that
handled it; the id is cut back to the `X-Message-Id`, so events find their send.

Each webhook is checked before it is read: SendGrid signs the timestamp header
and the raw body with ECDSA, and the signature must verify against the key.

Requires `notifkit` as a peer dependency. Documentation:
[notifkit.dev/docs](https://notifkit.dev/docs/). MIT licensed.
