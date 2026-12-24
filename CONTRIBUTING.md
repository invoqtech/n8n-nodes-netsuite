# Contributing

## Setup

```bash
npm ci
npm test            # build, then all unit tests
npm run lint        # the n8n community node rules, strict
npm run test:coverage
```

Node.js 20.15 or later. CI uses the version in `.nvmrc` and also runs the tests on Node.js 20 and 22.

## Rules

- **No runtime dependencies.** n8n does not verify a community node that has them.
- **Existing node versions keep their behaviour.** A change that would alter the result of a saved workflow goes into a new node version. The exception is a defect that loses or damages data.
- **Each correction has a test that fails without it.**
- **A write is never sent a second time unless the result is the same.** See `getRetryDecision` and `isRepeatableUpsert` in `nodes/NetSuite/utils.ts`.
- **Nothing from a request goes into a log or an error:** no headers, no body, no query string.
- **An assumption about NetSuite is not a fact.** The unit tests use mocks. Write the assumption in `VERIFY_IN_SANDBOX.md` and add a step to `scripts/smoke-test.mjs` that checks it.

## Where things are

| File | Content |
|---|---|
| `nodes/NetSuite/NetSuite.node.ts` | The action node: records, SuiteQL, Restlets, certificates |
| `nodes/NetSuite/NetSuiteTrigger.node.ts` | The polling trigger |
| `nodes/NetSuite/utils.ts` | Query builders, watermark logic, retry rules, paging, error parsing. Pure functions where possible |
| `nodes/NetSuite/certificates.ts` | Certificate rotation (experimental) |
| `credentials/NetSuiteInvoqApi.credentials.ts` | OAuth 2.0 client credentials with a certificate |
| `scripts/smoke-test.mjs` | The test against a real NetSuite sandbox |

## End-to-end test

`test/e2e/run.sh <work directory>` installs the packed package in a real n8n and runs a workflow against a stand-in for NetSuite (`test/e2e/mock-netsuite.mjs`). It needs Node.js 24 and openssl, no account and no secrets. The first run installs n8n in the work directory (about 3 GB, some minutes).

```bash
N8N_VERSION=2.50.19 test/e2e/run.sh ~/n8n-e2e
```

## Sandbox test on your computer

Copy `.env.example` to `.env`, fill in the values of a **sandbox** account, then:

```bash
npm run smoke
```

`NS_SMOKE_WRITE=1` adds steps that create and delete test records. Never use a production account.

In GitHub the sandbox test runs only on `main`, because pull requests do not get the secrets.

## Security

Report a vulnerability as `SECURITY.md` says, not in a public issue.
