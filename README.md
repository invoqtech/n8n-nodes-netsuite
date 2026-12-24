# NetSuite for n8n — by InvoQ Technologies

[![npm version](https://img.shields.io/npm/v/@invoqtech/n8n-nodes-netsuite.svg)](https://www.npmjs.com/package/@invoqtech/n8n-nodes-netsuite)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)
[![n8n community node](https://img.shields.io/badge/n8n-community%20node-ff6d5a.svg)](https://docs.n8n.io/integrations/community-nodes/)

Oracle NetSuite for n8n, maintained by **[InvoQ Technologies](https://invoqtech.com/?utm_source=github&utm_medium=readme)**. It talks to the NetSuite REST API with **OAuth 2.0 Client Credentials (certificate, machine-to-machine)**: no browser login and no refresh token to renew.

**REST records · SuiteQL · RESTlets · Polling trigger · AI Agent tool**

> Moving from `n8n-nodes-netsuite-v2`? See [Migrating](#migrating).

---

## Contents

- [What's new in 1.3.0](#whats-new-in-130)
- [What's new in 1.2.0](#whats-new-in-120)
- [What's new in 1.1.0](#whats-new-in-110)
- [Installation](#installation)
- [NetSuite setup](#netsuite-setup)
- [Credential](#credential)
- [NetSuite node](#netsuite-node)
- [NetSuite Trigger](#netsuite-trigger)
- [Retries and errors](#retries-and-errors)
- [How authentication works](#how-authentication-works)
- [Certificate rotation (experimental)](#certificate-rotation-experimental)
- [Troubleshooting](#troubleshooting)
- [Migrating](#migrating)

---

## What's new in 1.3.0

A safety release (1.2.1 was not published; its corrections are here). Update if you use the trigger or write transactions.

- **Errors have structure** (v2): HTTP status, NetSuite error codes, the refused field, the request, and the number of attempts. See [Troubleshooting](#troubleshooting).

- **Trigger no longer loses a record that NetSuite saved slowly** (v2): a record is delivered when its timestamp is 30 seconds old (option **Settle Time (Seconds)**).
- **Create with an External ID that exists now fails** (v2) and changes nothing. Use **Create or Update** to change an existing record.
- **Create or Update with lines is not sent a second time** after a failure with an unknown result, unless the sublist is in **Replace Sublists**.
- **The error log no longer contains the request** (it could hold the access token).
- **Consumer Key is shown as text** in the credential. It is a client ID, not a secret.
- See the [changelog](CHANGELOG.md) for all corrections.

## What's new in 1.2.0

- **Trigger no longer skips records.** A record edited or deleted while a poll read its pages could make the trigger skip another record for good. Update if you use the trigger.
- **Record Updated (v2)** no longer reports brand-new records: the modified time must be more than 5 seconds after the created time (option **Ignore Edits Within (Seconds)**).
- **SuiteQL Query Parameters (v2):** `?` placeholders with values written as safe literals.
- Checked in a sandbox: Transform, Replace Sublists, the certificate list.

## What's new in 1.1.0

Both nodes now have a **version 2**. New nodes are created as version 2; nodes already in your workflows stay on version 1 and behave as before. To move a node to version 2, add a new NetSuite node and copy the parameters over.

| Area | Version 1 | Version 2 |
|---|---|---|
| Create / Update / Create or Update output | Nothing (NetSuite answers 204 with no body) | `{ success, id, location }`, or the full record |
| Create or Update URL | `/{type}/{field}={value}` | `/{type}/eid:{value}` (NetSuite's external ID form) |
| Record Get Many with a limit above 1000 | NetSuite error | Pages of 1000 until the limit is reached |
| More rows than the 500-page safety cap | Silently truncated | Error, unless **Allow Truncated Results** is on |
| SuiteQL result over 100,000 rows | Silently stops at 100,000 (now with a warning) | Error, or read it all with **Page By Column** |
| SuiteQL rows | Include `links` | `links` removed; optional **Convert Types** |
| Restlet Script / Deploy ID | Numbers | Text: `customscript_…` / `customdeploy_…` or numbers |
| Trigger "Record Updated" | Missed records created after one poll and edited before the next | Any record modified more than 5 seconds after it was created (1.2.0) |
| Trigger on transactions (salesOrder, invoice, …) | Queried a table named after the REST record, which SuiteQL does not have | Queries `transaction` with the right type code |
| Trigger output | `_triggerMeta` on every item | Only on the manual-test placeholder |

Also new in version 2: Record **Transform**, **External ID** on Create (safe retries), **Filter (q)** and **Fetch Full Records** on Get Many, **Replace Sublists** / **Replace Selected Fields**, trigger event **Record Deleted**, resource **Certificate**, and **Max Retries**.

Fixed in both versions: automatic retries on NetSuite concurrency limits, JSON fields filled by an expression (`{{ $json }}`), SuiteQL limits above 1000, account IDs with stray spaces, `pairedItem` on every output item, and no private-key text in signing errors.

Some NetSuite behaviour used by 1.1.0 could not be checked against a live account. [VERIFY_IN_SANDBOX.md](VERIFY_IN_SANDBOX.md) lists each item with a manual check.

---

## Installation

In n8n: **Settings > Community Nodes > Install**, enter `@invoqtech/n8n-nodes-netsuite`.

Self-hosted without the UI: run `npm install @invoqtech/n8n-nodes-netsuite` in `~/.n8n/custom`, then restart n8n.

---

## NetSuite setup

An administrator is needed for the one-time setup only; the integration itself should run under a restricted role.

1. **Integration record.** Setup > Integration > Manage Integrations > New. Enable **Client Credentials (Machine to Machine) Grant**, leave the other grants off, save, and copy the **Consumer Key**. The consumer secret is not used.
2. **Key pair and certificate.**
   ```bash
   openssl req -new -x509 -newkey rsa:4096 -nodes -sha256 -days 730 \
     -keyout private.pem -out public.pem -subj "/CN=n8n NetSuite"
   ```
   Keep `private.pem` secret and never commit it.
3. **Certificate mapping.** Setup > Integration > OAuth 2.0 Client Credentials (M2M) Setup > Create New. Choose the entity (user), the role from step 4 and the integration, upload `public.pem`, save, and copy the **Certificate ID**.
4. **Role (least privilege).** Create a dedicated role rather than using Administrator, and give it only what your workflows use:

   | Needed for | Permission |
   |---|---|
   | Everything | Setup > **Log in using OAuth 2.0 Access Tokens** |
   | Records and SuiteQL | Setup > **REST Web Services** |
   | Each record type you read or write | That record's permission (for example Lists > Customers, Transactions > Sales Order) at View, Create or Edit as needed |
   | Restlets | The role listed in the script deployment's **Audience** |
   | Certificate resource and rotation | Setup > **Manage own OAuth 2.0 Client Credentials certificates** |

   Restrict the role to the subsidiaries the integration should see.
5. **Account ID.** Setup > Company > Company Information, for example `1234567`, or `1234567_SB1` for a sandbox.

---

## Credential

**NetSuite Client Credentials (Certificate) API**

| Field | Value |
|---|---|
| Account ID | `1234567` or `1234567_SB1`. Case, `_`/`-` and surrounding spaces are normalised. |
| Consumer Key | From the integration record |
| Certificate ID | From the M2M setup page |
| Certificate Private Key (PEM) | The whole `private.pem`. Escaped `\n`, single-line and header-less keys are accepted. |

**Test** signs a JWT, exchanges it for a token and reads `metadata-catalog?select=customer`.

---

## NetSuite node

### Record

| Operation | Request | Notes |
|---|---|---|
| Create | `POST /record/v1/{type}` | With **External ID** (v2): `PUT /record/v1/{type}/eid:{value}` |
| Create or Update | `PUT /record/v1/{type}/eid:{value}` | Updates the record with that external ID, or creates it |
| Get | `GET /record/v1/{type}/{id}` | Options: Fields, Expand Sub-Resources |
| Get Many | `GET /record/v1/{type}` | Returns IDs and links only unless **Fetch Full Records** is on; **Filter (q)** such as `email START_WITH "a"` |
| Update | `PATCH /record/v1/{type}/{id}` | Only the fields you send change |
| Transform (v2) | `POST /record/v1/{type}/{id}/!transform/{target}` | For example salesOrder to itemFulfillment or invoice |
| Delete | `DELETE /record/v1/{type}/{id}` | |

Record bodies go in **Fields > JSON Fields**, as text or as an expression such as `{{ $json.salesOrder }}`.

**Writes return the ID.** NetSuite answers a write with HTTP 204 and a `Location` header. Version 2 outputs `{ "success": true, "id": "647", "location": "https://…/salesOrder/647" }`. Turn on **Return Full Record** to get the saved record instead.

**Idempotent create (recommended for transactions).** Set **External ID** on Create, for example the web shop's order number. The node then creates the record with `PUT …/eid:{value}`: if the request times out and is sent again, NetSuite finds the record created the first time instead of creating a second sales order or payment. A Create without an external ID is never retried after a timeout or 5xx.

**Sales order with lines** (record type `salesOrder`, External ID `SHOP-1001`):

```json
{
  "entity": { "id": "1234" },
  "subsidiary": { "id": "1" },
  "trandate": "2026-12-04",
  "memo": "Web order 1001",
  "item": {
    "items": [
      { "item": { "id": "56" }, "quantity": 2, "rate": 19.5 },
      { "item": { "id": "78" }, "quantity": 1 }
    ]
  }
}
```

Replace the internal IDs with ones from your account. On Update, sent lines are merged with existing ones; set **Replace Sublists** to `item` to make the request's lines the only lines.

### SuiteQL

Write a query or start from a template (active customers, open invoices, recent sales orders and vendor bills, inventory levels, employees). With **Return All**, end the query with `ORDER BY` (for example `ORDER BY t.id`) so pages cannot overlap.

**Values from workflow data.** Do not put an expression inside the query text: a quote in the data ends the string and changes the query. Write `?` in the query and add the values under **Options > Query Parameters**, in order:

```sql
SELECT id, companyname FROM customer WHERE email = ? AND id IN ?
```

Parameter 1: `{{ $json.email }}` (Text). Parameter 2: `{{ $json.ids }}` (Number; a list fills the `IN ?`). Text is quoted and its quotes are doubled, a Number must be a plain decimal number, a Boolean becomes `'T'` or `'F'`, and an empty value becomes `NULL`. A `?` inside a quoted string or a comment is left alone.

NetSuite serves at most 100,000 rows of one query. To read more, set **Options > Page By Column** to a column of the result that is a unique whole number, usually `id`. The node then orders the query by that column and reads it in passes of up to 100,000 rows. Your own `ORDER BY` is not needed in that case, and a join must still return each value of the column once.

```sql
SELECT t.id, t.tranid, t.trandate, c.companyname
FROM transaction t JOIN customer c ON t.entity = c.id
WHERE t.type = 'SalesOrd' AND t.trandate >= SYSDATE - 7
ORDER BY t.id
```

SuiteQL returns every value as text. **Convert Types** (v2) turns `T`/`F` into booleans and plain decimals into numbers; values with leading zeros, such as account numbers, stay text.

### Restlet

Choose the HTTP method, the **Script ID** and **Deploy ID**, a JSON body for POST and PUT, and extra query parameters. In version 2 the IDs can be the script IDs (`customscript_my_restlet` / `customdeploy_my_restlet`), which stay the same between sandbox and production, or the numeric IDs.

### Certificate (v2, experimental)

**Get Many** lists this integration's certificates; combine it with a Schedule trigger to alert before one expires. **Revoke** revokes one by ID and refuses the certificate the credential is using. Neither handles private keys.

---

## NetSuite Trigger

Polls with SuiteQL at the interval you set and emits new or changed records.

| Event | Fires when |
|---|---|
| Record Created | The created date is newer than the last poll |
| Record Updated | The record was modified since the last poll, more than 5 seconds after it was created (v2). NetSuite can save a new record with a modified time a second after the created time, so a margin is needed. Change it with **Options > Ignore Edits Within (Seconds)** |
| Record Created or Updated | Either |
| Record Deleted (v2) | A row for this record type appears in the `deletedrecord` table (ID, type and name only) |

- **Transactions.** In version 2, `salesOrder`, `invoice`, `vendorBill`, `purchaseOrder`, `creditMemo`, `customerPayment`, `estimate`, `journalEntry`, `itemFulfillment`, `returnAuthorization`, `transferOrder`, `expenseReport`, `deposit`, `cashSale`, `vendorPayment` and `itemReceipt` poll `FROM transaction t WHERE t.type = '<code>'` using `createddate`. Date fields you set in Options still win.
- **Custom records** with other date fields: set **Date Field (Created)** / **Date Field (Modified)**.
- **Additional Filters** adds to the WHERE clause, for example `AND t.subsidiary = 1`.
- Timestamps come from NetSuite itself, so the n8n server's time zone does not matter. Records stamped on the same second as the last poll are remembered by ID and not emitted twice.
- On activation the trigger starts from the newest record already in NetSuite; it does not replay history. A manual test looks back **Manual Test Lookback (Hours)** from that point.

---

## Retries and errors

Every request goes through one helper that:

- retries **HTTP 429** and NetSuite **concurrency limit** errors (`CONCURRENCY_LIMIT_EXCEEDED`, `REQUEST_LIMIT_EXCEEDED`) for any request, waiting for `Retry-After` when NetSuite sends it, otherwise about 1 s, 2 s, 4 s … (with jitter, at most 30 s);
  NetSuite answers the concurrency limit with `Retry-After: 60`, so each retry costs a minute. To stay under the limit instead, set **Max Concurrent Requests** on the credential: requests to that account from this n8n instance then wait their turn. It is off by default (0) and applies per n8n process, so with queue-mode workers divide the account's limit by the number of workers;
- retries **502 / 503 / 504** and network errors only when repeating is safe: Get, Get Many, SuiteQL, Create or Update, Create with External ID, Delete, Restlet GET;
- never repeats a plain Create, an Update (PATCH), a Transform or a Restlet POST/PUT/DELETE after a timeout or 5xx: the first attempt may have succeeded, and a duplicate financial transaction is worse than a failed execution.

**Max Retries** (default 4, so five attempts; 0 disables) is under Request Options on the node and in the trigger's Options. NetSuite error bodies become messages such as `INVALID_FLD: Field 'foo' does not exist`.

---

## How authentication works

The credential uses n8n's `preAuthentication` hook:

1. When the stored access token is empty, or a request returns 401, n8n calls `preAuthentication`.
2. It signs a JWT with **PS256** (header `kid` = Certificate ID; claims `iss` = Consumer Key, `scope` = `restlets`, `rest_webservices`, `aud` = token URL, one-hour expiry) and posts it to `https://{account}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token` through n8n's HTTP helper, as a `client_credentials` grant with a `jwt-bearer` client assertion.
3. n8n stores the returned access token in a hidden, expirable credential field, and `authenticate` adds `Authorization: Bearer …` to every request until the next 401.

There is no in-process token cache: the token lives in n8n's credential store.

---

## Certificate rotation (experimental)

NetSuite certificates are valid for at most two years. With **Automatic Certificate Rotation** on, the credential replaces its own certificate before it expires:

1. On a token refresh it reads the certificate's expiry from NetSuite and stores it.
2. Within **Rotate Before Expiry (Days)**, it generates a new RSA 4096 key and self-signed certificate, uploads it with the **Role ID** and **Entity ID** of the current mapping, and requests a token with the new key. Only if that works does the credential switch to the new key. The old certificate stays valid.
3. On the next token refresh, now running from the stored new key, it revokes the old certificate. If revoking fails it tries again next time; workflows are not affected.

If any step fails the credential keeps using the old key. The last outcome is shown as a hint when you run Certificate > Get Many.

**Do not enable rotation when:**

- **The credential's values come from n8n external secrets or expressions.** n8n cannot write the new key back to a secret store. The credential notices and does not revoke the old certificate, but the new one is left unused.
- **The same certificate is used by another n8n instance or environment** (production and staging, a second server, a script). The old certificate is revoked after rotation and the other user stops working.
- **You run queue mode with several workers** and cannot accept an occasional extra certificate: two workers refreshing at the same moment can each upload one, and one becomes an orphan to revoke by hand.
- **The account is a sandbox that is refreshed from production.** A refresh wipes M2M mappings; the mapping has to be set up again after each refresh anyway.

Clicking **Test** on the credential inside the renewal window can upload a certificate that is then not stored (n8n does not save test results). It is harmless but appears in the certificate list.

The certificate API's response formats could not be verified; see [VERIFY_IN_SANDBOX.md](VERIFY_IN_SANDBOX.md) (item 13) before relying on rotation.

---

## Troubleshooting

| Message | Likely cause |
|---|---|
| `JWT signing failed (PS256). No PEM header was found…` | The private key field does not hold a PEM private key |
| `Token exchange failed (HTTP 400)` | Consumer Key, Certificate ID and private key do not belong together, or the mapping is inactive |
| `Token exchange failed (HTTP 401)` | M2M grant disabled on the integration, or mapping revoked |
| `… The role mapped to this certificate is missing a permission…` (403) | Add the permission from [NetSuite setup](#netsuite-setup) |
| `Pagination stopped at the 500-page safety limit…` | Narrow the query or set a Limit, or turn on Allow Truncated Results |
| `NetSuite returned 100000 of … rows and then stopped…` | Set SuiteQL option Page By Column (for example `id`), narrow the query, or turn on Allow Truncated Results |
| `429` / `CONCURRENCY_LIMIT_EXCEEDED`, runs stall for a minute | Set **Max Concurrent Requests** on the credential just under the account's limit (Setup > Integration > Integration Governance) |
| A version 1 trigger never fires on a transaction type | Use a version 2 trigger, which polls the `transaction` table |
| `A … with external ID "…" already exists … Nothing was changed.` | Create does not change an existing record. Use **Create or Update**, or a different External ID |
| `Record Type is not valid…` | The record type has a character that is not a letter, digit or underscore. Use the REST name, for example `salesOrder` or `customrecord_my_type` |
| The trigger delivers a record about 30 seconds late | This is the **Settle Time**: it prevents the loss of records that NetSuite saves slowly. Decrease it in the trigger Options if your account has no slow saves |

### NetSuite error codes

A version 2 node shows these in the error, and gives them in `codes` with **Continue On Fail**.

| Code | HTTP | Meaning | What to do |
|---|---|---|---|
| `INVALID_LOGIN` / token exchange 400 or 401 | 400, 401 | NetSuite refused the credential | Check Account ID, Consumer Key, Certificate ID and private key. See **Setup > Users/Roles > View Login Audit Trail** in NetSuite: it gives the real reason |
| `INSUFFICIENT_PERMISSION` | 403 | The role of the integration does not have a permission | Add the permission that the message names to the role |
| `NONEXISTENT_ID` | 404 | No record with this ID or External ID | Check the ID and the record type |
| `INVALID_CONTENT`, `INVALID_FLD`, `USER_ERROR` | 400 | A field name or value is wrong, or a mandatory field is missing | See `paths` (the field or line). On OneWorld accounts, `subsidiary` is frequently the missing field |
| `INVALID_PARAMETER`, `INVALID_OFFSET` | 400, 404 | A query, limit or offset that NetSuite does not accept | For SuiteQL, test the query in NetSuite. A limit must be 1000 or less |
| `CONCURRENCY_LIMIT_EXCEEDED`, `REQUEST_LIMIT_EXCEEDED` | 429 | The account's concurrency limit | Set **Max Concurrent Requests** on the credential |
| `RCRD_HAS_BEEN_CHANGED` | 400 | A different user or script changed the record at the same time | Do the step again |

### Error output (version 2)

With **Continue On Fail**, a failed item has these fields:

| Field | Content |
|---|---|
| `error` | The message, with a hint |
| `status` | HTTP status |
| `codes` | NetSuite error codes |
| `paths` | The fields or lines that NetSuite refused |
| `method`, `path` | The request (no host, no query) |
| `attempts` | How many times the request was sent |

Set the n8n log level to `debug` to get one line for each request: method, path, result and time.

`scripts/smoke-test.mjs` checks a sandbox without n8n.

---

## Migrating

**From version 1 nodes:** existing nodes keep working unchanged. Add a new node to get version 2 and re-enter the parameters. Check downstream nodes: version 2 Create/Update/Upsert output an item, SuiteQL rows lose `links`, and trigger items lose `_triggerMeta`.

**From `n8n-nodes-netsuite-v2`:** install this package next to the old one, create a new credential with the same four values, replace each old node with a new one, activate, then uninstall the old package. A replaced trigger starts from activation and does not replay records.

---

## Professional services

InvoQ Technologies builds NetSuite integrations, SuiteScript and n8n automation, including what this connector does not do on its own:

| Need | What we build |
|---|---|
| Real-time triggers | User Event scripts that call an n8n webhook |
| Bulk create / update / delete | Restlets or Map/Reduce scripts for batch processing |
| Role, subsidiary and permission design | Least-privilege integration roles |
| Field mapping and data transformation | Integration architecture and consulting |

[Contact InvoQ](https://invoqtech.com/?utm_source=github&utm_medium=readme)

---

## Contributing

```bash
npm ci --ignore-scripts
npm run lint      # n8n-node lint, strict mode
npm run build
npm test          # node:test against dist/
```

Issues and pull requests: [github.com/invoqtech/n8n-nodes-netsuite](https://github.com/invoqtech/n8n-nodes-netsuite). Security reports: see [SECURITY.md](SECURITY.md).

## License

MIT © InvoQ Technologies Cyprus Ltd
