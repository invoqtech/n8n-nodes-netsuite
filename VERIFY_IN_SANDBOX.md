# Verify in a NetSuite sandbox

Release 1.1.0 was built without a NetSuite account and without access to
docs.oracle.com. Everything below relies on NetSuite behaviour that was not
observed directly. Each item is isolated in code and covered by mocked unit
tests, but the mocks only encode our assumption. Run each check once in a
sandbox before relying on the feature in production, and fix the constant or
parser named in **Code** if NetSuite behaves differently.

The smoke test covers several of these automatically:

```bash
npm run build
NS_ACCOUNT_ID=1234567_SB1 NS_CONSUMER_KEY=... NS_CERT_ID=... \
NS_PRIVATE_KEY_FILE=./private.pem NS_SMOKE_WRITE=1 node scripts/smoke-test.mjs customer
```

`NS_SMOKE_WRITE=1` creates, reads, updates and deletes one customer whose
external ID starts with `n8n-smoke-`. Use a sandbox.

## Status

Checked against a NetSuite sandbox on 2026-12-09 with the smoke test, the
write round trip and the concurrency probe (runs
[48377072730](https://github.com/invoqtech/n8n-nodes-netsuite/actions/runs/48377072730) and
[48377372737](https://github.com/invoqtech/n8n-nodes-netsuite/actions/runs/48377372737)).
"Confirmed" means the smoke test observed it; everything else is still an
assumption.

| # | Item | Status |
|---|---|---|
| 1 | Write responses: 204 + `Location` ending in the internal ID, also for upsert | Confirmed for POST, PATCH and PUT, also through the node itself (Create, Get, Get Many with a filter, Update, Create or Update, Delete: [run 48381732850](https://github.com/invoqtech/n8n-nodes-netsuite/actions/runs/48381732850)). Transform: see item 9 |
| 2 | Upsert URL `eid:` creates, then updates the same record | Confirmed; external IDs with a space or `/` not run |
| 3 | Idempotent create retries | Confirmed (two PUTs, one internal ID) |
| 4 | Page size and paging | Confirmed for SuiteQL (`transaction`) and a record collection (`invoice`): limit 1000 + offset, `hasMore`, no repeated rows. Limit 1001 is rejected (`INVALID_PARAMETER`) and an offset that is not a multiple of the limit is rejected (`INVALID_OFFSET`), so the one-page-size-per-run rule is required |
| 4b | SuiteQL row cap | Confirmed: at row 100,000 NetSuite answers `hasMore: false` with `totalResults` 191,696, and offset 100,000 is rejected (HTTP 404 `INVALID_PARAMETER`). Page By Column read all 191,696 `transaction` rows, all unique ([run 48379919397](https://github.com/invoqtech/n8n-nodes-netsuite/actions/runs/48379919397)). Whether record collections have the same cap was not seen |
| 5 | Record collection filter `q` | Confirmed for `email START_WITH "a"`; whether it matches upper case was not seen |
| 6 | Transaction trigger mapping | Partly: 12 of 16 type codes seen. `CashSale`, `Estimate`, `ItemRcpt`, `TrnfrOrd` have no rows in this account |
| 7 | "Record Updated" definition (trigger v2) | Changed on 2026-12-23: a customer created through REST had a modified time 1 second after its created time ([run 51323452619](https://github.com/invoqtech/n8n-nodes-netsuite/actions/runs/51323452619)), so modified > created is not enough. The trigger now needs a margin (default 5 seconds). Smoke steps W1b and W4b check both directions. A transaction created through the UI was not checked |
| 8 | Deleted records | Confirmed for customer: `recordtypeid` = `customer`, `type` = `CUSTOMER`, and the trigger's type filter matches the row. A sales order was not deleted |
| 7b | Trigger paging | Offline: pages continue after the last row (timestamp, ID), so an edit or a delete during the read cannot skip a row. Live: smoke step 14 reads about 2,500 `transaction` rows in pages of 1,000 and compares with NetSuite's count |
| 7c | SuiteQL query parameters | Live: smoke step 13 sends injection text as a parameter and expects 0 rows |
| 9 | Transform | Confirmed through the node: a Pending Fulfillment sales order became an invoice, and the returned ID opened it ([run 51327071195](https://github.com/invoqtech/n8n-nodes-netsuite/actions/runs/51327071195)). An order that is not approved is refused by NetSuite (`USER_ERROR`). Transform to `itemFulfillment` and a transform with a body were not run |
| 10 | Sublist replace options | Confirmed through the node on a sales order: an update with one line and no option added it (3 lines); with Replace Sublists `item` the order had 1 line ([run 51326328014](https://github.com/invoqtech/n8n-nodes-netsuite/actions/runs/51326328014)). Replace Selected Fields not run |
| 11 | Concurrency errors and Retry-After | Confirmed: HTTP 429 with `o:errorCode` `CONCURRENCY_LIMIT_EXCEEDED` and `Retry-After: 60`; the node retries it. 2 of 25 parallel SuiteQL calls were rejected; with Max Concurrent Requests 3 none of the same 25 was |
| 12 | Restlet string IDs | Open (needs a deployed Restlet) |
| 13 | Certificate API | Partly: the list works with the client-credentials token and returns `algorithm`, `application`, `certificate_id`, `created`, `entity`, `revoked`, `role`, `valid_from`, `valid_until` ([run 51325536411](https://github.com/invoqtech/n8n-nodes-netsuite/actions/runs/51325536411)). The code did not read `certificate_id` before 2026-12-23. The date parser read the expiry of the credential's certificate (`valid_until` is a date without a time). Upload and revoke not run |
| 14 | preAuthentication persistence | Open |

Also confirmed: a GET for a missing record returns HTTP 404 with
`o:errorCode` `NONEXISTENT_ID`, and REST field names are camelCase
(`companyName`, `externalId`).

Consequence of item 11: NetSuite asks for a 60 second wait, so one rejected
request holds its item for a minute per retry. Set **Max Concurrent Requests**
on the credential just under the account's concurrency limit instead of
relying on retries.

---

## 1. Write responses (Create / Update / Upsert / Transform)

**Assumption.** `POST`, `PATCH` and `PUT` on `/record/v1/...` return HTTP 204,
no body, and a `Location` header whose last path segment is the internal ID.
For an upsert (`PUT .../eid:{value}`) the Location ends in the internal ID, not
in `eid:...`.
**Code.** `buildWriteResult`, `extractIdFromLocation` (utils.ts).
**Check.** Smoke test with `NS_SMOKE_WRITE=1`, steps W1 and W3: the printed id
must be numeric. If W1 prints `eid:...`, Return Full Record still works (GET by
`eid:` is used), but update the README.

## 2. Upsert URL `eid:`

**Assumption.** `PUT /record/v1/{type}/eid:{value}` creates the record if no
record has that external ID and updates it otherwise, and the value may be
URL-encoded (spaces, `/`, `:`).
**Code.** `buildUpsertPath` (utils.ts). Version 1 nodes keep the old
`{field}={value}` form.
**Check.** Smoke steps W1 (create through upsert) and W4 (second upsert with
the same external ID updates the same internal ID). Then run W1 by hand with an
external ID containing a space and a slash, e.g. `n8n smoke/1`.

## 3. Idempotent create retries

**Assumption.** Repeating the same `PUT .../eid:{value}` after a timeout cannot
create a second record.
**Code.** Record > Create with External ID (NetSuite.node.ts).
**Check.** Covered by item 2 (two PUTs, one internal ID).

## 4. Page size and paging

**Assumption.** SuiteQL (`/query/v1/suiteql`) and record collections
(`/record/v1/{type}`) accept `limit` up to 1000 and `offset`, and return
`hasMore`. The node uses one page size per run, so every offset is a multiple
of the page size (in case NetSuite requires that).
**Code.** `pageSizeFor`, `collectPages` (utils.ts).
**Check.** Record > Get Many on a type with more than 1000 records, Return All
off, Limit 1500: expect exactly 1500 items and two requests (limit 1000, offsets
0 and 1000). SuiteQL with Limit 1500: same.

## 5. Record collection filter `q`

**Assumption.** `GET /record/v1/{type}?q=...` filters the collection, e.g.
`email START_WITH "a"`.
**Code.** Get Many option "Filter (q)".
**Check.** Get Many on customer with `email START_WITH "a"`; every returned
record, read with Fetch Full Records, has an email starting with `a`.

## 6. Transaction trigger mapping

**Assumption.** SuiteQL has one `transaction` table; its creation column is
`createddate`, its modification column is `lastmodifieddate`, and `type` holds
these codes:

| REST record | `type` | REST record | `type` |
|---|---|---|---|
| salesOrder | SalesOrd | itemFulfillment | ItemShip |
| invoice | CustInvc | returnAuthorization | RtnAuth |
| vendorBill | VendBill | transferOrder | TrnfrOrd |
| purchaseOrder | PurchOrd | expenseReport | ExpRept |
| creditMemo | CustCred | deposit | Deposit |
| customerPayment | CustPymt | cashSale | CashSale |
| estimate | Estimate | vendorPayment | VendPymt |
| journalEntry | Journal | itemReceipt | ItemRcpt |

**Code.** `TRANSACTION_TYPE_CODES`, `TRANSACTION_CREATED_FIELD` (utils.ts).
**Check.** In the SuiteQL resource run
`SELECT type, COUNT(*) AS n, MAX(createddate) AS c, MAX(lastmodifieddate) AS m FROM transaction GROUP BY type`.
Every code in the table must appear (for record types the account uses) and
both date columns must be non-null.

## 7. "Record Updated" definition (trigger v2)

**Assumption.** For a record that was created and never edited,
`lastmodifieddate` equals `datecreated` (or `createddate`), so
`lastmodifieddate > datecreated` excludes it. If NetSuite stamps the
modification a second or more after creation, newly created records will also
fire "Record Updated".
**Code.** `buildTriggerQuery` (utils.ts), `typeVersion >= 2` branch.
**Check.** `SELECT COUNT(*) FROM customer WHERE lastmodifieddate > datecreated AND datecreated > SYSDATE - 1`
right after creating a customer through the UI and not editing it: expect 0.
Repeat for `transaction` with `createddate`.

## 8. Deleted records (trigger "Record Deleted")

**Assumption.** SuiteQL table `deletedrecord` with columns `deleteddate`,
`recordid`, `recordtypeid` (text matching the REST record type name, compared
case-insensitively), `type` and `name`.
**Code.** `DELETED_RECORD_TABLE`, `DELETED_RECORD_COLUMNS`,
`buildDeletedTypeFilter` (utils.ts).
**Check.** Delete a customer, then run
`SELECT * FROM deletedrecord WHERE deleteddate > SYSDATE - 1`.
Confirm the column names and what `recordtypeid` holds for a customer and for
a sales order. If transactions are recorded under a different value (for
example `transaction` with the type in `type`), change
`buildDeletedTypeFilter`.

## 9. Transform

**Assumption.** `POST /record/v1/{fromType}/{id}/!transform/{toType}` with an
optional JSON body returns 204 and a Location header for the new record.
**Code.** `buildTransformPath` (utils.ts), Record > Transform.
**Check.** Transform a pending-fulfillment sales order to `itemFulfillment`;
the output id must open the new fulfillment.

## 10. Sublist replace options

**Assumption.** Write requests accept `replace=<comma-separated sublists>` and
`replaceSelectedFields=true` as query parameters.
**Code.** `buildWriteQs` (utils.ts).
**Check.** Update a sales order with two lines, sending one line in
`item.items` with Replace Sublists `item`: the order must end with one line.
Without the option it must keep both (merge).

## 11. Concurrency errors and Retry-After

**Assumption.** When the account's concurrency limit is hit NetSuite answers
HTTP 429 and/or an error body whose `o:errorCode` contains
`CONCURRENCY_LIMIT_EXCEEDED` or `REQUEST_LIMIT_EXCEEDED`, and may send
`Retry-After`.
**Code.** `isConcurrencyError`, `getRetryDecision` (utils.ts).
**Check.** Run a workflow with 30 parallel SuiteQL calls (Split In Batches of 1
with no wait, or several executions at once) and watch the n8n log for
`retry 1 in ... ms (HTTP 429...)`. Record the status, body and headers you see.

## 12. Restlet string IDs

**Assumption.** `restlet.nl?script=customscript_x&deploy=customdeploy_x`
works the same as numeric IDs.
**Check.** Call a Restlet with its script ID and deployment ID strings.

## 13. Certificate API (resource "Certificate" and rotation)

**Assumption** (from an Oracle developer blog; shapes not seen):

- `GET  .../auth/oauth2/v1/clients/{consumerKey}/certificates` lists the
  integration's certificates and is accepted with a client-credentials token
  (`rest_webservices` scope) when the role has "Manage own OAuth 2.0 Client
  Credentials certificates".
- Each entry carries its ID under `certificateId`, `id` or `kid`, and its expiry
  under one of `validUntil`, `validTo`, `endDate`, `expirationDate`,
  `expiryDate`, `expiresAt`, `expires`, `notAfter`.
- `POST` to the same path with `{ "fileContent": "<PEM>", "role": <id>, "entity": <id> }`
  returns the new certificate ID in the body (`certificateId` / `id` / `kid`) or
  in a Location header.
- The returned ID is the `kid` to use in the JWT for the new certificate.
- `POST .../certificates/{id}/revoke` revokes; revoking an already revoked or
  unknown certificate returns 404.
- NetSuite accepts our self-signed certificate: RSA 4096,
  `sha256WithRSAEncryption` signature (not RSASSA-PSS), basicConstraints
  CA:TRUE, 720-day validity.

**Code.** `parseCertificateList`, `findCertificateExpiry`, `certificateIdOf`,
`uploadCertificate`, `revokeCertificate`, `generateKeyPairAndCertificate`
(certificates.ts).
**Check.**
1. NetSuite node, resource Certificate, Get Many. Note the exact field names.
2. In a Code node, call `generateKeyPairAndCertificate` (or run
   `node -e "console.log(require('./dist/nodes/NetSuite/certificates.js').generateKeyPairAndCertificate({commonName:'test',days:30}).certificatePem)"`)
   and upload the PEM by hand in Setup > Integration > OAuth 2.0 Client
   Credentials Setup. If NetSuite rejects it, rotation cannot work.
3. With a throwaway credential, enable rotation, set Rotate Before Expiry to a
   value larger than the remaining validity, run any NetSuite node twice with
   more than an hour between runs (or clear the access token by saving the
   credential), and confirm in NetSuite: a new certificate appears after the
   first token refresh, and the old one is revoked after the second. Run
   Certificate > Get Many to see the rotation status hint.

## 14. preAuthentication persistence (rotation prerequisite)

**Finding (verified from n8n source, not from a running instance).** n8n
stores every field returned by a credential's `preAuthentication` when a node
execution refreshes the token:

- n8n 2.49.9 (`packages/cli` `credentials-helper.js`, `preAuthentication`):
  merges the returned fields into the stored data and calls
  `updateCredentials`, except fields whose stored value is an expression
  (for example an external secret): those are not overwritten.
- n8n 1.123.4: stores `Object.assign(credentials, output)` (all resolved
  values, expressions included).

The credential test button (2.49.9 `credentials-tester.service.js`) calls
`preAuthentication` with the node's credential reference removed, so nothing
it returns is persisted. Rotation therefore only learns the certificate expiry and rotates
from real executions. Testing the credential inside the renewal window can
upload a certificate that is never stored (an orphan; the old certificate keeps
working).

**Check.** On the n8n version you run, follow item 13 step 3 and confirm the
credential's Certificate ID changed after the first refresh.

**Check (rollback guard).** On a throwaway integration, set the private key
from an expression (or an external secret), enable rotation inside the renewal
window and let two token refreshes happen. Expected: the first uploads a new
certificate; the second cannot get a token with it, falls back to the previous
Certificate ID, and switches rotation off. Workflows keep running, Certificate
> Get Many shows a "rolled back" status, and one unused certificate is left in
NetSuite to revoke by hand.

## 15. Trigger settle time uses CURRENT_DATE (1.2.1)

**Confirmed 2026-12-23 (sandbox).** SuiteQL compares date columns in the time
zone of the session (the integration user). `CURRENT_DATE`, `CURRENT_TIMESTAMP`
and `LOCALTIMESTAMP` are on that clock: a record made a moment before was not
after them and was within 2 minutes of them. `SYSDATE` is not: it showed a time
8 hours earlier, and the new record compared as "after SYSDATE". A settle limit
with `SYSDATE` would have held every record back for 8 hours.

The trigger uses `t.<date field> <= CURRENT_DATE - <seconds>/86400`.

`deletedrecord.deleteddate` is different: it is on the `SYSDATE` clock (the
table has a second column, `deleteddateusertz`, for the session's zone). A
deletion made a moment before showed 13:33:45 with `CURRENT_DATE` at 21:33:46.
The deleted event uses `t.deleteddate <= SYSDATE - <seconds>/86400` (step W6b).

**Check.** Smoke test step 15 (no record is after CURRENT_DATE) and step W1c
(a record made now is 0 to 120 seconds old on that clock; the trigger query
holds it back with a long settle time and returns it with none). Both run in
each sandbox run with writes.

## 16. Create with External ID: existence check (1.2.1)

**Assumption.** `GET /record/v1/{type}/eid:{value}?fields=id` returns 404 for an
external ID that does not exist and the internal ID for one that does.

**Confirmed 2026-12-23 (sandbox).** Smoke test steps 16 (404), W1c (internal
ID) and N5b (the node creates once, refuses the second Create, and the record
is not changed).
