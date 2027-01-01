# Milestone 1 status

This note covers the financial-integrity milestone on this branch. It is not the backlog milestone named M1 (one work lifecycle).

| Item | Status |
| --- | --- |
| Revenue separated from expenditure | Implemented and tested on this branch |
| Platform-owner exemption via `NEXUS_PLATFORM_OWNER_USER_ID` | Implemented and tested. The value is configured externally and is not committed |
| Neutral workspace default `My Workspace` | Implemented and tested. Existing organization names are not renamed |
| Party composite foreign keys and role reactivation | Implemented and tested against the migration schema |
| Live payment-provider webhook | Awaiting provider approval. Verification is implemented as a server-side HMAC check. No provider secret is committed |
| Production billing enforcement | Configured externally with `NEXUS_BILLING_ENABLED`, `NEXUS_PLATFORM_OWNER_USER_ID`, `NEXUS_USAGE_LIMIT_UNITS`, and `NEXUS_BILLING_WEBHOOK_SECRET` |
| Deployment of this branch | Not deployed |

Billing does not authorize a mission, execute a task, or approve an action. Expired access does not delete workspace data.
