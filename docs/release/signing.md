# Signing standalone builds

`pnpm pack:daemon` builds the standalone suite in `release/daemon/` with
bundled Node.js and Pi. Configure signing on the build host before packaging.

| Platform | Signing |
| --- | --- |
| macOS | Defaults to ad-hoc signing. Set `WRENYARD_MAC_SIGN_IDENTITY` to use an installed signing identity. |
| Windows | Authenticode requires `signtool`, `WRENYARD_WINDOWS_CERT_SHA1` and `WRENYARD_WINDOWS_TIMESTAMP_URL`. Otherwise the build is unsigned. |
| Linux | Executables are unsigned. |

Keep private keys in the platform credential store. An ad-hoc signature checks
integrity. A trusted signing identity also lets users verify the publisher.

The [self-hosted node archive](../guides/self-hosting.md#automatic-updates-for-managed-nodes)
uses the host runtime. Its updater checks the archive against the SHA-256
digest in the HTTPS manifest.
