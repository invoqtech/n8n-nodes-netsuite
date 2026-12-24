# Changelog

All notable changes to this project will be documented in this file.

## [1.3.0] - 2026-12-24

Version 1.2.1 was not published to npm. This release contains its corrections also: **read the 1.2.1 section of `CHANGELOG.md` before you update**, because three of them change behaviour.

### Changed
- **Errors have structure** (v2) — a failed request now stops the node with an API error that has the HTTP status, NetSuite's error codes, the field or line that NetSuite refused (`o:errorPath`), the request method and path, and how many times the request was sent. With **Continue On Fail** the item has `error`, `status`, `codes`, `paths`, `method`, `path` and `attempts`. Version 1 nodes keep `{ error }`.
- **Consumer Key is shown as text** in the credential. It is the client ID of the integration, not a secret; the private key stays hidden. This removes the last lint warning of the n8n community node rules.
- A Restlet error shows the script's error code, and no longer gets the hint about record fields for a 400 or 404.
- **Debug log** — one line for each request attempt: method, URL path, result and time. No query, headers or body.

### Internal
- **End-to-end test in a real n8n** (`test/e2e`): CI installs the packed package in n8n 2.50.19 and runs a workflow (Get, SuiteQL with a parameter, Create, a failed Update) against a local stand-in for NetSuite. It needs no secrets, so it also runs on pull requests from forks.
- CodeQL (sources and workflow files) and OpenSSF Scorecard run in CI; each release keeps a software bill of materials (CycloneDX).
- The publish workflow makes the GitHub Release from the changelog section.
- The publish workflow refuses a commit that has no successful sandbox run.
- A test fails when a parameter, resource, operation or event of a released node is removed or renamed (saved workflows would break).
- The sandbox test removes test customers that an earlier run left, and each request has a time limit.
- New `RELEASING.md` (with the rollback procedure) and `CONTRIBUTING.md`; the README has a table of NetSuite error codes.
- CI fails when test coverage is below 98% lines, 89% branches or 93% functions (the values of today, measured on Node.js 24; the target is 92% branches), and runs the tests on Node.js 20 and 22 also.

## [1.2.1] - 2026-12-23 (not published; included in 1.3.0)

A safety release from a code audit. No new functions. Changes marked (v2) apply to node version 2 only.

### Changed behaviour: read before you update
- **Create with an External ID that exists now fails** (v2) — before, it changed the existing record without a warning, and added the lines of a transaction a second time. Use **Create or Update** to change an existing record. Create makes one more request (a read of the External ID).
- **Trigger delivers a record 30 seconds after its timestamp** (v2) — see "Settle Time" below. Set **Settle Time (Seconds)** to 0 for the 1.2.0 timing.
- **Trigger Additional Filters are put in parentheses** (v2) — `a = 1 OR b = 2` now means `AND (a = 1 OR b = 2)`.

### Fixed: data loss and duplicates
- **Trigger could lose a record that NetSuite saved slowly** (v2) — NetSuite sets the timestamp when a save starts, and the record becomes visible when the save completes. A poll between the two moved the watermark past the record. A scheduled poll now reads only records whose timestamp is at least **Settle Time (Seconds)** old (default 30), measured with `CURRENT_DATE`, which a sandbox test showed is on the same clock as the record timestamps (`SYSDATE` is not). This also delivers a second edit made in the same second as the first.
- **Trigger kept its position when the record type, event or date field changed** — it then replayed old records or compared the wrong dates. It now takes a new baseline after such a change. State from earlier releases continues.
- **Trigger Additional Filters with `OR` returned old records on each poll** (v2). A record older than the watermark is now never delivered again (both versions).
- **Create or Update with lines could add the lines twice** (v2) — after a 502, 503, 504 or network error the request was sent again, and NetSuite adds lines on an update. Such a request is now sent again only when it has no lines or the sublist is in **Replace Sublists**. Create with an External ID looks for the record after such a failure and reports success when NetSuite created it.
- **A write that passed was reported as failed** (v2) — with **Return Full Record**, a failed read after the write made the item fail without the ID. The output is now `{ success, id, location, warning }`.
- **A request could be repeated when the text of an error contained a limit code** — for example a Restlet that created a record and then returned 500 with `SSS_REQUEST_LIMIT_EXCEEDED` in its message. Only the error code field counts now, and only with HTTP 429 or 400.

### Fixed: security
- **The error log could contain the access token** — the log line had the full error object, which can hold request headers and the body. It now has the message only.
- **Record Type, Target Record Type and (v1) Record ID are checked** before they go into the URL; the trigger checks the Record Type before it goes into the query. A value from workflow data or an AI tool can no longer change the request path.
- **The Account ID is checked** before it becomes a host name.

### Fixed: other
- **Requests have a timeout** (16 minutes; NetSuite ends a request after 15), and a stopped execution ends retry waits and sends nothing more.
- **Consumer Key and Certificate ID are trimmed** before use; a pasted space gave a 401.
- **Token request allows 30 seconds of clock difference** and is valid for 5 minutes, not 60.

### Not changed
- **Automatic Certificate Rotation** stays experimental and off by default. The audit found that it can lock a credential when n8n does not save the new key. Do not enable it on a production credential.

## [1.2.0] - 2026-12-23

### Fixed
- **Trigger could skip a record that was never delivered later** — the trigger read its pages by offset. A record edited or deleted while the pages were read moved the rows behind it, so one row was skipped, and the watermark then passed it. Pages now continue after the last row read (timestamp, then internal ID). Applies to both node versions; the output is the same.

- **Trigger "Record Updated" could report a new record** (v2) — NetSuite can save a new record with a modified time after its created time (seen in a sandbox: 1 second). A record now counts as updated only when the modified time is more than 5 seconds after the created time. Change the margin with **Ignore Edits Within (Seconds)**; 0 gives the 1.1.0 behaviour.
- **Certificate ID not read** (v2, experimental) — NetSuite's certificate list names the ID `certificate_id`. The node looked for other names, so rotation could not find the expiry date of the current certificate.

### Added
- **SuiteQL Query Parameters** (v2) — values for `?` placeholders in the query, written into it as literals (text, number, boolean, or a list for `IN ?`). A quote in the data can no longer change the query. A query without parameters is sent as written.

### Changed
- The sandbox smoke test prints the HTTP status and NetSuite error codes when a step fails, not the response body (`NS_SMOKE_VERBOSE=1` prints the body).

## [1.1.0] - 2026-12-09

Both nodes are now versioned. Existing nodes stay on version 1 and keep their behaviour; new nodes are version 2. Changes marked (v2) apply to version 2 only. Items that depend on NetSuite behaviour not yet checked against a live account are listed in `VERIFY_IN_SANDBOX.md`.

### Fixed
- **Create / Update / Create or Update output nothing** (v2) — NetSuite answers 204 with a `Location` header and no body. The node now outputs `{ success, id, location }`, or the full record with **Return Full Record**.
- **Create or Update URL** (v2) — uses `PUT /record/v1/{type}/eid:{value}` with the value URL-encoded. The External ID Field parameter is gone in v2.
- **JSON fields set by an expression** — `Fields` and the Restlet body accept an object as well as text; invalid JSON names the item.
- **Limits above 1000** — pages of up to 1000 rows are requested until the limit is reached (SuiteQL in both versions, Get Many in v2). (v2) Hitting the 500-page safety cap with more data left is an error unless **Allow Truncated Results** is on.
- **SuiteQL silently stopped at 100,000 rows** — NetSuite serves at most 100,000 rows of one query and then reports no more pages. (v2) The node now fails with advice instead of returning a partial result (or returns it with **Allow Truncated Results**); version 1 nodes keep their output and show a warning. Get Many uses the same check.
- **pairedItem** — every output item, including continue-on-fail errors, links back to its input item.
- **Trigger "Record Updated" missed records** (v2) — records created after one poll and edited before the next were never emitted. Updated now means modified since the last poll and after creation.
- **Trigger on transactions** (v2) — salesOrder, invoice, vendorBill and 13 other transaction types poll the SuiteQL `transaction` table by type code with `createddate`.
- **Account ID with spaces** — trimmed in URLs, the token URL and the credential test.
- **Private key in errors** — a JWT signing failure no longer echoes the start of the key.

### Added
- **Retries** — HTTP 429 and NetSuite concurrency errors are retried with `Retry-After` or exponential back-off; 502/503/504 and network errors only for requests that are safe to repeat. Record creates and Restlet POSTs are never repeated after a timeout. **Max Retries** option (v2).
- **Max Concurrent Requests** (credential, off by default) — requests to one account from this n8n instance wait their turn above the number set, instead of being rejected by NetSuite with a 60 second wait. Checked in a sandbox: 25 parallel queries, 2 rejected without the limit, none with it.
- **Idempotent create** (v2) — optional **External ID** on Create sends an upsert to `eid:{value}`, which is safe to retry.
- **Record > Transform** (v2), **Filter (q)** and **Fetch Full Records** on Get Many (v2), **Replace Sublists** and **Replace Selected Fields** on writes (v2).
- **SuiteQL Page By Column** (v2) — reads results beyond 100,000 rows: the query is ordered by a unique whole-number column such as `id` and read in passes, each starting after the last value. Checked in a sandbox: 191,696 rows in 192 requests.
- **SuiteQL Convert Types** (v2); `links` is removed from SuiteQL rows (v2).
- **Restlet script and deployment IDs as text** (v2), e.g. `customscript_x`.
- **Trigger event Record Deleted** (v2), from the SuiteQL `deletedrecord` table.
- **Certificate resource** (v2, experimental) — list and revoke the integration's certificates.
- **Automatic certificate rotation** (experimental, off by default) in the credential. See the README for when not to use it.
  - The old certificate is revoked only on a later token refresh, after the new key is confirmed stored. If the new key was not stored (key set by an expression or external secret), the credential goes back to the old certificate and rotation switches itself off.
- Offline tests of the JWT token exchange (signature verified with the public key), of every node operation with errors wrapped as n8n-core wraps them, and of version 1 trigger polling.
- `SECURITY.md`, issue templates, Dependabot, a sandbox smoke-test workflow, and a write round trip in `scripts/smoke-test.mjs` (`NS_SMOKE_WRITE=1`).

### Changed
- Error messages read NetSuite error bodies from every error shape n8n produces; 401/403 messages carry a plain setup hint and no links.
- One promotional hint remains (Restlet resource, before execution).
- Trigger (v2) no longer adds `_triggerMeta` to every item; the per-poll query is logged at debug level.
- The package no longer ships `tsconfig.tsbuildinfo` or a duplicate dark icon, and declares `engines.node`.
- The publish workflow runs strict lint, build and tests before releasing, checks the tag against `package.json`, and skips versions already on npm.

### Notes
- 1.0.0 was published manually, without npm provenance; the earlier README claim that it was signed was wrong.

## [1.0.0] - 2026-10-17

Package renamed from `n8n-nodes-netsuite-v2` to `@invoqtech/n8n-nodes-netsuite`, now maintained by InvoQ Technologies. Existing workflows must swap their nodes; see "Migrating from n8n-nodes-netsuite-v2" in the README.

### Fixed
- **Trigger time zones** — the polling trigger compared the n8n server's local clock with timestamps NetSuite evaluates in the integration user's time zone. When the two differed it either never fired or re-fired the same records on every poll. The watermark is now produced by NetSuite (`TO_CHAR`) and compared with `TO_DATE` in the same format, so the server clock is no longer used.
- **Trigger duplicates** — records stamped on the watermark second are remembered by ID and not emitted twice.
- **Trigger paging** — trigger queries now `ORDER BY` the watched date and `id`, so offset pages cannot overlap or skip rows.

### Changed
- **Faster setup** — the credential test now checks one record type (`metadata-catalog?select=customer`) instead of downloading the full metadata catalog. The Record Type field is a search picker that loads the catalog only when opened, caches it per account for 6 hours, and also accepts a typed ID (for example `salesOrder`) with no request at all.
- **Authentication** — the token exchange now runs through n8n's HTTP helper instead of Node's `https` module, and the access token is stored as an expirable credential field that n8n refreshes on a 401 (required for n8n Cloud and verification).
- **Trigger baseline** — on activation the trigger starts from the newest timestamp already in NetSuite; state from 0.x is reset, not replayed. Manual tests look back from that timestamp.
- **Icons** — Oracle NetSuite logo as an SVG icon (light and dark variants).
- **Lint compliance** — node and credential names, option ordering and labels follow the current `@n8n/node-cli` linter (for example "Upsert" is now "Create or Update", Limit defaults to 50, trigger node type is `netSuiteTrigger`).
- **Branding** — author, links, hints and error help now point to InvoQ Technologies (invoqtech.com).

### Added
- GitHub Actions workflows: CI (lint, build, tests) and tag-triggered publishing with npm provenance (the 1.0.0 publish itself was done manually).
- Unit tests for the trigger watermark logic (`npm test`).

## [0.3.0] - 2026-03-18

### Added
- **Polling Triggers** — New NetSuite Trigger node that monitors records for creation/modification using SuiteQL
  - Three event types: Record Created, Record Updated, Record Created or Updated
  - Dynamic record type dropdown with metadata catalog integration
  - Configurable date fields for custom records
  - Additional SuiteQL WHERE clause filters
  - Configurable manual test lookback period
  - Automatic pagination for large result sets
  - Debug metadata (`_triggerMeta`) included in trigger output
- **SuiteQL Query Templates** — Built-in templates for common queries: Active Customers, Recent Sales Orders, Open Invoices, Inventory Levels, Employee Directory, Vendor Bills
- **Contextual Hints** — In-node guidance for Restlet, SuiteQL, Create, and Trigger operations with links to SolutionLab services
- **AI Agent Support** — `usableAsTool: true` enables use in n8n AI Agent workflows
- **Codex Metadata** — Improved search discoverability with categories, subcategories, and aliases
- **Shared Utilities** — Extracted common functions to `utils.ts`: URL builders, date formatting, error parsing, record type loading

### Improved
- **Error Messages** — Contextual help for HTTP 400, 401, 403, and 404 errors with troubleshooting guidance
- **Input Validation** — Record ID and External ID validation prevents cryptic API errors
- **Pagination Safety** — Maximum iteration limits prevent infinite loops on API anomalies
- **Expanded Fallback Record Types** — 20 common record types available when metadata catalog is unavailable

## [0.2.2] - 2026-03-17

### Fixed
- README repository URLs corrected
- Homepage URL updated to solutionlabtech.com

## [0.2.1] - 2026-03-17

### Fixed
- Minor README corrections

## [0.1.0] - 2026-03-17

### Added
- Initial release
- REST Record operations: Create, Get, Get Many, Update, Upsert, Delete
- SuiteQL query execution with automatic pagination
- Restlet invocation (GET, POST, PUT, DELETE)
- OAuth 2.0 Client Credentials with Certificate (M2M/JWT/PS256) authentication
- Automatic PEM normalization for multiple key formats
- Token caching with automatic refresh
- Dynamic record type dropdown from NetSuite metadata catalog
