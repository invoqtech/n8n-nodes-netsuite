# Security policy

## Supported versions

Only the latest minor release of `@invoqtech/n8n-nodes-netsuite` receives
security fixes.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's
private vulnerability reporting (**Security > Report a vulnerability** on this
repository, or https://github.com/invoqtech/n8n-nodes-netsuite/security/advisories/new).
This also covers problems in this repository's GitHub Actions workflows and
release process.

Include the package version, the n8n version, and steps to reproduce. We
acknowledge reports within three working days.

## Handling credentials

- Never paste a private key, consumer key, access token or account ID into an
  issue, log excerpt or screenshot. Error messages from this package do not
  contain key material; if you find one that does, report it as a
  vulnerability.
- Give the NetSuite role mapped to the certificate only the permissions your
  workflows need (see the README).
