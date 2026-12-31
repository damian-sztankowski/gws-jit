# Operator Manual & Governance Reference

This manual documents operational workflows, policy governance, custody quorums, emergency break-glass procedures, and API endpoints for the **GWS JIT Privileged Access Console**.

---

## Access Control & Elevation Requests

The **Operations / Access Control** workspace is the primary console for requesting time-bounded Google Workspace group memberships and reviewing peer elevation queues.

* **Directory Scope Switcher:** Selects the active Workspace tenant boundary (`Global` or an isolated multi-tenant `Space`). Only groups, active grants, and history belonging to the selected scope are displayed.
* **Target Workspace Group:** Interactive group selection filtered dynamically by the signed-in operator's ABAC attribute tags. Each card surfaces policy posture (`AUTO`, `2-PEER`, and privilege description).
* **Lease TTL:** Bounded elevation window (`30m`, `1h`, `2h`, `4h`), constrained by the target policy's `maxDurationMinutes` ceiling.
* **Ticket / Change ID:** Structured incident or change reference (for example `INC-4821` or `CHG-902`) persisted across the custody queue, webhook alerts, and immutable audit ledger.
* **Operational Justification:** Mandatory statement of administrative intent recorded permanently in the audit ledger.

### Live Lease Extensions & Early Revocation

* **+30m Lease Extension:** Operators (or `ADMIN` principals) may extend an active standard lease by `30` minutes up to `2` times, provided total duration remains within the group policy's `maxDurationMinutes` cap.
* **Immediate Revocation:** Principals may terminate their own active lease early (`Revoke`) once maintenance is complete, immediately invoking `Directory.Members.delete()`.

---

## Dual-Custody Peer Quorum & Break-Glass

### Single & Two-Peer Custody Quorums

> [!IMPORTANT]
> Self-approval is cryptographically and logically blocked across all endpoints. A principal can never authorize or deny their own elevation request.

* **1-Peer Review (Default):** Requires authorization from one independent `APPROVER` or `ADMIN` assigned to the target Space.
* **2-Peer Tier-0 Quorum:** High-impact groups (such as `gws-super-admins`) can enforce `requiredApprovals: 2`. The first reviewer transitions the request to `QUORUM 1/2` while keeping directory access unprovisioned; the second distinct reviewer triggers `Directory.Members.insert()` and starts the lease timer.
* **Audit Review Notes:** Reviewers can attach structured verification comments or rejection reasons during approval or denial.

### P0 Emergency Break-Glass

> [!CAUTION]
> Break-glass bypasses peer custody waiting queues and immediately dispatches a high-severity alert to configured Slack, Google Chat, or Microsoft Teams security channels.

For groups with `allowBreakGlass: true`, principals holding the `oncall` ABAC tag (or `ADMIN` role) can invoke **Emergency break-glass**:

1. **Mandatory Incident ID:** Requires a valid incident ticket (`INC-...`).
2. **Strict 30-Minute Cap:** Lease duration is locked to `30` minutes and cannot be extended.
3. **Immutable Telemetry:** Logged under event type `BREAK_GLASS_JIT` for post-incident security review.

---

## Policies, Credentials & Multi-Tenant Spaces

> [!WARNING]
> Access to **Governance / Policies & Spaces** and **Governance / Identities** is restricted strictly to `ADMIN` principals.

### Directory Engine & Keyless Workload Identity

| Setting | Technical Behavior |
| :--- | :--- |
| **MOCK Engine** | Simulates Google Workspace Directory SDK calls in memory for local evaluation and policy testing. |
| **LIVE Engine** | Executes authenticated `admin.directory.v1` group and membership mutations against Google Workspace. |
| **Workload Identity (Keyless)** | Uses GCP `iamcredentials.googleapis.com` (`signJwt`) to mint short-lived OAuth2 tokens (cached 55m) with zero stored private keys. |
| **Delegated Operator Email** | Dedicated Workspace account assigned a custom least-privilege Admin Role (`Groups > Read`, `Groups > Update`, `Users > Read`). |

### Group Policy Parameters

| Policy Control | Values | Enforcement |
| :--- | :--- | :--- |
| **Required Tags** | Dynamic ABAC tags (`security`, `oncall`, `cdt`) | Requester must hold **all** specified tags to view or request the group. |
| **Max TTL** | `30m`, `1h`, `2h`, `4h` | Caps initial lease requests and `+30m` session extensions. |
| **Custody Quorum** | `1 peer` or `2 peers` | Distinct independent approvals required prior to provisioning. |
| **Pre-Approved** | Boolean | Provisions immediately upon ABAC validation without manual review. |
| **Allow Break-Glass** | Boolean | Permits `oncall` / `ADMIN` principals to invoke 30m P0 instant access. |

### Multi-Tenant Spaces

Managed Service Providers (MSPs) and multi-domain enterprises can isolate secondary Workspace domains under **Tenant Spaces**. Each Space binds a dedicated `@domain`, delegated operator account, optional Workload Identity service account override, isolated group policies, and tenant-specific webhook routing.

---

## Access Reviews, Orphan Account Attestation & Scheduled PAM Governance

To satisfy **SOC 2 Type II**, **ISO/IEC 27001**, and **EU DORA / NIS2** access governance controls, the portal combines continuous **Orphaned Account Attestation** with **Scheduled PAM Grants** in one standardized package:

### Scheduled & Recurring PAM Grants

1. **Scheduled One-Time Grants:** In **Overview → Request access**, select **Scheduled PAM**, pick a date/time and explicit IANA timezone (DST-aware with UTC execution preview), and submit for peer/quorum review. Approved grants enter `SCHEDULED` status until window start.
2. **Recurring PAM Schedules:** In the **Schedules** workspace, define `DAILY`, `WEEKLY`, or `MONTHLY` UTC maintenance windows bounded by `maxRecurringSpanDays`. The scheduler automatically materializes and activates each window after running pre-activation safety checks (verifying policy validity, ABAC tags, and confirming the Workspace user is not suspended/archived).

### Orphaned Account Attestation Campaigns & Conversion to Scheduled PAM

1. Navigate to **Attestation** (`ADMIN` / `AUDITOR`) and click **Run attestation sweep** (or rely on automated Cloud Scheduler sweeps via `/api/internal/cron/attest`).
2. Every sweep reconciles live Google Workspace group memberships against active PAM grants, active waivers, and optional read-only Directory user profiles (`admin.directory.user.readonly`), persisting findings classified as `STANDING_BYPASS`, `SUSPENDED_ACCOUNT`, `STALE_ACCOUNT`, `UNMAPPED_IDENTITY`, or `WAIVER_EXPIRED`.
3. Resolve open findings using three governed paths:
   * **Convert to PAM:** Immediately strips standing Workspace membership and replaces it with a governed **Scheduled PAM Grant** or **Recurring PAM Schedule** (blocked for `SUSPENDED_ACCOUNT`).
   * **Waive:** Records a time-bound exception up to `maxWaiverDays` (automatically re-opened on expiry; blocked for `SUSPENDED_ACCOUNT`).
   * **Remove / Auto-Remediate:** Immediately removes the member via `Directory.Members.delete()`, or enable `autoRemediateSuspended` / `autoRemediateOverdueOrphans` via a Compliance Profile preset (`SOC2_TYPE2`, `ISO27001`, `DORA_NIS2`).
4. Click **Evidence JSON** or **Findings CSV** to download an auditor-ready Compliance Evidence Bundle sealed with a `SHA-256` integrity digest (verifiable offline via `npm run pam-pack -- verify-evidence <file>`).

---

## RBAC Role Matrix

| Role | Request Elevation | Approve / Deny Queue | Audit Ledger & CSV | Manage Users & Policies |
| :--- | :--- | :--- | :--- | :--- |
| **ADMIN** | Allowed (All Spaces) | Allowed (Independent Peer) | Full Read & Export | Full Read / Write |
| **APPROVER** | Allowed (Assigned Spaces) | Allowed (Assigned Spaces) | Own Session History | Denied |
| **REQUESTER** | Allowed (Assigned Spaces) | Denied | Own Session History | Denied |
| **AUDITOR** | Denied | Denied | Full Read & Export | Denied |

---

## REST & Real-Time API Surface

| Endpoint | Method | Role Guard | Description |
| :--- | :--- | :--- | :--- |
| `/healthz` | `GET` | Public Probe | Container liveness probe (`200 OK`). |
| `/readyz` | `GET` | Public Probe | Container readiness probe (verifies database & IAP config). |
| `/api/auth/status` | `GET` | Public | Returns active authentication mode (`LOCAL` / `IAP`) and dev bootstrap hint flag. |
| `/api/events` | `GET` | Authenticated (`Authorization` / IAP) | Tenant-scoped Server-Sent Events (SSE) stream for real-time state updates. |
| `/api/requests` | `GET` / `POST` | Auth / `REQUESTER+` | List scoped leases or submit standard / break-glass requests. |
| `/api/requests/:id/approve` | `POST` | `APPROVER`, `ADMIN` | Record peer approval (enforces self-approval block & 2-peer quorum). |
| `/api/requests/:id/deny` | `POST` | `APPROVER`, `ADMIN` | Reject pending request with optional audit review note. |
| `/api/requests/:id/extend` | `POST` | Owner, `ADMIN` | Extend active non-break-glass lease by `+30m` (max 2x). |
| `/api/requests/:id/cancel` | `POST` | Owner, `APPROVER+` | Cancel a `PENDING` or `SCHEDULED` PAM grant prior to activation. |
| `/api/requests/:id/revoke` | `POST` | Owner, `APPROVER+` | Strip directory membership immediately ahead of TTL expiry. |
| `/api/schedules` | `GET` / `POST` | Auth / `REQUESTER+` | List or create recurring `DAILY`/`WEEKLY`/`MONTHLY` PAM schedules. |
| `/api/schedules/:id/{approve,deny,pause,resume,revoke}` | `POST` | `APPROVER+` / Owner | Manage recurring PAM schedule custody quorum and lifecycle state. |
| `/api/attestation/overview` | `GET` | `ADMIN`, `AUDITOR` | Return persistent orphan attestation KPIs, findings, and sweep campaigns. |
| `/api/attestation/sweep` | `POST` | `ADMIN` | Trigger an immediate orphan account attestation sweep. |
| `/api/attestation/findings/:id/{remediate,waive,convert-to-pam}` | `POST` | `ADMIN` | Remediate, certify a time-bound waiver, or convert a standing orphan to Scheduled PAM. |
| `/api/governance/{presets,pack,pack/apply,evidence}` | `GET` / `POST` | `ADMIN`, `AUDITOR` | Export/apply Policy-as-Code `PamGovernancePack` and SHA-256 Compliance Evidence Bundles. |
| `/api/internal/cron/pam-tick` | `POST` | `X-Cron-Secret` / `ADMIN` | Cloud Scheduler trigger activating scheduled/recurring PAM grants and revoking expired leases. |
| `/api/internal/cron/attest` | `POST` | `X-Cron-Secret` / `ADMIN` | Cloud Scheduler trigger executing periodic Orphaned Account Attestation sweeps. |
| `/api/internal/cron/expire` | `POST` | `X-Cron-Secret` / `ADMIN` | Legacy-compatible Cloud Scheduler endpoint invoking scheduled PAM tick & expiry revocation. |
| `/api/logs/export` | `GET` | `ADMIN`, `AUDITOR` | Download formula-sanitized RFC-4180 compliance audit CSV. |
