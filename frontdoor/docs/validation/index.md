# Frontdoor Validation

This subtree contains Frontdoor-specific validation artifacts.

Use it for:

- Frontdoor ladders
- Frontdoor signoff drills
- Frontdoor rollout validation

Cross-repo validation should live under:

- `/Users/tyler/nexus/home/projects/nexus/docs/validation/`

## Offline provider checks

From `frontdoor`, run `pnpm exec vitest run src/cloud-provider.test.ts src/oidc-auth.test.ts`.
Verify that stalled status requests and polling sleeps share the Hetzner deadline.
OIDC must consume callback state once and bound token exchange, key lookup and
profile reads under one 30-second deadline. These checks use simulated providers.

## Active

- [FRONTDOOR_AWS_STANDARD_AND_COMPLIANT_LIVE_PROOF_2026-03-17.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_AWS_STANDARD_AND_COMPLIANT_LIVE_PROOF_2026-03-17.md)
- [FRONTDOOR_AWS_COMPLIANT_LIVE_PROOF_2026-03-17.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_AWS_COMPLIANT_LIVE_PROOF_2026-03-17.md)
- [FRONTDOOR_AWS_OPERATOR_ACCESS_BASELINE.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_AWS_OPERATOR_ACCESS_BASELINE.md)
- [FRONTDOOR_CONFIGURED_TENANT_RUNTIME_AUTH_PROJECTION_VALIDATION.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_CONFIGURED_TENANT_RUNTIME_AUTH_PROJECTION_VALIDATION.md)
- [FRONTDOOR_HOSTED_PACKAGE_LIVE_TESTING.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_HOSTED_PACKAGE_LIVE_TESTING.md)
- [FRONTDOOR_HOSTED_VALIDATION_ENTRYPOINT.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_HOSTED_VALIDATION_ENTRYPOINT.md)
- [FRONTDOOR_AWS_ACCOUNT_EVIDENCE_VALIDATION_2026-03-25.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_AWS_ACCOUNT_EVIDENCE_VALIDATION_2026-03-25.md)
- [FRONTDOOR_HIPAA_READINESS_VALIDATION_2026-03-19.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_HIPAA_READINESS_VALIDATION_2026-03-19.md)
- [FRONTDOOR_IAM_REVIEW_VALIDATION_2026-03-25.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_IAM_REVIEW_VALIDATION_2026-03-25.md)
- [FRONTDOOR_LOG_AUDIT_VALIDATION_2026-03-25.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_LOG_AUDIT_VALIDATION_2026-03-25.md)
- [FRONTDOOR_RESTORE_DRILL_VALIDATION_2026-03-25.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_RESTORE_DRILL_VALIDATION_2026-03-25.md)
- [FRONTDOOR_SECRET_TIGHTENING_VALIDATION_2026-03-25.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_SECRET_TIGHTENING_VALIDATION_2026-03-25.md)
- [FRONTDOOR_SERVER_ADAPTER_INSTALL_VALIDATION.md](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/FRONTDOOR_SERVER_ADAPTER_INSTALL_VALIDATION.md)

## Archive

Completed and historical Frontdoor validation artifacts live under:

- [archive/](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/archive)
- [_archive/](/Users/tyler/nexus/home/projects/nexus/frontdoor/docs/validation/_archive)
