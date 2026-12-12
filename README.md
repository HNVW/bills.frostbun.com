# Shared Bills

Split bills and settle up with friends. One Cloudflare Worker (D1 + R2) serving a static SPA from `public/`.
Installable as a PWA; bills involving you arrive as Web Push notifications.

The UI is Vietnamese by default with an English switch, and ships eight colour schemes — four light (paper, newsprint,
moss, porcelain) and four dark (midnight, ink, plum, forest) — chosen in the settings dialog (gear in the nav, or `?`).
Both live in `localStorage` and are applied by an inline script before first paint, so neither flashes.
Copy lives in `public/i18n.js` (flat dotted keys, `{param}` interpolation); a missing Vietnamese key falls back to
English rather than showing a raw key. Fonts are self-hosted (`public/fonts/`, Public Sans variable, latin + vietnamese
subsets) so a slow CDN never swaps the face mid-render.

## Setup

`wrangler.jsonc` holds the only account-specific values: the D1 `database_id` and the `routes` pattern. Nothing else
ties the app to one account, so porting means editing those two fields; the Worker code contains no hostname or
account id.

1. Set `routes[0].pattern` to a hostname in the deploying account's zone. To deploy without a custom domain, delete
   `routes` and set `workers_dev: true`; put the Access application on the `*.workers.dev` hostname instead.
2. Create the resources **by hand, near your region**, not from CI:

   ```
   bun run db:create   # wrangler d1 create bills
   bun run r2:create   # wrangler r2 bucket create bills --location apac
   ```

   Neither command runs in GitHub Actions on purpose. `wrangler deploy` does not create them either, because
   `wrangler.jsonc` pins the id and the bucket name. A resource created by the deploy job lands in the account's default
   region, which is usually not where your users are; `--location` (R2) and the region the command runs from are only
   honoured at creation time. D1 has no placement flag at all: it is placed from where the create call is made, which is
   another reason to run it yourself.

   Put the printed `database_id` into `wrangler.jsonc`, then apply the schema:

   ```
   bun run db:migrate
   ```

   (Wrangler can auto-provision resources when a binding omits the id/bucket name, but auto-provisioned D1 bindings
   cannot be used by `d1 execute`/`d1 migrations`, so this project keeps explicit ids.)

   Push notifications additionally need, once per Worker:

   ```
   bunx wrangler secret put VAPID_PUBLIC_KEY
   bunx wrangler secret put VAPID_PRIVATE_KEY
   bunx wrangler secret put VAPID_SUBJECT   # contact URI, e.g. https://bills.frostbun.com
   ```

   `VAPID_SUBJECT` is the `sub` claim of the VAPID JWT (RFC 8292): a contact URI the push service can use to reach the
   operator if this server misbehaves. It is not a notification channel and nothing is emailed to it; `mailto:` and
   `https:` are both valid, an `https:` URL on your own domain being the choice that exposes no address.

   Generate a keypair with `bunx web-push generate-vapid-keys`, or the ECDSA P-256 equivalent. Without the secrets, push
   is skipped and everything else works. `VAPID_SUBJECT` has no default: unset, the Worker logs
   `push skipped: VAPID_SUBJECT is not set` and sends nothing.
3. Cloudflare Access application for `bills.frostbun.com`, policy = your friends' emails.
   Access injects `Cf-Access-Authenticated-User-Email`; the worker uses it as the user id. No passwords.
   `workers_dev` is off, so that domain is the only entry point.

## Local

```
bun install
bun run db:migrate:local
echo DEV_EMAIL=you@example.com > .dev.vars
bun run dev
```

`DEV_EMAIL` is the dev-only identity; remove the var to test the real Access headers. `bun run check` typechecks;
`bun run test` covers the money split (`src/split.test.ts`); everything else is verified by hand against `wrangler dev`.
Add the VAPID variables to `.dev.vars` to exercise push locally.

## Deploy

```
bun run deploy
```

`bun run deploy` is `wrangler deploy` (installed as a dev dependency). GitHub Actions runs the same on push to
`master`: installs deps with Bun, applies pending migrations, then deploys. It needs `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` in the org secrets. The same apply is available by hand:

```
bun run db:migrate   # wrangler d1 migrations apply bills --remote
```

## Routes

- `GET /` — your groups.
- `GET /<group-id>` — one group (assets fall back to `index.html` via `not_found_handling`).
- `GET /join/<token>` — join screen; posts the token, then redirects to the group.
- Notifications: browser Web Push (VAPID). The Notifications row in the settings dialog toggles this browser's
  subscription; adding a bill pushes to every involved member except the person who added it. Secrets
  `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` must be set on the Worker (`wrangler secret put`); with them
  absent, push is silently skipped and `POST /api/push/test` answers 409.
- `POST /api/push/test` is a one-shot self-check, offered as "Send a test notification" in the settings dialog once
  this browser is subscribed. It sends to yourself in the app's current language (`{ lang }` in the body) and reports
  whether a subscription existed. The copy is `push.testTitle`/`push.testBody` in `public/i18n.js`.
- Feedback: a browser `alert`/`confirm`/`prompt` is never used. `toast(text)` reports an outcome and
  `confirmAction({ message, okLabel, cancelLabel, danger })` asks before a destructive action; both are defined in
  `public/index.html` and styled in `public/app.css`. A toast is a `popover`, so it still paints above an open
  `<dialog>` and its scrim. Every user-visible string comes from `public/i18n.js` through `t()`; the Worker composes
  push copy through the same `translate()`, so a notification cannot drift from the UI.
- `/manifest.webmanifest`, `/sw.js`, `/icon-{192,512}.png` — installable PWA. The service worker precaches exactly
  those three and serves them cache-first. This is an installability requirement, not an offline nicety: Chrome fetches
  a manifest link without credentials, Access answers that anonymous request with a 302 to the login origin, and Chrome
  refuses to parse a cross-origin manifest — the installer then reports "No manifest detected". The precache fetch runs
  inside the worker, so it carries the session cookie and succeeds. Bump `CACHE` when the manifest or icons change; on
  activate the worker deletes other `bills-*` caches.
- The service worker does **not** cache the app: every screen needs `/api/*`, so a cached shell could only render an
  empty page. Its other fetch job is a failed navigation, which gets a self-contained "no connection" page carried as a
  string in `sw.js`. Push notifications are unaffected.
- `/img/<key>` — an entry image or a person's QR, readable by group members (QR: anyone sharing a group).

Every `/api/*` route requires the Access identity (`401` otherwise). The only difference is that `/api/join/:token`
needs no prior membership — it is how you join.

| Route | Effect |
| --- | --- |
| `GET /api/push/key` | VAPID public key for `pushManager.subscribe` |
| `POST·DELETE /api/push/subscribe` | register / drop this browser's push subscription |
| `GET /api/groups?q=&limit=&offset=` | your groups with `myBalance`, newest activity first; `q` matches the name; defaults `limit=5`. Activity is the stored `groups.updated_at` column, moved by every entry write |
| `POST /api/groups` | create a group |
| `GET /api/groups/:id` | group, members, `inviteToken` |
| `GET /api/groups/:id/view` | the group screen in one round trip: group, `inviteToken`, members, bills, payments, summary |
| `PATCH /api/groups/:id` | rename (any member) |
| `DELETE /api/groups/:id` | delete with all data (any member) |
| `PATCH /api/groups/:id/lock` | `{locked}` — freeze the settle-up plan (any member); locking is the default when omitted |
| `POST /api/groups/:id/invite` | rotate invite token (member) |
| `POST /api/groups/:id/members` | invite by email (member) |
| `DELETE /api/groups/:id/members/:email` | leave (your own email, the Leave button on your row), or remove anyone (any member) |
| `GET·POST /api/groups/:id/bills` | list / create bill |
| `PATCH·DELETE /api/groups/:id/bills/:billId` | edit / delete bill |
| `GET·POST /api/groups/:id/payments` | list / create payment |
| `PATCH·DELETE /api/groups/:id/payments/:paymentId` | edit / delete payment |
| `GET /api/groups/:id/summary` | totals, balances, settle-up transfers |
| `POST /api/groups/:id/bills/:billId/image` | upload this bill's image (one per bill) |
| `POST /api/groups/:id/payments/:paymentId/image` | upload this payment's image (one per payment) |
| `GET·PATCH /api/me` | `{email, name, qr, bank, account}`; PATCH sets the display name and the VietQR bank/account (`qr` is a URL or `null`) |
| `POST·DELETE /api/me/qr` | upload / remove your payment QR image (multipart `file`); unused when a bank account is set |
| `POST /api/join/:token` | join a group |

Limits: group and display names 1–80 and 1–60 chars, bill title 200 chars (truncated), at least one involved member,
one image per entry, 8 MB per image, `limit` capped at 50. Amounts are positive integers in đồng; the form groups
digits per locale (`100.000` in vi, `100,000` in en) and sends the bare number. A bill carries `weights`, an object of
participant email to weight (at least 1, no upper bound): a person of weight 2 pays twice the share of weight 1. Its keys
*are* the participants, in split order — there is no separate list to keep in sync. An absent map means the payer
alone at weight 1. Errors are `{error}` with `400` (invalid input),
`401` (no Access identity), `403` (not a member), `404`, or `409` (entry id already used, referenced image vanished).

## Data

- `groups(id, name, created_by, invite_token, created_at)`, `members(group_id, email, created_at)`,
  `bills(amount VND integer, paid_by, weights JSON, image)`, `payments(from, to, amount, image)`,
  `users(email, name, qr, bank, account)`, `push_subscriptions(endpoint, email, p256dh, auth)`.
- `users(email, name)` is the display name, `users.qr` the optional payment-QR key. Default is the Access identity
  name, fetched once from `/cdn-cgi/access/get-identity` (the app JWT has no name claim) and stored; an email-valued
  row is re-defaulted on the next visit. Override with `PATCH /api/me {"name"}` (the nav name). Email stays the credential.
- `users.bank` + `users.account` (VietQR bank code and account number) are what build a settle-up QR: quick pay
  renders `img.vietqr.io/image/<bank>-<account>-print.png?amount` — the amount and nothing else, no memo and no
  holder name — and offers a `dl.vietqr.io/pay?app=…` button that opens the payer's own bank app (preselected from
  their profile, switchable) with the transfer filled in. Both come from Casso's public API (`/v2/banks`,
  `/v2/android-app-deeplinks`), fetched by the client and cached in `localStorage` for a day. The bank is chosen from
  a searchable list, never typed, so no invented bank code can be stored; either field left blank clears both, since
  half a pair cannot form a code. The last bank picked is kept in `localStorage` (like `lang` and `scheme`) and the
  quick-pay picker starts on it, then on the payer's own stored bank, then on nothing; each step must be a bank that
  can actually open, so a stale or unsupported code falls through instead of being substituted for another bank.
  The payee's uploaded QR image is only a fallback in quick pay: it is shown when no account is
  stored, or when VietQR fails to render the generated code; in the profile and the member QR dialog the uploaded
  image takes precedence, and the generated code appears only while no image is set. Uploading a QR screenshot reads
  its EMVCo payload (`BarcodeDetector`, so Chrome/Android and iOS 17+) and fills the bank and account, but only while
  both are unset — a bank the person picked is a deliberate choice an old screenshot must not overwrite. A database
  created before those columns existed gets them from a later numbered migration, applied by `bun run db:migrate`.
- Log out is the Access logout endpoint: `/cdn-cgi/access/logout`.
- R2 `bills` placement is whatever the account first gave the name (the placement hint is ignored for an existing name).
- Schema lives in `migrations/`; `0001_init.sql` is idempotent and covers all tables, so applying it to a fresh or
  already-populated database is safe. Wrangler records each applied file, so a new table or column is a new numbered
  file that `db:migrate` and the deploy workflow pick up.
- Invites: each group has an `invite_token`; the members dialog shows `/<host>/join/<token>` plus Copy and Rotate.
  `POST /api/join/:token` adds the signed-in caller and returns the group (idempotent; rotating invalidates the old token).
- Membership is the whole permission model: any member can create, edit and delete any bill or payment, rename the
  group, invite or remove members (each row in the members dialog has Remove; your own row has Leave, which deletes
  only your membership and returns you to the groups list), and delete the whole group.
  There is no owner role — `created_by` is recorded for provenance only. The app is built for a trusted group of
  friends; the boundary is membership, not authorship.
- R2 layout: `qrs/<uuid>`, `bills/<group-id>/<uuid>`, `payments/<group-id>/<uuid>`. Each upload mints a fresh uuid
  (`entryKey`, `qrKey`), so a replaced picture is a new URL and can be cached `immutable`; the object it replaced is
  deleted once the row points at the new one. A key is write-once, which is the whole reason the headers can be as
  long-lived as they are.
- Image upload: `POST /api/groups/:id/bills/:billId/image` (or `.../payments/:paymentId/image`), multipart `file`,
  ≤8 MB, image/*. The Worker mints the key and returns it; the client echoes it back as `image`, and the Worker stores
  it only if it sits under that group and ends in a uuid — a client can never name another group's object. Ids are
  minted client-side so the image can be uploaded before the row exists; `POST` rejects a reused id with `409`.
- Keys carry no extension, so `serveImage` serves R2's stored `httpMetadata.contentType`. Uploads made through the
  app always set it; anything written to the bucket by another tool must set it too.
- Keys must start at the bucket root: the Worker serves `/img/<key>` where `<key>` is exactly `bills/<group>/<uuid>`,
  `payments/<group>/<uuid>` or `qrs/<uuid>`. A key under any extra prefix reads as a 404. The uuid sits where an entry
  id used to, so a key written under the earlier layout is the same shape and resolves through the same branch.
- No orphan sweep: there is no `uploads` table and no cron. Every write that moves or removes an entry names the key
  it replaces: an edit is a compare-and-swap on the `image` it read (`... AND image IS ?`) and deletes its own new
  object if it lost, a delete states the key from `DELETE ... RETURNING image`, and a group delete sweeps the
  `bills/<id>/` and `payments/<id>/` prefixes (so images uploaded for never-saved entries go too) after its rows are
  gone. The one gap a key-by-key design cannot close is an upload for a form that was never saved: nothing points at
  it until the entry exists, so only a group delete reclaims it.
- Keys written before the layout split (`<group-id>/<uuid>.<ext>`) are still served (`LEGACY_RE`).
- Personal QR: `POST /api/me/qr` stores the key in `users.qr` (`qrs/<uuid>`) and the object in R2; `DELETE` clears
  both. A QR is public — it encodes where to send money, not who sent it — so `/img/qrs/<uuid>` needs no membership
  check. Clicking a name in a group's summary opens it; the nav name opens the profile dialog, which edits the display
  name, replaces or removes the QR, and holds Log out.
- One push subscription row per browser: a row is identified by its endpoint, so enabling notifications in a
  second browser adds a second row instead of replacing the first. Re-enabling in the same browser reuses its row
  (browsers rotate the endpoint on resubscribe, which lands as a new row — the stale one is deleted on the next
  send that answers `404`/`410`).
- Dialogs focus their first field only at 620px and wider: on a phone the keyboard would open over a dialog
  nobody has read yet. Every dialog's head and footer stay pinned while its body scrolls.
- Balance display never uses a sign: a third-person verb ("owes" / "is owed", vi: "còn nợ" / "được nhận") sits
  beside an unsigned amount, coloured `--owe` / `--owed`, and |balance| < 1000 ₫ shows `settled`. Your own row is
  marked with a `bạn` / `you` chip beside the name rather than a second-person sentence, so every row scans the
  same way. The API's `myBalance` keeps the raw payer-credit sign (positive = others owe you), so the direction you
  see is the inverse of the JSON number.
- Bill cards: a 2px left edge in `--owed` when you paid, `--owe` when you are involved but did not pay, plain otherwise.
  The meta line carries the payer, the count, the per-person price (`33.334 ₫ each`) and the date.
  The card itself opens Details (a row per involved person with their weight, exact share and the `you` chip on your
  own row, images, payer); the pencil beside the description opens the editor, which also holds Delete. Payment cards
  work the same way.
- Folds: bills you are neither in nor paying for, payments between two other people, settle-up transfers that are not
  yours, and balances already settled all render inside a closed `<details>` naming their count. They stay in order,
  so opening one restores the unfiltered list.
- Quick pay: each settle-up row carries a button at its right — Pay when you are the payer, Confirm when someone owes
  you. It shows the payee's QR and the exact amount, then Done writes one payment row and repaints. The transfer is
  `from -> to` either way, so confirming has the same effect as recording it yourself. When the payee has a bank
  account stored, the code is a VietQR carrying the exact amount (nothing else), and the payer gets an "Open banking
  app" button that hands the same transfer to their own bank's app. The payee's uploaded screenshot is only used when
  no account is stored or VietQR fails to render.
- Summary: each bill adds `amount` to the payer and subtracts that person's weighted share from each participant
  (leftover đồng go one each to the heaviest weights, then declaration order, so the shares sum to the amount);
  payments shift balances; greedy min-cash-flow produces the transfer list. Each balance row also shows `spent`: the sum
  of that person's shares across the bills they are in. It is what they consumed, not what they handed over — the payer
  covers the whole bill.
- Lock: any member can lock a group. Locking stores the settle-up table it computed at that moment in
  `groups.settle_plan` and sets `locked_at`; the view then returns that plan with payments made *after* the freeze
  drawn down against it — a row shrinks as it is paid and disappears when it is done, while the other rows keep their
  payer, payee and amount. Only post-lock payments count, because the plan was computed from balances that already
  included every earlier one; counting them again cancels each row twice, so a pre-paid pair loses its row entirely.
  The greedy min-cash-flow reshuffles counterparties whenever one balance crosses another, so without the freeze a
  single payment can rewrite who owes whom. While locked, bills and payments cannot be created, edited or deleted
  (`409`), and the only accepted payment is one matching a frozen row for no more than that row still owes; quick pay
  from the table is therefore the only write. Unlocking clears the plan and recomputes live. Balances always stay
  live, so money that moved still shows as moved.
- Weights: the bill form shows a stepper (− / + by one, minimum 1, no maximum) per member beside its checkbox, disabled when
  the member is unchecked. `bills.weights` is the only stored list of involved people; `participants` in the API
  response is derived from its keys, so a bill with no participants and a bill with an empty weights map are the same
  rejected state. `shares` (email → đồng) is computed by the Worker from `weights` so the card, the details dialog and
  the summary all show the same split.
