# Security policy

## Supported versions

Security fixes go into the latest release. RelayBoss is pre-1.0, so please upgrade to the newest version before
reporting.

| Version | Supported |
| --- | --- |
| latest release | yes |
| older releases | no |

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report privately through GitHub: on the repository page open **Security → Report a vulnerability**
([private vulnerability reporting](https://github.com/alee-ibrahim/relayboss/security/advisories/new)).

Include:

- the affected version or commit;
- a description of the issue and its impact;
- steps to reproduce or a proof of concept;
- any suggested fix.

You should get an acknowledgement within a few days. We will keep you updated, agree on a disclosure date with you,
and credit you in the advisory unless you prefer otherwise.

## Scope

In scope: the RelayBoss API, workers, admin UI, MCP endpoint, the container image and the release pipeline.

Out of scope: vulnerabilities in third-party providers (Evolution API, Meta, MsgOwl, Cloudflare) themselves, and
deployments that expose internal routes (`/v1/*`, `/admin/*`, `/mcp`, `/webhooks/evolution`) to the internet against
the guidance in the [README](README.md#security-model).

## Verifying release images

Release images are signed with cosign (keyless) and carry SBOM and build provenance attestations. Each GitHub
Release shows the exact `cosign verify` and `gh attestation verify` commands for its image.
