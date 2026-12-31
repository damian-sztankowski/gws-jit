# Just-In-Time (JIT) Admin Access for Google Workspace

**Author:** Damian Sztankowski (GDE for Google Cloud | Google Cloud Ambassador)

Google Workspace lacks native Just-In-Time (JIT) role elevation. This solution bridges that gap, allowing organizations to implement the principle of least privilege for Google Workspace administrative roles.

Instead of keeping permanent standing privileges (such as standing "Super Admin" roles), administrators have normal accounts and request temporary, time-bound privilege elevations which are automatically revoked.

---

## 3-Minute Quickstart

Evaluate the portal locally in **MOCK** mode in seconds:

```bash
# Clone repository & launch in development mode
git clone https://github.com/damian-sztankowski/gws-jit.git && cd gws-jit && npm install && npm run dev
```

Or run via Docker / Docker Compose:
```bash
docker compose up -d --build
# or standalone Docker:
docker build -t gws-jit . && docker run -p 8080:8080 gws-jit
```

Navigate to **http://localhost:3000** (or `http://localhost:8080` for Docker). Default login: `superadmin@company.com` / `password`.

---

## Table of Contents
- [Key Features](#key-features)
- [Tech Stack](#tech-stack)
- [How to Run Locally](#how-to-run-locally)
- [Enterprise Google Cloud Deployment Guide](#enterprise-google-cloud-deployment-guide)
- [Live Google Workspace Integration](#live-google-workspace-integration)
- [Role-Based Access Control (RBAC) & Base Privileges](#role-based-access-control-rbac--base-privileges)
- [In-App Documentation Viewer](#in-app-documentation-viewer)
- [Multi-Tenant Spaces & Delegated Operator Spaces](#multi-tenant-spaces--delegated-operator-spaces)
- [Webhook Notifications](#webhook-notifications)
- [Scheduled PAM Grants & Recurring Windows](#scheduled-pam-grants--recurring-windows)
- [Orphaned Account Attestation & Compliance Governance Pack](#orphaned-account-attestation--compliance-governance-pack)
- [Manual Data Refresh](#manual-data-refresh)

---

## Key Features

- **Self-Service JIT & Scheduled PAM Grants:** Submit immediate elevations (30m–4h with `+30m` extensions), pre-approved future **Scheduled PAM Grants** (IANA timezone & DST-safe), or governed **Recurring PAM Schedules** (`DAILY` / `WEEKLY` / `MONTHLY`) with automatic activation and revocation.
- **Dual-Custody & Tier-0 Peer Quorum:** Enforce 1-peer or 2-peer independent approvals with reviewer notes; requesters can never approve their own requests or recurring schedules.
- **Emergency Break-Glass Mode:** Eligible on-call responders can activate strict 30-minute break-glass access with mandatory incident ticket tracking and immediate high-priority webhook alerts.
- **Continuous Orphaned Account Attestation & Conversion to Scheduled PAM:** Automated Cloud Scheduler sweeps reconcile live Workspace groups and Directory user health (`STANDING_BYPASS`, `SUSPENDED_ACCOUNT`, `STALE_ACCOUNT`, `UNMAPPED_IDENTITY`, `WAIVER_EXPIRED`), enforce SLA grace windows & optional auto-remediation, and let admins **convert standing/orphaned accounts directly into Scheduled PAM grants** in one governed action.
- **Standardized Compliance Governance Packs & SHA-256 Evidence:** Built-in `STANDARD`, `SOC2_TYPE2`, `ISO27001`, and `DORA_NIS2` Policy-as-Code packs (`governance-pack/`), offline CLI validation & evidence verification (`npm run pam-pack`), Terraform Cloud Scheduler automation, and hardened Docker Compose packaging.
- **Enterprise-Ready Architecture:** Zero-trust corporate Single Sign-On (SSO) via Google Cloud Identity-Aware Proxy (IAP), Cloud Armor WAF, and keyless Workload Identity Federation (`signJwt`).
- **Multi-Storage & Real-Time Stream:** Local JSON database (dev) or Google Cloud Firestore (prod) paired with Server-Sent Events (`/api/events`) for instant UI synchronization.
- **Google Workspace Admin-Inspired Console:** Familiar light-first Google Admin layout (56px top bar, left navigation rail, flat full-width tables, Google Blue accents, slide-over **Request access** drawer, and optional dark mode) built for clean, low-noise operational reading.
- **Central Security Audit Trail:** Searchable, filterable compliance log with formula-safe CSV export and tamper-evident SHA-256 Compliance Evidence Bundles.

---

## Tech Stack

- **Frontend:** React, Vite, TypeScript, Vanilla CSS (Google Workspace Admin-inspired light-first UI with left navigation rail, slide-over native `<dialog>` request drawer, `Inter` & `JetBrains Mono` typography, Lucide icons)
- **Backend:** Node.js, Express, TypeScript, Zod, Google APIs Client (`googleapis`, `@google-cloud/firestore`, `google-auth-library`)
- **Governance & Packaging:** Declarative JSON Schema Policy-as-Code (`governance-pack/`), GitOps CLI (`npm run pam-pack`), Terraform GCP IaC (`main.tf`), and hardened multi-stage Docker / Docker Compose
- **Local Dev Engine:** `tsx` watch, `concurrently` for running dev servers, Node native test runner (`node:test`)

---

## How to Run Locally

### 1. Start Frontend and Backend Concurrently
Run the following command in the workspace root directory:
```bash
npm run dev
```

This starts:
- The Express Backend on [http://localhost:3001](http://localhost:3001)
- The Vite Frontend on [http://localhost:3000](http://localhost:3000)

### 2. Access the Portal
Open your browser and navigate to **[http://localhost:3000](http://localhost:3000)**.

> [!WARNING]
> **Default Admin Credentials:** The portal seeds a single default administrative user:
> * **Email:** `superadmin@company.com`
> * **Password:** `password`
>
> You must log in and change this password immediately under the **User Management** tab when deploying the application.

---

## Enterprise Google Cloud Deployment Guide

This guide walks you through deploying the GWS JIT Access Portal to Google Cloud using **Cloud Run**, **Firestore**, and **Identity-Aware Proxy (IAP)**.
### Prerequisites & Required IAM Roles

#### Required CLI Tools
* **`gcloud` CLI** (v450.0.0+): For Google Cloud deployment and Workload Identity configuration.
* **`docker` Engine** (v24.0+): For building container images locally.
* **`node`** (v18.0+) & **`npm`** (v9.0+): For local development and testing.

#### Minimal GCP IAM Permissions
When deploying the portal to Cloud Run under an ambient Service Account, grant the following least-privilege IAM roles:
* `roles/datastore.user` (Cloud Datastore / Firestore User): Required to read and write policy, request, and log state.
* `roles/iam.serviceAccountTokenCreator` (Service Account Token Creator): Required for Workload Identity keyless authentication to sign JWT assertions for Workspace OAuth2 token exchange.

---

### Architecture Overview

```mermaid
graph TD
    subgraph Clients["Users & Clients"]
        User["Requesters / Admins / Approvers / Auditors"]
    end

    subgraph GCP_Perimeter["GCP Perimeter & Ingress"]
        ALB["HTTPS External Load Balancer"]
        IAP["Google Cloud Identity-Aware Proxy (IAP)"]
    end

    subgraph CloudRun["Cloud Run Service Container"]
        FE["Vite React Frontend (SPA)"]
        BE["Express REST API (Node.js Engine)"]
    end

    subgraph GCP_Workspace_Services["GCP & Workspace Services"]
        Firestore[("Google Cloud Firestore")]
        IAM_Creds["Google IAM Credentials API (WIF)"]
        Workspace["Google Workspace Directory API"]
        Webhook["Slack / MS Teams Webhook"]
    end

    User -->|HTTPS| ALB
    ALB -->|Enforces SSO| IAP
    IAP -->|Signed JWT Assertion| FE
    FE <-->|REST API Calls| BE
    BE -->|Read/Write State| Firestore
    BE -->|Keyless Sign JWT| IAM_Creds
    IAM_Creds -->|Temporary OAuth2 Token| Workspace
    BE -->|Group Member Add / Revoke| Workspace
    BE -->|Dispatch JSON Alerts| Webhook
```

---

### Step 1: Initialize gcloud & Enable APIs
Ensure your `gcloud` CLI is configured for your target project and region:
```bash
# Set your active project
gcloud config set project YOUR_PROJECT_ID

# Set default deployment region
gcloud config set run/region us-central1
```

Enable the required Google Cloud service APIs:
```bash
gcloud services enable \
    run.googleapis.com \
    firestore.googleapis.com \
    artifactregistry.googleapis.com \
    cloudbuild.googleapis.com \
    iap.googleapis.com \
    compute.googleapis.com
```

---

### Step 2: Set Up Google Cloud Firestore
1. In the Google Cloud Console, navigate to **Firestore**.
2. Click **Create Database**.
3. Select **Firestore in Native Mode** (Required by our Firestore database driver).
4. Choose your database location and click **Create Database**.

*Note: The database collections (`users`, `requests`, `logs`, `config`) will automatically initialize and seed default administrative credentials and policies on the first application launch.*

---

### Step 3: Containerize and Build the Application
We use a multi-stage Docker build to package both the React static assets and the Express Node server.

1. **Create an Artifact Registry Repository** to store the Docker container image:
   ```bash
   gcloud artifacts repositories create gws-jit-repo \
       --repository-format=docker \
       --location=us-central1 \
       --description="GWS JIT Access Portal Docker Repository"
   ```

2. **Build and push the image** using Google Cloud Build:
   ```bash
   gcloud builds submit --tag us-central1-docker.pkg.dev/YOUR_PROJECT_ID/gws-jit-repo/gws-jit-portal:latest .
   ```

---

### Step 4: Deploy the Cloud Run Service
Deploy the container to Cloud Run. Because authentication will be handled by Identity-Aware Proxy (IAP) at the Load Balancer level, we set the service to public (`--allow-unauthenticated`) and configure the database engine.

```bash
gcloud run deploy gws-jit-portal \
    --image=us-central1-docker.pkg.dev/YOUR_PROJECT_ID/gws-jit-repo/gws-jit-portal:latest \
    --platform=managed \
    --region=us-central1 \
    --allow-unauthenticated \
    --set-env-vars="DATABASE_ENGINE=FIRESTORE,AUTH_MODE=IAP"
```

#### Grant Firestore Permissions to the Cloud Run Service
Retrieve the Service Account email assigned to your Cloud Run service (by default, it uses the Compute Engine default service account). Grant it the **Cloud Datastore User** role to allow Firestore reads/writes:
```bash
# Grant Firestore access to the Cloud Run service account
gcloud projects add-iam-policy-binding YOUR_PROJECT_ID \
    --member="serviceAccount:YOUR_RUN_SERVICE_ACCOUNT@developer.gserviceaccount.com" \
    --role="roles/datastore.user"
```

---

### Step 5: Configure the Global Application Load Balancer
Identity-Aware Proxy (IAP) cannot be enabled directly on a Cloud Run service. You must route traffic through a Google Cloud HTTPS Load Balancer.

1. **Create a Serverless Network Endpoint Group (NEG)** pointing to the Cloud Run service:
   ```bash
   gcloud compute network-endpoint-groups create gws-jit-serverless-neg \
       --region=us-central1 \
       --network-endpoint-type=serverless \
       --cloud-run-service=gws-jit-portal
   ```

2. **Create a Global Backend Service:**
   ```bash
   gcloud compute backend-services create gws-jit-backend-service \
       --global \
       --load-balancing-scheme=EXTERNAL_MANAGED
   ```

3. **Add the Serverless NEG as a backend** to the Backend Service:
   ```bash
   gcloud compute backend-services add-backend gws-jit-backend-service \
       --global \
       --network-endpoint-group=gws-jit-serverless-neg \
       --network-endpoint-group-region=us-central1
   ```

4. **Create a URL Map** (the Load Balancer router) and set the backend service as the default route:
   ```bash
   gcloud compute url-maps create gws-jit-url-map \
       --default-service=gws-jit-backend-service
   ```

5. **Create a Google-managed SSL Certificate** (replace with your custom domain name):
   ```bash
   gcloud compute ssl-certificates create gws-jit-ssl-cert \
       --domains="jit.yourcompany.com" \
       --global
   ```
   *Note: Ensure your domain's DNS A-record points to the Load Balancer IP address once created.*

6. **Create a Target HTTPS Proxy:**
   ```bash
   gcloud compute target-https-proxies create gws-jit-https-proxy \
       --url-map=gws-jit-url-map \
       --ssl-certificates=gws-jit-ssl-cert
   ```

7. **Reserve a Global Static IP Address:**
   ```bash
   gcloud compute addresses create gws-jit-ip \
       --ip-version=IPV4 \
       --global
   ```
   To see your reserved static IP:
   ```bash
   gcloud compute addresses describe gws-jit-ip --global --format="value(address)"
   ```

8. **Create a Global Forwarding Rule** (Frontend) to route incoming HTTPS traffic on port 443:
   ```bash
   gcloud compute forwarding-rules create gws-jit-forwarding-rule \
       --address=gws-jit-ip \
       --target-https-proxy=gws-jit-https-proxy \
       --global \
       --ports=443
   ```

---

### Step 6: Enable and Configure Identity-Aware Proxy (IAP)

1. **Configure the OAuth Consent Screen:**
   * In the Google Cloud Console, navigate to **APIs & Services** > **OAuth consent screen**.
   * Choose User Type **Internal** (limiting portal login eligibility strictly to your Google Workspace directory users).
   * Fill out the App Name, support email, and developer email, and click **Save**.

2. **Enable IAP on the Backend Service:**
   * Go to **Security** > **Identity-Aware Proxy** in the Console.
   * Locate the `gws-jit-backend-service` under the **HTTPS Resources** list.
   * Toggle the **IAP** slider to **Enabled**.

3. **Grant Access to Authorized Users:**
   * Select the check box for the `gws-jit-backend-service`.
   * In the right-hand panel, click **Add Principal**.
   * Add the specific corporate emails or Google Groups you want to grant login access to.
   * Assign them the **IAP-secured Web App User** (`roles/iap.httpsResourceAccessor`) role.

4. **Retrieve the IAP Audience Path:**
   * Locate your Backend Service in the IAP Console page, click the three vertical dots on the right, and select **Show JWT Audience**.
   * Copy the Audience string (format: `/projects/PROJECT_NUMBER/global/backendServices/BACKEND_SERVICE_ID`).

5. **Update Cloud Run Configuration & Restrict Ingress:**
   Configure the portal with your `IAP_AUDIENCE` and restrict direct ingress traffic. This forces all user traffic to pass through the Load Balancer (preventing anyone from bypassing IAP authentication by accessing the direct `*.run.app` URL):
   ```bash
   gcloud run services update gws-jit-portal \
       --region=us-central1 \
       --set-env-vars="DATABASE_ENGINE=FIRESTORE,AUTH_MODE=IAP,IAP_AUDIENCE=/projects/YOUR_PROJECT_NUMBER/global/backendServices/YOUR_BACKEND_SERVICE_ID" \
       --ingress=internal-and-cloud-load-balancing
   ```

---

## Live Google Workspace Integration

To connect the portal to your actual Google Workspace instance to execute live directory group assignments:

### 1. Choose Authentication Method
You can authenticate the JIT Access Portal to Google Cloud using one of two methods:
* **Option A: GCP Native Workload Identity (Keyless - Recommended)**: Since the portal runs on Google Cloud (e.g., Cloud Run or GKE), it uses the container's ambient identity to sign JWT assertions remotely via the Google Cloud IAM Credentials API. **No private keys are stored.**
* **Option B: Service Account JSON Keys / External WIF Config**: Traditional method using a downloaded JSON key file or external Workload Identity Federation configuration file (`external_account`) pasted directly in settings.

---

### 2. Configure GCP Native Workload Identity (Option A - Keyless)

To set up keyless Domain-Wide Delegation using native Workload Identity on Google Cloud (Cloud Run / GKE), follow these steps:

#### Step 2.1: Identify the Service Accounts
1. **Portal Running Service Account**: The identity under which the JIT Portal container runs in GCP (e.g., the Cloud Run runtime service account: `gws-jit-portal@your-project.iam.gserviceaccount.com`).
2. **Workspace Delegation Service Account**: The service account authorized for DWD in Google Workspace (e.g., `workspace-dwd-sa@your-project.iam.gserviceaccount.com`). 
   * *Note:* You can also use a single service account for both.

#### Step 2.2: Grant Token Creator Permissions in GCP IAM
1. Go to the **GCP Console > IAM & Admin > Service Accounts**.
2. Select the **Workspace Delegation Service Account** (`workspace-dwd-sa@...`).
3. Click the **Permissions** tab at the top.
4. Click **Grant Access** and configure:
   * **New principals**: The email of the **Portal Running Service Account** (`gws-jit-portal@...`).
   * **Role**: **Service Account Token Creator** (`roles/iam.serviceAccountTokenCreator`).
5. Save the configuration. This allows the JIT Portal to call the IAM API to sign DWD assertions remotely.

#### Step 2.3: Enable the IAM Credentials API
1. In the GCP Console, search for **IAM Service Account Credentials API** (`iamcredentials.googleapis.com`).
2. Select it and click **Enable**.

---

### 3. Configure Domain-Wide Delegation (DWD)
Workspace APIs require a service account to impersonate an operator to assign and remove users from directory groups:
1. Go to the [Google Workspace Admin Console](https://admin.google.com/).
2. Navigate to **Security** > **Access and data control** > **API controls**.
3. Under **Domain-wide delegation**, click **Manage Domain Wide Delegation**.
4. Click **Add new**.
5. In the **Client ID** field, enter the Unique numeric Client ID of your **Workspace Delegation Service Account**.
6. In **OAuth Scopes**, enter:
   - Required (group membership provisioning & orphan detection): `https://www.googleapis.com/auth/admin.directory.group`
   - Optional (recommended for full orphan account health — `suspended`, `archived`, `lastLoginTime` stale account detection & pre-activation safety checks): `https://www.googleapis.com/auth/admin.directory.user.readonly`
   *(If `admin.directory.user.readonly` is not yet authorized, the attestation engine degrades gracefully to group-membership orphan detection without disrupting JIT/PAM operations.)*
7. Click **Authorize**.

---

### 4. Secure Operator Delegation Setup (Highly Recommended)
By default, the Workspace API client configuration allows the service account to impersonate *any* user in your domain. To prevent directory-wide superadmin privilege abuse, configure a **Custom Admin Role** with minimal permissions to delegate to the service account:
1. In the [Google Workspace Admin Console](https://admin.google.com/), navigate to **Account** > **Admin Roles**.
2. Click **Create new role**.
3. Provide a name and description (e.g., `JIT Group Member Operator`).
4. Select the following minimal privileges:
   - **Admin console privileges** > **Groups** > **Read** (Allows reading group details)
   - **Admin console privileges** > **Groups** > **Update** (Allows adding/removing members from groups)
   - **Admin console privileges** > **Users** > **Read** (Allows reading user accounts)
5. Click **Save** and then click **Assign Role**.
6. Assign this role to a standard user account dedicated to this task (e.g., `operator@company.com`). Do **NOT** assign Super Admin privileges to this user.
7. Use this standard user email as the **Delegated Operator Email** when configuring the JIT Portal. This limits the service account's blast radius to group membership management only.

---

### 5. Save Settings in JIT Portal
1. Open your browser and log in to your JIT Portal via your Load Balancer domain.
2. Go to the **Settings** tab (only accessible to users with the **ADMIN** role).
3. Toggle the Mode to **LIVE**.
4. Enter your **Workspace Domain** (e.g., `company.com`).
5. Enter the **Delegated Operator Email** configured in Step 4 (e.g., `operator@company.com`).
6. Configure the authentication parameters:
   * **For WIF (Ambient / GCP Native)**: Select **Workload Identity Federation (Keyless)** and enter the **Workspace Delegation Service Account Email**.
   * **For WIF (External account JSON) or SA keys**: Select **Service Account JSON / WIF Config** and paste the JSON configuration file content.
7. Click **Save Global System Settings**.

---

## Role-Based Access Control (RBAC) & Base Privileges

The portal enforces strict Role-Based Access Control both in the frontend UI and on all backend REST API endpoints. The system supports four roles:

1. **ADMIN**:
   - **Base Privileges**: JIT & Scheduled PAM Requesting (`Allowed`), Peer Approval (`Allowed`), Orphan Attestation & Conversion (`Allowed`), Governance Pack Apply (`Allowed`), User Management (`Allowed`), Security Auditing (`Allowed`), Portal Settings (`Allowed`).
   - **UI Views**: Access to all views: **Overview**, **Schedules**, **Attestation**, **Audit log**, **Users**, **Settings**, and **Documentation** across all tenant Spaces.
2. **APPROVER**:
   - **Capabilities**: Can submit immediate/scheduled PAM requests and recurring schedules for eligible groups and peer-approve/deny independent requests in assigned Spaces (self-approval is strictly blocked).
3. **REQUESTER**:
   - **Capabilities**: Can submit immediate/scheduled PAM requests and recurring schedules, extend eligible active sessions, cancel pending/scheduled windows, and early-revoke their own sessions.
4. **AUDITOR**:
   - **Capabilities**: Read-only compliance access to **Overview**, **Schedules**, **Attestation** (including SHA-256 Evidence JSON & CSV export), and **Audit log** (with formula-safe CSV export).

---

## In-App Documentation Viewer

A dedicated **Documentation** tab in the top navigation bar is accessible to all signed-in users, rendering the system topology, lifecycle diagrams, operator manual, and deployment reference in clean, wide-margin editorial prose (`74ch` measure).

---

## Multi-Tenant Spaces & Delegated Operator Spaces

The GWS JIT Portal supports multi-tenant space-based configurations. This allows Managed Service Providers (MSPs) and large enterprises to isolate separate Workspace domains, group policies, operator credentials, and notifications under different "Spaces".

### 1. Space Isolation & Routing
- Each Space defines its own **Workspace Domain**, **Delegated Operator Email**, JIT group policies, and notification channels.
- Spaces can optionally specify their own **Service Account JSON** private key override. If left blank, the Space falls back to using the global service account credentials.
- When a user requests membership in a group (e.g., `admins@tenant-a.com`), the backend automatically matches the group's domain or explicitly configured policy mapping, resolves the target Space, and routes the API calls using that Space's specific credentials and delegated operator email.

### 2. User & Space Assignments
- Admins can assign users to one or more Spaces under the **User Management** tab.
- Edit a user, and check the boxes under **Assigned Spaces** to map them.

### 3. Space Switching UI
- Users assigned to multiple Spaces can switch contexts using the **Workspace** dropdown in the top header.
- Selecting a different Space automatically filters **Overview**, **Schedules**, and the request form to show only the groups, policies, and requests associated with that Space.
- Global Admins automatically have access to all Spaces and can switch between them at any time.

---

## Webhook Notifications

You can configure incoming webhooks to alert admins/approvers of pending requests, and users of activation/expiration events. The portal supports Slack, Microsoft Teams, Google Chat, or any other service that accepts Markdown/text-based JSON payloads.

### 1. Hierarchy Configuration
- **Global Level**: Configure the fallback webhook URL on the **Settings > System Config** tab under **Global Webhook Notification URL**.
- **Space Level**: Configure an optional webhook URL under **Settings > Spaces > Edit Space > Space Webhook URL** to isolate tenant-specific alerts (e.g., routing Tenant A alerts to Tenant A's Slack channel, while falling back to the global webhook for others).

### 2. Trigger Events
- **PENDING**: Fired when a JIT request is submitted.
- **APPROVED**: Fired when an approver grants JIT access.
- **DENIED**: Fired when an approver rejects a request.
- **REVOKED/EXPIRED**: Fired when access is early-revoked or automatically terminated by the scheduler.

---

## Scheduled PAM Grants & Recurring Windows

Eliminate standing admin privileges created for planned maintenance by pre-approving time-bounded future grants:

1. **One-Time Scheduled PAM Grants:** Switch the Request Composer to **Scheduled PAM**, pick a date, time, and IANA time zone (DST-aware with UTC execution preview), and submit for peer/quorum review. Approved grants enter `SCHEDULED` status and automatically activate at window start and revoke at window end.
2. **Recurring PAM Schedules (`/schedules`):** Create `DAILY`, `WEEKLY`, or `MONTHLY` UTC maintenance windows with mandatory end dates (`maxRecurringSpanDays`) and peer/quorum custody. Schedules can be paused, resumed, or revoked at any time.
3. **Pre-Activation Safety Guards:** Before activating any `SCHEDULED` grant, the transactional scheduler verifies that the group policy still exists, the requester still holds required ABAC tags, and their Google Workspace account is not `suspended` or `archived` (blocking compromised/offboarded accounts with status `FAILED` and a security webhook alert).

---

## Orphaned Account Attestation & Compliance Governance Pack

To satisfy **SOC 2 Type II**, **ISO/IEC 27001**, and **EU DORA / NIS2** continuous access governance requirements, `gws-jit` ships a standardized, production-ready package unifying Orphaned Account Attestation with Scheduled PAM Grants:

### 1. Persistent Multi-Signal Orphan Detection
Scheduled Cloud Scheduler sweeps (`POST /api/internal/cron/attest`) and manual reviews reconcile Google Workspace groups against active PAM grants and Directory account state, classifying persistent findings into:
- **`STANDING_BYPASS`**: Direct privileged group member with no active JIT/Scheduled PAM grant.
- **`SUSPENDED_ACCOUNT`** *(CRITICAL)*: Suspended, archived, or missing Workspace account still holding privileged group membership.
- **`STALE_ACCOUNT`**: Account inactive beyond `staleAccountDays` (e.g., 30–60 days without login).
- **`UNMAPPED_IDENTITY`**: Privileged group member absent from the PAM governance registry.
- **`WAIVER_EXPIRED`**: Time-bound exception whose `waivedUntil` timestamp elapsed.

### 2. Closed-Loop Attestation Dispositions
Under the **Attestation** workspace (`ADMIN` / `AUDITOR`), administrators can resolve each finding via:
- **Convert to Scheduled PAM:** Immediately strips standing Workspace membership (`Directory.Members.delete()`) and creates a governed one-time **Scheduled PAM Grant** or **Recurring PAM Schedule** linked to the finding (`CONVERTED_TO_SCHEDULED_PAM`).
- **Remediate (Remove):** Immediately revokes standing membership (or enable policy-driven `autoRemediateSuspended` / `autoRemediateOverdueOrphans` for zero-touch SLA enforcement).
- **Time-Bound Waiver:** Certifies a justified exception bounded by `maxWaiverDays` (blocked for `SUSPENDED_ACCOUNT`), automatically re-opening once expired.

### 3. Standardized Policy-as-Code Packs, CLI & SHA-256 Compliance Evidence
Pre-built compliance packs live under [`governance-pack/presets/`](governance-pack/presets/) (`soc2-type2.pack.json`, `iso27001.pack.json`, `dora-nis2.pack.json`) validated against [`governance-pack/schema/pam-governance-pack.schema.json`](governance-pack/schema/pam-governance-pack.schema.json):

```bash
# Validate Governance Packs offline in CI/CD
npm run pam-pack -- validate governance-pack/presets/soc2-type2.pack.json governance-pack/presets/iso27001.pack.json governance-pack/presets/dora-nis2.pack.json

# Dry-run diff & apply a Governance Pack to a live deployment
npm run pam-pack -- apply governance-pack/presets/dora-nis2.pack.json --url https://jit.company.com --token $TOKEN --dry-run

# Trigger a sweep or download & cryptographically verify a SHA-256 Compliance Evidence Bundle
npm run pam-pack -- evidence --url https://jit.company.com --token $TOKEN --out evidence.json
npm run pam-pack -- verify-evidence evidence.json
```

### 4. Production Deployment Bundle
- **Google Cloud Terraform (`main.tf` + `terraform.tfvars.example`):** Provisions Cloud Run v2, Firestore Native Mode, Cloud Armor WAF, HTTPS Load Balancer + IAP, Secret Manager, and **two** OIDC-authenticated Cloud Scheduler jobs (`gws-jit-expire-scheduler` -> `/api/internal/cron/pam-tick` every minute, and `gws-jit-orphan-attestation-scheduler` -> `/api/internal/cron/attest` every 6 hours by default).
- **Self-Hosted Docker Compose (`docker-compose.yml`):** Non-root hardened container with dropped Linux capabilities, persistent `/app/data` volume, and `/readyz` health checks (`docker compose up -d --build`).

---

## Manual Data Refresh

To trigger immediate synchronization of active requests, recurring schedules, orphan attestation counts, and configurations from the database, click the **Refresh** icon button in the top-right header.
Clicking this button pulls the latest state instantly without requiring a full browser page reload.

---

The JIT Portal is now fully deployed, securely locked down by IAP, and integrated with live Google Workspace group memberships!
