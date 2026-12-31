# Operator Console Testing

```bash
cd /Users/tyler/nexus/home/projects/nexus/packages/apps/nex-operator-console/app
pnpm build
node ../../../../nex/dist/entry.js package validate .
./scripts/package-release.sh
```

Frontdoor publish/install validation is tracked in:

- `docs/validation/NEX_OPERATOR_CONSOLE_PACKAGE_VALIDATION_LADDER.md`

## ML-DSA device enrollment

The normal build preserves Ed25519 identities. For a separate, reviewed canary on
a v3-capable server, build with `NEXUS_CONTROL_UI_DEVICE_ALGORITHM=ml-dsa-65 pnpm build`.
Use a dedicated HTTPS origin and a WSS endpoint. Confirm that the server requires a
signed device and that the operator can approve the new pairing. This build needs a
browser with native ML-DSA-65 and persistent IndexedDB CryptoKey support. Use a
fresh browser profile and run the lifecycle test on that browser. A skipped native
signature test leaves compatibility unverified.

The first login creates a new key and device ID. The old pairing stays intact.
Confirm the public fingerprint and algorithm on the server before revoking any old
pairing. The private key stays non-extractable in IndexedDB. Losing the profile
requires fresh enrollment. Failed signing never retries with Ed25519. To roll back,
restore the previous build and its original pairing. A client build cannot enforce a
server-wide policy or retire an older device on its own.
