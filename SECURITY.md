# Security policy

[Report a vulnerability privately](https://github.com/wrenyard/wrenyard/security/advisories/new).
Include the affected version or commit, platform, steps to reproduce and
impact. Remove credentials, personal paths and private data from examples
and logs. Keep exploit details out of public issues.

## Supported versions

Security fixes target the latest Wrenyard release. Older versions have no
guaranteed backports. See [Signing](docs/release/signing.md) for the checks
available on each platform.

## Protecting a deployment

The daemon can run commands and change repositories as its operating system
user. Restrict [remote access](docs/guides/self-hosting.md#remote-access-with-cloudflare-tunnel-and-access)
to trusted users and limit connector membership and bot project access.

Keep `config.json`, tokens, signing keys and real workload data out of Git.
Rotate exposed credentials immediately, even if the file has been removed.
