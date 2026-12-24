# Releasing

## Versions

- **Patch** (1.2.x): corrections. A correction can change behaviour when the old behaviour lost or damaged data; the changelog says so first.
- **Minor** (1.x.0): new functions. Existing nodes keep their behaviour.
- **Major**: a change that needs action from all users.
- A change that would break saved workflows goes into a new **node version** (`version: [1, 2, ...]`), not into an existing one. `test/description.test.js` fails when a parameter of an existing node version is removed or renamed.

## Steps

1. Update `CHANGELOG.md`, the "What's new" section of `README.md`, and the version in `package.json` and `package-lock.json`. Merge to `main`.
2. Run the **NetSuite sandbox** workflow on `main` with **write** on (Actions tab). It must pass on the release commit: the publish workflow refuses a commit that has no successful sandbox run.
3. Push the tag. The tag is the version, without a "v":

   ```bash
   git fetch origin main
   git tag 1.3.0 <commit>
   git push origin 1.3.0
   ```

4. The **Publish** workflow verifies, then publishes to npm with provenance.
5. Check: `npm view @invoqtech/n8n-nodes-netsuite dist-tags`.
6. The workflow makes the GitHub Release for the tag, with the changelog section as the text. A version with a hyphen (`1.3.0-rc.1`) becomes a pre-release.

## Pre-release

Use a version such as `1.3.0-rc.1`. After publication, move `latest` back and put the pre-release on `next` (the publish workflow publishes to `latest`):

```bash
npm dist-tag add @invoqtech/n8n-nodes-netsuite@1.3.0-rc.1 next
npm dist-tag add @invoqtech/n8n-nodes-netsuite@<last stable> latest
```

## Rollback

A published version cannot be changed. To take a bad version out of use:

1. Point `latest` at the last good version. New installations get it at once:

   ```bash
   npm dist-tag add @invoqtech/n8n-nodes-netsuite@<last good> latest
   ```

2. Mark the bad version:

   ```bash
   npm deprecate @invoqtech/n8n-nodes-netsuite@<bad> "Do not use: <reason>. Use <last good> or later."
   ```

3. Correct the defect and publish a new patch version. Do not use `npm unpublish`: installations that have the version would break.

Users who installed the bad version must update or go back by hand in n8n (**Settings > Community Nodes**).
