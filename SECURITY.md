# Security Policy & Threat Model

## Supported Versions

Only the latest release of the JIT Access Portal is actively supported with security updates. We recommend always running the latest tagged version.

| Version | Supported          |
| ------- | ------------------ |
| v1.x    | :white_check_mark: |
| < v1.0  | :x:                |

---

## Threat Model (STRIDE Framework)

The Google Workspace JIT Access Portal undergoes continuous security evaluation against the **STRIDE** framework and **OWASP Top 10** standards.

| Threat Category | Potential Risk Vector | Built-in Mitigation & Architectural Control |
| :--- | :--- | :--- |
| **Spoofing (S)** | Unauthorized users masquerading as valid Requesters or Approvers. | **IAP / SSO Integration:** In production, identity is verified via Google Cloud Identity-Aware Proxy (`x-goog-iap-jwt-assertion` cryptographic JWT signature verification). Password hashes use high-iteration PBKDF2 (`v2`, 210,000 iterations). |
| **Tampering (T)** | Altering request payloads, modifying out-of-band group memberships directly in Google Admin Console, or tampering with exported compliance evidence. | **Continuous Orphan Attestation & SHA-256 Evidence:** Scheduled sweeps reconcile Google Directory group membership and user lifecycle state (`suspended`, `archived`, `lastLoginTime`), persisting `OrphanFinding` records with SLA deadlines, optional auto-remediation, and SHA-256 integrity-hashed Compliance Evidence Bundles (`npm run pam-pack -- verify-evidence`). |
| **Repudiation (R)** | Users denying role elevations, recurring schedules, waivers, or approvals performed by their accounts. | **Central Security Audit Trail:** Every action (immediate/scheduled grant creation, recurring schedule materialization, peer approval, rejection, activation, orphan waiver, orphan-to-PAM conversion, and revocation) generates an immutable structured audit log with full actor email, timestamp, and space metadata. |
| **Information Disclosure (I)** | Exposing service account keys, webhook secrets, or cross-tenant space/request details. | **Keyless WIF, Redaction & Scoped SSE:** Supports Workload Identity Federation (eliminating static JSON keys). Non-admin roles receive redacted `/api/config` and `/api/spaces` responses (omitting webhook URLs and operator/SA identities), scoped `/api/groups` and `/api/requests` isolation, and header-authenticated tenant-scoped SSE streams. |
| **Denial of Service (D)** | Brute-forcing authentication endpoints, flooding JIT request creation queues, or abusing SSRF/webhook egress. | **Rate Limiting & SSRF Guard:** `express-rate-limit` throttles login attempts (`/api/auth/login`) to 15 requests/15m and API mutations to 120 requests/15m per IP. Webhook egress blocks HTTP, private/CGNAT/metadata IPv4 and IPv6 ranges (including ULA `fc00::/7`, link-local `fe80::/10`, and hex/dotted IPv4-mapped IPv6), pins DNS results, caps response size, and forbids redirects. |
| **Elevation of Privilege (E)** | Self-approval by requesters, requesting unconfigured Workspace groups, cross-space queue injection, or activating scheduled PAM grants for offboarded/suspended accounts. | **Strict Allowlist, Dual-Custody, ABAC & Pre-Activation Guards:** Requests and recurring PAM schedules are restricted to configured `groupPolicies` with server-derived `spaceId` routing, overlapping-window guards, atomic quorum transitions, self-approval blocks, ABAC re-validation at scheduled activation time, and Google Directory suspension checks that automatically block (`FAILED`) scheduled grants for suspended/archived principals. |

---
