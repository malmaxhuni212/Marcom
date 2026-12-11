# MARCOM Automation Platform — Complete Technical, Feature & Cost Handover Guide

> **Platform:** MARCOM (*Multi-Agent Researcher Communicator*)  
> **Version / Snapshot:** Production Handover (Branch `main`, Quality/Cost Sweet Spot Active)  
> **Last Updated:** December 11, 2026  
> **Primary Repository:** `Lunim-Corporate/marcom-automation`  
> **Live Production Target:** Netlify (`https://marcom-automation.netlify.app/`)  
> **Test Suite Status:** 144 / 144 automated unit & contract tests passing (`npm test`)

---

## Table of Contents

1. [Executive Overview & How the Platform Was Built](#1-executive-overview--how-the-platform-was-built)
2. [Technology Stack & Dependencies](#2-technology-stack--dependencies)
3. [Complete Feature Inventory](#3-complete-feature-inventory)
4. [AI & Search Routing Architecture](#4-ai--search-routing-architecture)
5. [Database Architecture (PostgreSQL + Drizzle ORM)](#5-database-architecture-postgresql--drizzle-orm)
6. [Complete Model Cost Breakdown & Usage Economics](#6-complete-model-cost-breakdown--usage-economics)
7. [Repository Layout, App Pages & API Reference](#7-repository-layout-app-pages--api-reference)
8. [Environment Variables, Local Setup & Deployment](#8-environment-variables-local-setup--deployment)
9. [Developer Handover: Adding New Features & Critical Gotchas](#9-developer-handover-adding-new-features--critical-gotchas)

---

## 1. Executive Overview & How the Platform Was Built

**MARCOM** (*Multi-Agent Researcher Communicator*) is a project-independent, multi-tenant AI prospecting, verification, and outreach personalization platform. It turns raw campaign briefs (PDF, DOCX, Google Docs, or plain text) into structured targeting configurations, autonomously discovers or imports and qualifies real-world prospects with cited web evidence, generates evidence-grounded outreach copy tailored to each recipient and platform, learns continuously from 1–10 human ratings and draft feedback, and syncs bidirectionally with Notion.

### Core Architectural Philosophy

The platform was engineered around **four non-negotiable design principles**:

1. **Strict Separation of Concerns:** AI agents never multitask.
   - **Agent 1 (Brief Analyzer)** parses campaign briefs into structured JSON; it never searches the web or writes outreach copy.
   - **Agent 2 (Research Agent / Scout)** discovers and verifies prospects from live public web sources; it never drafts outreach messages.
   - **Agent 3 (Personalization Agent / Tailor)** uses a strict two-model pipeline (**Model 1 Strategist** -> **Model 2 Copywriter**) operating strictly on verified research dossiers and approved campaign facts.
2. **Deterministic Enforcement Over LLM Trust:** LLMs perform synthesis, reasoning, and copywriting; deterministic TypeScript and Zod v4 validators enforce schemas, SSRF/URL safety, verbatim source-citation checks, email/contact hygiene, word/character limits, banned buzzwords, and punctuation rules (strictly forbidding em-dashes and en-dashes).
3. **PostgreSQL as Single Source of Truth:** All workspaces, users, sessions, campaigns, versioned configurations, bounded background research jobs, canonical prospects, evidence citations, contact points, immutable draft versions, idempotency keys, and audit trails live in PostgreSQL (managed via Drizzle ORM and reviewed SQL migrations). No module-level in-memory queues are trusted for durable state.
4. **Human-in-the-Loop Governance & Cost Control:** Autonomous agents research, score, and draft, but humans approve campaign configurations, rate leads (1–10), trigger optional enrichment stages, approve or rewrite drafts, and control paid AI access per user.

### End-to-End Platform Architecture

```mermaid
flowchart TD
    User["User / Team / Guest Browser"] --> Proxy["Next.js 16 Proxy & Auth Gate (src/proxy.ts)"]
    Proxy --> UI["Next.js App Router UI (React 19 + Tailwind v4)"]
    Proxy --> API["Next.js Route Handlers (src/app/api/**)"]

    API --> TierGate["Server-Side AI Entitlement & 403 Gate (src/marcom/ai/tier.ts)"]
    TierGate --> Factory["AI & Search Provider Factory (provider-factory.ts)"]

    subgraph "Agent 1: Brief Analyzer"
        API --> Extract["Document Ingestion (PDF / DOCX / Google Docs / Text)"]
        Extract --> Blobs["Netlify Blobs / Local Protected Store"]
        Extract --> BriefLLM["Gemini 2.5 Flash (Paid) / Groq (Free)"]
        BriefLLM --> BriefVal["Deterministic Brief Validator (Zod)"]
    end

    subgraph "Agent 2: Research & 4-Stage Import Waterfall"
        API --> PGQueue[("PostgreSQL Durable Queue (jobs / job_items / research_runs)")]
        PGQueue --> Worker["Netlify Background Function (research-worker-background.mts) / Local after()"]
        Worker --> Search["Perplexity Search (Paid) / Exa Search (Free)"]
        Worker --> DirectFetch["$0 Direct Website Fetcher (Stage 1 & Org Pre-Scrape, SSRF-Hardened)"]
        Worker --> ResearchLLM["Gemini 2.5 Flash (Paid Extract/Triage) -> Perplexity Sonar -> Groq (Free)"]
        ResearchLLM --> ResearchQA["Deterministic Research QA & Deduplication"]
    end

    subgraph "Agent 3: Personalization Pipeline"
        API --> Strategist["Model 1: Strategist (Gemini 2.5 Flash / Groq)"]
        Strategist --> Writer["Model 2: Tiered Copywriter (GPT-4o High-Fit 8-10 / GPT-4o-mini 1-7 & DMs / Groq)"]
        Writer --> CopyQA["Deterministic Outreach QA (10 Rules + Auto-Repair)"]
    end

    BriefVal --> PG[("PostgreSQL (Neon / Netlify Database — 32 Tables)")]
    ResearchQA --> PG
    CopyQA --> PG
    API --> Notion["Notion OAuth & Two-Way Delta Sync"]
    Notion --> PG
```

### How the Platform Evolved (Build Timeline)

MARCOM was built iteratively across distinct engineering milestones:
1. **Foundation & Cinematic UI:** Next.js App Router + React 19 + Tailwind CSS v4 dark-mode workspace (`#08080c` surface palette, Inter + Playfair Display typography, glassmorphic cards).
2. **PostgreSQL & Drizzle Migration (`DB-001`–`DB-003`):** Migrated from transitional local JSON files into a normalized 32-table PostgreSQL schema with composite workspace-scoped foreign keys, optimistic concurrency (`row_version`), idempotency records, and audit events.
3. **Production Security & Multi-Tenancy (`AUTH-001`–`AUTH-004`):** Built shared-pilot bootstrap (`/bootstrap`), individual email/password registration, Google OAuth 2.0, HMAC-hashed sessions & CSRF tokens, personal & shared workspaces, 1-click project sharing/invite links, 3-role RBAC (`owner` / `editor` / `viewer`), and an isolated anonymous Guest sandbox with DB-enforced quotas.
4. **Durable Async Research Runtime (`JOB-001`–`JOB-003`, `RES-004`–`RES-005`):** Replaced synchronous research calls with PostgreSQL `FOR UPDATE SKIP LOCKED` jobs, micro-batch slicing, lease heartbeats, Netlify Background Function self-relay, and automated Key Contacts discovery inside organisations.
5. **Two-Way Notion Hub Sync:** Full OAuth integration building structured Campaign Hubs (Prospects, Sources, Outreach Messages databases) with delta sync, comment preservation, and two-way Lead Status reconciliation.
6. **Multi-Provider Paid/Free AI Tier Routing & Admin Controls:** Added server-side provider routing (Perplexity, Gemini, OpenAI for approved paid users; Groq + Exa for free/guest users) with silent failover and Admin-controlled per-user `can_use_paid_models` gating enforced with HTTP `403 Forbidden`.
7. **Precision Intelligence & Cost-Control Upgrades:**
   - Granular **1–10 lead rating scale** with distinct weights and adaptive search learning.
   - **Mandatory category outreach templates** with research-aligned `[...]` / `(...)` slot extraction.
   - **Single primary outreach draft + on-demand secondary platform drafting**.
   - **4-Stage Waterfall bulk CSV/paste lead import** (up to 200 leads/import) and expanded autonomous research capacity (up to 50 leads/run).

---

## 2. Technology Stack & Dependencies

| Layer | Technology | Exact Version / Spec | Role in MARCOM |
| :--- | :--- | :--- | :--- |
| **Runtime** | Node.js | `>= 22.12.0` | Server runtime, native `fetch`, `node:crypto`, `node:test`. |
| **Web Framework** | Next.js (App Router) | `16.3.8` (`--webpack`) | Full-stack React pages, API Route Handlers, `src/proxy.ts` edge/request gate, `after()` local background hooks. |
| **UI Library** | React / React DOM | `19.2.8` | Client components, interactive workspace views, drawers, modals. |
| **Styling** | Tailwind CSS + PostCSS | `v4` (`@tailwindcss/postcss`) | Utility styling with `@theme inline` custom design tokens (`src/app/globals.css`). |
| **Language** | TypeScript | `v5` (strict mode) | End-to-end static type safety (`npm run typecheck`). |
| **Database** | PostgreSQL (Neon / Netlify DB) | `@netlify/database ^2.0.1`, `pg ^8.23.1` | Authoritative relational store with branch-aware deploy previews on Netlify. |
| **ORM & Migrations** | Drizzle ORM / Drizzle Kit | `drizzle-orm ^0.45.4`, `drizzle-kit ^0.31.11` | Typed schema (`src/db/schema/*.ts`) and SQL migration generation (`netlify/database/migrations/`). |
| **Validation** | Zod + `zod-to-json-schema` | `zod ^4.6.5`, `zod-to-json-schema ^3.25.2` | Strict API request validation, LLM output schema enforcement, and JSON schema export. |
| **File Storage** | Netlify Blobs / Local FS | `@netlify/blobs ^11.1.4` | Stores raw uploaded brief binaries outside PostgreSQL (Blobs in prod, `storage/brief-sources/` locally). |
| **Document Parsing** | `pdf-parse`, `mammoth` | `pdf-parse ^2.4.5`, `mammoth ^1.13.0` | Extracts clean text from uploaded `.pdf` and `.docx` campaign briefs (plus native Google Docs & `.txt`/`.md`). |
| **Paid LLM & Search** | Perplexity, Google Gemini, OpenAI | REST APIs (native `fetch`) | Perplexity Search API (`/search` + `sonar` fallback), `gemini-2.5-flash` (briefs, research extraction, CSV triage, strategist), tiered `gpt-4o` (High-Fit 8–10 + rewrites) / `gpt-4o-mini` (1–7 + short social DMs). |
| **Free LLM & Search** | Groq, Exa AI | REST APIs (native `fetch`) | `openai/gpt-oss-20b` & `llama-3.3-70b-versatile` via rotating key pools; Exa neural search (`exa`). |
| **Integrations** | Notion API, Google OAuth 2.0 | REST OAuth 2.0 | Two-way Notion workspace sync; Google Sign-In for individual user accounts. |
| **Hosting & Async** | Netlify + Background Functions | `netlify/functions/research-worker-background.mts` | Next.js hosting, 15-minute async background workers with HMAC signatures, automated DB migrations on deploy. |
| **Testing & Linting** | `tsx` + `node:test`, ESLint 9 | `tsx ^4.23.15`, `eslint ^9` | 144 unit/contract tests across 29 files (`npm test`) + PostgreSQL integration suite (`npm run test:integration`). |

### Design System Tokens (`src/app/globals.css`)
- **Canvas & Surfaces:** Deep dark charcoal palette (`#08080c` background, `#0E1014`–`#171B22` elevated cards, subtle `#22262E` borders).
- **Typography:** `Inter` (UI sans-serif) and `Playfair Display` (editorial serif headings).
- **Semantic Accents:** Cyan (`#5ED3DF`) for active system/research states, Emerald (`#5BD69A` / `#8EE6B6`) for verified/qualified/personalized, Amber (`#F2C36B`) for review required, Violet (`#B1A6FF`) for intelligence/drafts, Coral (`#F28B82`) for rejections/warnings.

---

## 3. Complete Feature Inventory

### 3.1 Authentication, Access Modes, Guest Sandbox, Workspaces & Sharing

- **Access Modes (`src/auth/access-config.ts`, `src/proxy.ts`):**
  - `APP_ACCESS_MODE=local`: Development-only loopback mode (`127.0.0.1`, `localhost`, `::1`). Automatically authenticates as the seeded local pilot actor. Explicitly blocked in production/hosted builds (`NETLIFY=true` or `NODE_ENV=production`).
  - `APP_ACCESS_MODE=shared`: Hosted production mode. All private `/api/*` routes require a valid server-side session cookie; public pages and guest sandbox endpoints remain safely accessible.
- **Sign-In & Identity Options:**
  - **Shared Team Pilot Account:** One-time setup via `/bootstrap` protected by a temporary `AUTH_BOOTSTRAP_SECRET` (minimum 32 chars) and 16–128 char password requirement. Automatically designated as system admin.
  - **Individual Accounts (`POST /api/v1/auth/register`):** Self-service email + password registration that provisions a dedicated `personal` workspace for each user.
  - **Google OAuth 2.0 (`/api/v1/auth/google` & `/callback`):** Signed HMAC state tokens (10-min TTL) linking or provisioning a user + personal workspace.
- **Session & Request Security (`src/auth/session.ts`):**
  - Server-side sessions in `auth_sessions` with **8-hour idle timeout**, **24-hour absolute timeout**, and credential-version binding (rotating a password immediately invalidates old sessions).
  - Session tokens and CSRF tokens are stored only as HMAC-SHA256 hashes keyed by `AUTH_SECRET`. HTTPS deployments use `__Host-marcom_session` cookies.
  - Failed login attempts are recorded via keyed hashes in `auth_login_attempts` (never storing raw passwords, usernames, or IP addresses).
- **Anonymous Guest Sandbox (`src/auth/guest.ts`, `src/lib/guest-storage.ts`):**
  - Visitors can test MARCOM without signing in; campaigns and prospects are persisted locally in the browser (`localStorage`), completely isolated from team PostgreSQL data.
  - Strict server-side rate quotas stored in `guest_usage_quotas` (enforced via signed `__Host-marcom_guest` cookie + deterministic fallback fingerprint so omitting cookies cannot bypass limits):
    - **Research:** max **5 / day** and **15 / month**
    - **Personalization:** max **2 / day** and **5 / month**
  - Guests are permanently locked to **Free-tier AI models** (`Groq` + `Exa`).
- **Multi-Workspace & Project Sharing (`src/auth/permissions.ts`, `src/auth/workspaces.ts`, `src/auth/campaign-sharing.ts`):**
  - Users can belong to multiple workspaces (their own `personal` workspace plus `shared` team workspaces) and switch contexts via `/api/v1/workspaces/switch`.
  - Both workspace-level invitations (`/api/v1/workspaces/invitations`) and 1-click project-level sharing (`ShareProjectModal.tsx`, `/api/projects/[id]/invitations`) generate expiring, use-limited invite links (`/invite/[token]`).
  - **3-Role RBAC Matrix:**
    - **`owner`**: Full access — read, edit campaigns/research/personalization, delete campaigns, sync & connect/disconnect Notion, manage members/invitations, manage workspace settings.
    - **`editor`**: Read, edit campaigns/research/personalization, delete research entries, trigger Notion sync. Cannot delete campaigns, manage members, or connect/disconnect Notion.
    - **`viewer`**: Strictly read-only (`workspace:read`).

---

### 3.2 Admin-Controlled Paid AI Access & Model Registry

- **Why it exists:** Prevents newly registered or external users from incurring OpenAI, Perplexity, or Gemini API costs without explicit authorization.
- **Database Columns (`users` table):**
  - `is_admin` (`boolean`, default `false`)
  - `can_use_paid_models` (`boolean`, default `false`)
- **Admin Designation (`src/marcom/ai/tier.ts`):**
  - The MARCOM Shared Pilot account (`shared-pilot-*@invalid.local` / `LOCAL_USER_ID`) is automatically recognized as system admin (`isAdmin: true, canUsePaidModels: true`).
  - An optional `PILOT_ADMIN_EMAIL` env var provides a non-self-assignable fallback admin email.
  - Optional `PAID_AI_ALLOWLIST_EMAILS` env var grants paid model access to listed emails alongside database-approved users.
- **Admin Management UI (`src/components/workspace/AdminModelAccessPanel.tsx` on `/settings`):**
  - Visible **only** when logged in as an admin.
  - Lists all registered users via `GET /api/v1/admin/users` and lets admins toggle `can_use_paid_models` per user via `PATCH /api/v1/admin/users/[userId]`.
- **AI Model Access Showcase (`src/components/workspace/AiModelSelectorPanel.tsx` on `/settings`):**
  - Displays a clean read-only showcase of the platform's 7 registered models (with `FREE` vs `PAID` badges and account entitlement status) without exposing manual model switching to end users.
- **Backend 403 & Worker Enforcement (`enforceRequestedModelAccess` + `requestedByUserId`):**
  - Every LLM-invoking API route (`/api/analyze`, `/api/projects/[id]/research`, `/api/projects/[id]/batch-research`, `/api/projects/[id]/import-leads`, `/api/projects/[id]/enrich-leads`, `/api/projects/[id]/personalization`, and guest routes) validates the authenticated caller's PostgreSQL `can_use_paid_models` entitlement against the central `MODEL_REGISTRY` (fail-closed: unknown models default to `paid`). Unauthorized requests for paid models, paid tier, or Stage 4 deep research return `HTTP 403 Forbidden` with `code: "paid_model_forbidden"`.
  - Background jobs (`research.run.v1` and `research.import_waterfall.v1`) persist `requestedByUserId` in `jobs.payload` so the background worker always resolves paid entitlement against the actual caller — even on shared campaigns owned by an admin.

---

### 3.3 Brief Ingestion, Extraction & AI Brief Analyzer (Agent 1)

- **3-Stage Campaign Setup (`src/components/ui/BriefIntakeModal.tsx`):**
  1. **`UPLOAD`:** Upload `.pdf`, `.docx`, `.txt`, `.md` (stored safely via `stored_files` + Netlify Blobs/local storage), paste a public Google Docs link, or skip directly to manual entry.
  2. **`QUESTIONS`:** `POST /api/analyze` (`mode: 'prefill'`) extracts answers to 4 mandatory intake questions (`overview`, `goals`, `work`, `audience`), optional `constraints`, and a suggested project title. Advancing is blocked until all 4 mandatory fields are completed.
  3. **`REVIEW` (`CampaignConfigurationForm.tsx`):** Full structured synthesis produces a validated `StructuredBrief` JSON containing project objectives, primary CTA, target audiences (with explicit `entity_kind` and geography), qualification criteria, exclusions, preferred/excluded source domains, search keywords, and category outreach templates. Saving persists versioned rows across `campaigns`, `campaign_briefs`, `campaign_config_versions`, `campaign_field_definitions`, `search_plan_versions`, and `message_template_versions`.
- **Validation & Repair (`src/marcom/agents/brief-analyzer/analyzer.ts`):** Runs up to 1 automatic repair pass if deterministic validation (`validateStructuredBrief`) finds missing required fields or schema errors.

---

### 3.4 Autonomous Prospect Research (Agent 2) & Durable Job Queue

- **Bounded Research Dialog (`src/components/workspace/ResearchDialog.tsx`):**
  - Users choose a Target Audience and set the prospect count from **1 to 50** (supports `-`/`+` steppers as well as direct keyboard number entry, clamped to `1–50`).
- **Multi-Strategy Discovery (`src/marcom/agents/research/discovery.ts`):**
  - Rotates across **5 distinct search query strategies** per iteration (core direct query, directory/roster search, brief keyword search, secondary qualification/description search, industry ecosystem search), interleaved with preferred source domains and filtered against excluded domains.
  - Dynamically injects learned high-value keywords and strict negative filters from the user's 1–10 lead ratings.
- **Per-Prospect Deep Evidence Research (`src/marcom/agents/research/agent.ts`):**
  - Runs web searches for the candidate's official site, contact info, and requested social platforms.
  - **Organisation Key Contacts Discovery:** When researching an `organisation`, MARCOM runs a cached LLM role-suggestion call (`suggestContactRoles`) and two targeted contact searches (domain-scoped team/staff page search + people/LinkedIn search) to identify up to 6 named decision-makers inside the organisation.
  - **Template-Aligned Research Focus (`buildTemplateResearchFocusBlock`):** Extracts `[...]` and `(...)` detail cues from the target audience's active Category Outreach Template so the Research Agent actively hunts for verified facts that directly populate the future outreach draft.
  - **Deterministic Research QA (`src/marcom/agents/research/qa.ts`):** Verifies URLs/domains, enforces verbatim quote grounding against supplied search evidence, strips hallucinated contacts, computes evidence coverage, and skips duplicates against existing campaign prospects.
- **Durable Background Execution (`src/marcom/research/job-runner.ts` + `netlify/functions/research-worker-background.mts`):**
  - `POST /api/projects/[id]/batch-research` validates the request + `Idempotency-Key`, inserts `jobs` + `research_runs` inside one PostgreSQL transaction, and returns `202 Accepted` immediately.
  - On Netlify, dispatches the HMAC-signed `research-worker-background` function (up to 15-minute runtime). Locally, runs the identical runner inside Next.js `after()`.
  - Workers claim jobs with `FOR UPDATE SKIP LOCKED`, renew leases every `15s` (45s lease window), process micro-batches (**3 prospects / 90s time budget** per slice), persist each accepted prospect incrementally, check `cancel_requested_at` at every checkpoint, self-relay for remaining slices, and apply exponential retry delays (`30s`, `60s`, `120s`, max 3 attempts) on retryable provider errors.

---

### 3.5 4-Stage Waterfall Bulk Lead Import & On-Demand Enrichment

Designed specifically for analyzing pre-existing lead lists (spreadsheets, CRMs, partner directories) at minimal API spend (**capped at 200 leads per import**):

- **Input UI (`src/components/workspace/ImportLeadsDialog.tsx`, `src/marcom/research/csv-import.ts`):**
  - Supports **CSV file upload** (drag & drop or picker) OR **Paste from Google Sheets / Excel / raw lists**.
  - Auto-detects delimiters (`,`, `\t`, `;`, `|`), auto-maps 11 fuzzy column types (`name`, `organisation`, `role`, `email`, `website`, `linkedin`, `social`, `country`, `location`, `notes`, `entity_kind`), extracts inline emails/URLs from unstructured text, and deduplicates against existing project leads.
- **4-Stage Waterfall Pipeline (`src/marcom/research/import-waterfall.ts`):**
  - **Stage 1 — Direct Website Fetch ($0, Always On):** Concurrently fetches up to 6 user-supplied website URLs at a time (homepage + up to one `/contact` or `/about` subpage if text or email is missing). Strictly blocks SSRF/private IPs/localhost, skips walled social gardens (`linkedin.com`, `instagram.com`, `facebook.com`, `x.com`, etc.), caps response size (`260 KB`) and timeout (`5.5s`), and deterministically scrapes verified public emails and social profile links.
  - **Stage 2 — Batched Fit Analysis (Low Cost, Always On):** Evaluates leads in batches of **10 leads per LLM call** (`gemini-2.5-flash` on paid tier with `thinkingBudget: 0`; `Groq` on free tier). Outputs a **1–10 fit rating**, summary, extracted work/projects, rationale, and smart gap flags (`email` missing; `additional_research` only when a lead looks genuinely promising/high-potential yet lacks enough public detail to stamp its quality). Preserves all CSV-supplied emails and links verbatim.
  - **Stage 3 — Optional Targeted Email Lookup (OFF by default):** Runs **1 focused search + 1 cheap verbatim extraction pass** only for imported leads still missing an email after Stage 1 whose rating meets the user-configured minimum threshold (**7–10**, default `7`).
  - **Stage 4 — Optional Selective Deep Research Verification (OFF by default, Admin-Approved Paid Models Only):** Strictly locked to users with admin-approved `can_use_paid_models = true` (disabled in `ImportLeadsDialog` & row `More research` button, enforced with `403 Forbidden` on `/import-leads` & `/enrich-leads`, and re-checked in `job-runner.ts`). Runs the full Research Agent strictly for promising leads rated **7–10** (default `7`) that Stage 2 flagged as `needs_deeper_research`, skipping already-detailed leads and low-fit leads while preserving all CSV-supplied emails, URLs, and social profiles.
- **On-Demand Enrichment (`POST /api/projects/[id]/enrich-leads`):**
  - Users can run Stage 3 (`mode: 'find_emails'`) or Stage 4 (`mode: 'deep_research'`) later on any selected leads (up to 200), or click the row-level **More research** button directly on leads in the `Needs deeper research` waterfall filter.

---

### 3.6 Granular 1–10 Lead Rating Scale & Adaptive AI Search Learning

Defined centrally in [`src/marcom/research/rating-scale.ts`](file:///c:/Users/Asus/Downloads/marcom-automation-main/marcom-automation-main/src/marcom/research/rating-scale.ts) and injected into both the frontend UI tooltips and backend Discovery/Research prompts (`src/marcom/agents/research/search-learning.ts`):

| Score | Label | Signed Weight | Skip / Priority Cue | Behavioral Directive Given to AI Agents |
| :---: | :--- | :---: | :--- | :--- |
| **1** | Hard Exclude | `-1.00` | 100% skip — strict negative filter | Never search for, suggest, or qualify this type of lead under any circumstances. |
| **2** | Strong Exclude | `-0.95` | ~95% skip | Avoid almost entirely; only reconsider if nearly every other attribute is an exceptional match. |
| **3** | Soft Exclude / Rare Exception | `-0.90` | ~90% skip — rare exceptions only | Skip ~90% of the time; only viable when specific differentiating details justify an exception. |
| **4** | Below Threshold | `-0.72` | ~70–75% skip | Lean against; noticeable gaps or misalignment — deprioritize unless stronger leads are unavailable. |
| **5** | Borderline Acceptable | `-0.15` | Minimum viable — filler only | Acceptable as secondary/filler leads, but never optimize future search queries around this profile. |
| **6** | Baseline Good | `+0.20` | Normal pipeline fit | Solid, acceptable fit worth including in normal outreach pipelines at standard priority. |
| **7** | Strong Fit | `+0.50` | Favor over 5–6 leads | Clearly relevant lead with good alignment; actively favor similar profiles over 5–6 leads. |
| **8** | High-Priority Target | `+0.75` | Actively guide queries | Very strong match; actively use these patterns, roles, and niche signals to shape future queries. |
| **9** | Top-Tier Target | `+0.90` | Heavily weight sourcing | Near-ideal match; heavily weight these attributes when sourcing and ranking new leads. |
| **10** | Ideal Benchmark | `+1.00` | Gold standard — top priority | Prioritize finding lookalikes with these exact characteristics above all else. |

- **No Coarse Bucketing:** Rated past leads are injected individually with their exact numeric score, signed weight, behavioral directive, and user review notes (`1 != 3`, `5 != 7`, `8 != 10`).
- **Standardized Scale:** All AI-assigned research fit scores and CSV waterfall scores use this same **1–10 scale** (while internally storing `rating * 10` in legacy `fit.score` slots for backward-compatible sorting).

---

### 3.7 Prospects Workspace, Pipeline Statuses, Waterfall Filters & Exports

Implemented in [`src/components/workspace/views/ProspectsView.tsx`](file:///c:/Users/Asus/Downloads/marcom-automation-main/marcom-automation-main/src/components/workspace/views/ProspectsView.tsx) and [`src/marcom/research/status.ts`](file:///c:/Users/Asus/Downloads/marcom-automation-main/marcom-automation-main/src/marcom/research/status.ts):

- **7 Canonical Lead Statuses:** `To Review`, `Personalized`, `Sent`, `Engaged`, `Qualified`, `More Research`, and `Rejected` (synced to PostgreSQL `campaign_prospects.lead_status` and bidirectionally with Notion).
- **Waterfall Fit Filters (for unworked leads not yet Personalized / Sent / Engaged / Qualified / Rejected):**
  - **High fit** (rating `8–10`)
  - **Medium fit** (rating `5–7`)
  - **Low fit** (rating `1–4`)
  - **Needs deeper research** (flagged with `additional_research` unknown — replaces the row's `Personalize` button with a `More research` action button that triggers Stage 4 enrichment and re-categorizes the lead once complete)
  - *UI convention:* Pill labels intentionally omit numeric score ranges for clean presentation.
- **Single Active Category Rule:** Selecting any Status tab clears the Waterfall filter, and selecting any Waterfall filter clears the Status tab — only one view category can be active at a time.
- **Contextual Header Controls:**
  - `Sender details` button appears on `Personalized`, `High fit`, and `Medium fit`.
  - `Research configuration` button appears on `All`, `To review`, `More research`, `Low fit`, and `Needs deeper research`.
  - Neither appears on `Sent`, `Engaged`, `Qualified`, or `Rejected`.
- **Slide-Over Inspection Drawer & Exports:** Clicking any lead opens a full slide-over dossier drawer showing verified evidence citations, clickable source URLs, contact points, key contacts, 1–10 rating selector, and outreach drafts. Users can also export a complete **Markdown Prospect Intelligence Dossier** (`src/components/workspace/export-dossier.ts`) or monitor funnel metrics on `/analytics`.

---

### 3.8 AI Personalization (Agent 3), Templates & Multi-Channel Drafting

Implemented in [`src/marcom/agents/personalization/agent.ts`](file:///c:/Users/Asus/Downloads/marcom-automation-main/marcom-automation-main/src/marcom/agents/personalization/agent.ts) and [`src/marcom/agents/personalization/qa.ts`](file:///c:/Users/Asus/Downloads/marcom-automation-main/marcom-automation-main/src/marcom/agents/personalization/qa.ts):

- **Two-Model Pipeline:**
  1. **Model 1 (Strategist):** Audits contact routes (direct vs generic vs key contacts vs bot-trap/fake), ranks verified hooks with source IDs, identifies the concrete `recipient_incentive`, handles sparse/conflicting research honestly (capping confidence rather than inventing familiarity), and outputs a `StrategyDossier`.
  2. **Model 2 (Copywriter):** Drafts human, non-generic outreach following the structure *Relevant connection -> Recipient benefit -> Concrete opportunity -> Easy next step*.
- **Mandatory Category Outreach Templates (`PersonalisedTemplatesTab.tsx`):**
  - Each target audience category has an editable reference template (with reference subject line + body containing `[...]` or `(...)` contextual slots like `[specific detail about their work or organisation]`).
  - The Copywriter **always follows the category template structure**, preserves every confirmed campaign fact, date, figure, and official URL, and fills every `[...]` / `(...)` slot from verified research without leaving raw placeholders.
- **Single Primary Draft + On-Demand Secondary Platform:**
  - Initial personalization generates **only 1 primary outreach message** for the lead's best contact channel (defaults to **Email** whenever a verified email exists; otherwise chooses the best available channel such as Contact Form, LinkedIn, Instagram, etc.).
  - Stored in PostgreSQL `message_drafts` with `channel` and `is_primary` flags, preserving full immutable version history.
  - Inside the lead outreach view (`DraftsDrawer.tsx` / `DraftViewer.tsx`), users can click **"Generate for another platform"** (LinkedIn, Instagram, X, Facebook, WhatsApp, Contact Form, Email) to run a fast, channel-tailored secondary draft reusing the existing `StrategyDossier` without overwriting the primary draft.
- **Per-Lead Knobs & Reviewer Feedback Memory (`DraftFeedbackPanel.tsx`, `src/marcom/personalization/feedback.ts`):**
  - Users can tune per-lead tone (`professional`, `friendly`, `conversational`, `confident`, `persuasive`, `formal`), length (`very_short` 40–65w up to `detailed` 130–170w), depth, communication approach, explanation level, and CTA style.
  - Reviewers can enter freeform feedback or click quick chips (*"Make it shorter"*, *"Less flattering"*) and either **Save feedback** (conditions future project/category generations) or **Save & rewrite** (immediately rewrites the active draft and records a new immutable `message_drafts` version).
- **10-Rule Deterministic Outreach QA (`qa.ts`):**
  - Blocks awkward inbox greetings (*"Hi support team"*), cold-email clichés (*"came across your profile"*, *"explore synergies"*, *"fast-paced world"*), unsupported numeric claims, missing template facts, excess channel length, and **em-dashes (`—`) / en-dashes (`–`)**.
  - Runs up to **2 automatic self-correction passes** when severe QA errors are detected.

---

### 3.9 Two-Way Notion Integration

Implemented in [`src/marcom/integrations/notion/`](file:///c:/Users/Asus/Downloads/marcom-automation-main/marcom-automation-main/src/marcom/integrations/notion/):

- **OAuth Connection:** Users connect their Notion workspace via `/integrations` (`/api/integrations/notion/auth` -> `/callback`), isolated per workspace/session with persistent connection cookies.
- **Campaign Hub Structure (`builder.ts`, `sync.ts`):**
  - Creates (or recovers) a top-level Campaign Hub page containing the campaign brief summary and linked Notion databases for **Prospects**, **Sources**, and **Outreach Messages**.
- **Two-Way Delta Reconciliation:**
  - Pulls human changes made inside Notion (updated `Lead Status`, reviewer comments, manual edits) back into MARCOM PostgreSQL while pushing newly researched prospects, evidence citations, and personalized drafts out to Notion.
  - Batched cleanly to respect Netlify's 10-second synchronous route limit.

---

## 4. AI & Search Routing Architecture

All provider resolution is centralized in [`src/marcom/ai/provider-factory.ts`](file:///c:/Users/Asus/Downloads/marcom-automation-main/marcom-automation-main/src/marcom/ai/provider-factory.ts) and [`src/marcom/ai/model-registry.ts`](file:///c:/Users/Asus/Downloads/marcom-automation-main/marcom-automation-main/src/marcom/ai/model-registry.ts).

### Registered Models (`MODEL_REGISTRY`)

| Model ID | Provider | Tier | Allowed Tasks | Active Sweet-Spot Role |
| :--- | :--- | :---: | :--- | :--- |
| `openai/gpt-oss-20b` | Groq | `free` | Brief, Research, Personalization | Primary Free-tier LLM across all agents |
| `llama-3.3-70b-versatile` | Groq | `free` | Brief, Research, Personalization | High-capability Free-tier alternative |
| `gemini-2.5-flash` | Google Gemini | `paid` | Brief, Research, Personalization | Paid Brief Analyzer, Research JSON Extractor, Import Stage 2 Triage, Stage 3 Extractor, Personalization Model 1 (Strategist) |
| `gpt-4o-mini` | OpenAI | `paid` | Brief, Research, Personalization | Paid Copywriter for Standard/Medium-Fit leads (1–7/10) following category templates & short secondary social DMs (<280 chars) |
| `gpt-4o` | OpenAI | `paid` | Brief, Research, Personalization | Paid flagship Copywriter reserved for High-Fit VIP leads (8–10/10), human feedback rewrites & long-form High-Fit secondary drafts |
| `sonar-pro` | Perplexity | `paid` | Research | Optional premium override (`PAID_PERPLEXITY_RESEARCH_MODEL=sonar-pro`) |
| `sonar` | Perplexity | `paid` | Research | Paid live search fallback (`PERPLEXITY_SEARCH_MODE=sonar`) & secondary Research LLM fallback ($1/$1) |

### Task-by-Task Routing & Silent Fallback Matrix (Quality/Cost Sweet Spot)

| Task | Paid Tier Primary (`can_use_paid_models = true`) | Paid Tier Failover Chain | Free / Guest Tier (`can_use_paid_models = false`) |
| :--- | :--- | :--- | :--- |
| **Brief Prefill & Full Analysis** | Gemini `gemini-2.5-flash` (`thinkingBudget: 0`) | -> Free Groq (`openai/gpt-oss-20b`) | Groq (`openai/gpt-oss-20b`) |
| **Autonomous Research — Web Search** | Perplexity Search API (`/search`, fallback to `sonar`) + **$0 direct site `/contact` scrape** (skips extra org searches when verified email is found) | -> Configured Free Search (`exa` / `groq-browser`) | `SEARCH_PROVIDER` (`exa` default, `groq-browser`, or `fake`) |
| **Autonomous Research — Extraction LLM** | Gemini `gemini-2.5-flash` (`thinkingBudget: 0`, native JSON mode) | -> Perplexity `sonar` (`disable_search: true`) -> Free Groq | Groq (`research` key pool) |
| **Import Stage 1 (Website Fetch)** | Direct Server HTTP Fetch ($0) | — | Direct Server HTTP Fetch ($0) |
| **Import Stage 2 (10-Lead Batch Triage)** | Gemini `gemini-2.5-flash` (`thinkingBudget: 0`) | -> OpenAI `gpt-4o-mini` -> Free Groq | Groq (`research` key pool) |
| **Import Stage 3 (Email Lookup)** | Perplexity Search + Gemini `gemini-2.5-flash` | -> Exa Search + `gpt-4o-mini` / Groq | Exa Search + Groq |
| **Import Stage 4 (Selective Deep Research)** | Perplexity Search + $0 site scrape + Gemini `gemini-2.5-flash` | -> Perplexity `sonar` -> Exa + Groq | Exa Search + Groq |
| **Personalization Model 1 (Strategist)** | Gemini `gemini-2.5-flash` (`thinkingBudget: 0`) on every lead | -> Free Groq (`personalization` key pool) | Groq (`personalization` key pool) |
| **Personalization Model 2 (Copywriter)** | **Tiered OpenAI:** `gpt-4o` for High-Fit (8–10) & feedback rewrites · `gpt-4o-mini` for Standard (1–7) & short social DMs | -> Free Groq (`personalization` key pool) | Groq (`personalization` key pool) |

### Key Provider Resilience Features
- **Groq Dual Rotating Key Pools (`src/marcom/llm/key-pool.ts`):** Separates `research` keys (`GROQ_RESEARCH_API_KEY_1/_2`) from `personalization` keys (`GROQ_PERSONALIZATION_API_KEY_1/_2/_3`) with round-robin selection, per-key `Retry-After` cooldowns, a 4-second max wait cap (preventing serverless 504 timeouts), and automatic HTTP 413 payload shrinking (`shrinkPayloadFor413`).
- **Gemini 2.5 Flash `thinkingBudget: 0` (`src/marcom/llm/gemini.ts`):** Explicitly disables dynamic thinking tokens on `gemini-2.5-flash` so reasoning tokens never starve `maxOutputTokens` or cause timeouts during structured JSON extraction.
- **Perplexity Double-Billing Guard (`src/marcom/llm/perplexity-provider.ts`):** Because MARCOM already gathers numbered evidence via `PerplexitySearchProvider`, `PerplexityProvider` sends `disable_search: true` by default (retrying without it only if an endpoint returns HTTP 400), avoiding redundant search fees during extraction.
- **Silent Fallback Wrappers (`src/marcom/ai/fallback-providers.ts`):** If a paid provider key is missing, rate-limited, or temporarily unavailable, `FallbackLLMProvider` and `FallbackSearchProvider` log a structured warning and seamlessly fall back to the next tier so user workflows never crash.

---

## 5. Database Architecture (PostgreSQL + Drizzle ORM)

PostgreSQL is the single source of truth across **32 normalized tables** defined in `src/db/schema/` and evolved through **19 committed SQL migrations** in `netlify/database/migrations/`.

### Complete Table Inventory

| Schema Module (`src/db/schema/`) | Tables (32 Total) | Purpose & Ownership |
| :--- | :--- | :--- |
| **`identity.ts`** (7 tables) | `workspaces`, `users`, `auth_login_attempts`, `workspace_memberships`, `auth_sessions`, `guest_usage_quotas`, `workspace_invitations` | Multi-tenant workspaces (`personal`/`shared`), user accounts, `is_admin` & `can_use_paid_models` flags, password/SSO credentials, HMAC session/CSRF tokens, login rate-limit logs, workspace invites, and anonymous guest quota counters. |
| **`campaign.ts`** (9 tables) | `campaigns`, `stored_files`, `campaign_briefs`, `campaign_config_versions`, `campaign_field_definitions`, `search_plan_versions`, `message_template_versions`, `campaign_memberships`, `campaign_invitations` | Campaign metadata, uploaded brief file pointers (bytes in Blobs/local FS), immutable versioned briefs, approved campaign configs, dynamic prospect field definitions, search plans, category message templates, and project-level sharing/invites. |
| **`research.ts`** (11 tables) | `prospects`, `prospect_identifiers`, `contact_points`, `campaign_prospects`, `duplicate_candidates`, `jobs`, `job_items`, `research_runs`, `research_results`, `provider_operations`, `evidence_items` | Canonical people/organisations decoupled from campaign-specific review/status/1–10 ratings (`campaign_prospects`), hashed contact routes with named `contact_name`/`contact_role`, durable background job queue (`jobs`/`job_items`), raw vendor results, cited `evidence_items`, and AI/search cost & latency provenance (`provider_operations`). |
| **`personalization.ts`** (3 tables) | `personalization_settings`, `personalization_profiles`, `message_drafts` | Workspace-scoped sender identity & templates (`row_version` optimistic locking), per-prospect `StrategyDossier` projections, and immutable versioned outreach drafts supporting `channel` (`email`, `linkedin`, `instagram`, `x`, `facebook`, `whatsapp`, `contact_form`, `website_form`, `other`, `multi_channel`) and `is_primary`. |
| **`control.ts`** (2 tables) | `idempotency_records`, `audit_events` | Command deduplication (prevents duplicate research jobs or mutations on network retries) and structured audit trail for auth, role changes, approvals, and destructive actions. |

### Critical Persistence Invariants
1. **Workspace Isolation via Composite FKs:** Nearly every child table enforces composite foreign keys `(workspace_id, entity_id)` so cross-workspace data leaks are structurally impossible at the database level.
2. **Canonical vs. Campaign-Scoped Prospects:** A single person or organisation exists once in `prospects` and links into campaigns via `campaign_prospects` (unique on `(campaign_id, prospect_id)`). Human ratings (`lead_rating` 1–10), pipeline statuses (`lead_status`), and review notes live on `campaign_prospects`.
3. **Immutable Versioning:** Approved `campaign_config_versions`, `search_plan_versions`, and `message_drafts` are never overwritten in place; human edits or AI rewrites create the next version number and update `current_message_draft_id` / `active_config_version_id`.
4. **Contact Hashing:** `contact_points.value_hash` uses deterministic HMAC hashing keyed by `CONTACT_HASH_PEPPER` for safe deduplication across imports and searches.
5. **Migration Discipline (from `AGENTS.md`):**
   - Never edit a committed SQL migration that may already have been applied.
   - Always edit `src/db/schema/*.ts`, run `npm run db:generate`, review the SQL, and test via `npm run db:migrate` (local) or a Netlify Deploy Preview (hosted).
   - `npm run db:migrate` deliberately refuses `NETLIFY_DB_URL` so developers never accidentally run manual migrations against managed Netlify Database branches (Netlify applies `netlify/database/migrations/*.sql` automatically before publishing a deploy).

---

## 6. Complete Model Cost Breakdown & Usage Economics

> **Pricing Basis:** Published AI & Search API list prices verified as of December 2026. All figures below reflect **AI & Search model API costs only** (in USD — excluding web hosting/infrastructure) based on MARCOM's exact prompt sizes, token caps, search limits, and retry behavior in code.

### 6.1 Unit Pricing of AI & Search Models

| Service / Model | Pricing Model | Published Unit Rate (Dec 2026) | Used By MARCOM For |
| :--- | :--- | :--- | :--- |
| **Groq Free Tier** (`openai/gpt-oss-20b`, `llama-3.3-70b-versatile`) | Free tier (rate-limited: ~30 RPM, ~1,000 RPD, ~100K–200K TPD/key) | **$0.00** | All Free-tier & Guest LLM tasks + Paid silent fallback (amplified via rotating key pools) |
| **Google Gemini 2.5 Flash** (`gemini-2.5-flash`, `thinkingBudget: 0`) | Per token | **$0.30 / 1M input**, **$2.50 / 1M output** | Paid Brief Analyzer, Research JSON Extraction, Import Stage 2 Triage, Stage 3 Email Extraction, Personalization Strategist |
| **OpenAI GPT-4o** (`gpt-4o`) | Per token *(50% auto cache discount on repeated system prompt)* | **$2.50 / 1M input** ($1.25 cached), **$10.00 / 1M output** | Paid flagship Copywriter for High-Fit VIP leads (8–10/10), human feedback rewrites & long-form High-Fit secondary drafts |
| **OpenAI GPT-4o Mini** (`gpt-4o-mini`) | Per token | **$0.15 / 1M input**, **$0.60 / 1M output** | Paid Copywriter for Standard/Medium-Fit leads (1–7/10) following category templates, short social DMs (<280 chars) & triage fallback |
| **Perplexity Search API** (`/search`) | Per request (no token charge) | **$5.00 / 1,000 requests** ($0.005 / search) | Paid Autonomous Research discovery, prospect lookup, fallback org key contacts, Stage 3 email lookup |
| **Perplexity Sonar** (`sonar`) | Per token *(MARCOM passes `disable_search: true` on LLM calls)* | **$1.00 / 1M input**, **$1.00 / 1M output** | Paid secondary Research LLM fallback (if Gemini unavailable) & live search fallback (`PERPLEXITY_SEARCH_MODE=sonar`) |
| **Perplexity Sonar Pro** (`sonar-pro`) | Per token *(optional override only)* | **$3.00 / 1M input**, **$15.00 / 1M output** | Optional override via `PAID_PERPLEXITY_RESEARCH_MODEL=sonar-pro` (not used by default) |
| **Exa AI Search API** (`exa`) | Pay-as-you-go + **$10/mo free credits** | **$7.00 / 1,000 Auto searches** (+$1/1K pages highlights; ~$0.008–$0.017/search) | Free/Guest web search + Paid Search fallback (~600–1,200 free searches/mo within $10 credit) |
| **Direct Website Fetcher** (Stage 1) | Native HTTP fetch | **$0.00** | Free scraping of CSV-supplied websites & `/contact` pages |
| **Notion API & Google OAuth** | Official REST APIs | **$0.00** | Two-way Notion Hub sync & Google Sign-In |

---

### 6.2 Feature-by-Feature Model Cost Breakdown (Active Sweet-Spot Defaults)

| Feature / Workflow | What Runs Under the Hood (Actual Code Call Count) | Active Paid Sweet-Spot Cost | Free / Guest Tier Cost |
| :--- | :--- | :--- | :--- |
| **1. Brief Upload & Full AI Analysis** | File extraction ($0) + 1–2 `gemini-2.5-flash` calls (~5K in / ~2.5K out) | **~$0.008 – $0.015** per campaign brief | **$0.00** |
| **2. Autonomous Research — 1 Person Lead** | Amortized discovery + 1 Perplexity search ($0.005) + $0 direct site scrape + 1 `gemini-2.5-flash` extraction (~$0.0038) | **~$0.009 – $0.011** / lead | **$0.00*** (within Exa $10/mo free credit) |
| **3. Autonomous Research — 1 Organisation Lead** | 1 Perplexity search ($0.005) + $0 direct `/contact` scrape (skips extra 2 org searches ~60% of time when verified email found; avg 1.8 searches = $0.009) + 1 `gemini-2.5-flash` extraction ($0.0038) | **~$0.010 – $0.015** / lead | **$0.00*** (within Exa $10/mo free credit) |
| **4. Autonomous Research Batch (25 Leads)** | Mixed person/org discovery + $0 site scrape + Gemini extraction | **~$0.28 – $0.35** / batch | **$0.00*** |
| **5. Autonomous Research Max Batch (50 Leads)** | Mixed person/org discovery + $0 site scrape + Gemini extraction (max cap = 50) | **~$0.55 – $0.70** / batch | **$0.00*** |
| **6. CSV Bulk Import — Stages 1 & 2 (200 Leads, Default)** | 200 direct HTTP fetches ($0) + 20 batched `gemini-2.5-flash` calls (10 leads/call) | **~$0.15 – $0.20** for all 200 leads (~$0.0008/lead) | **$0.00** |
| **7. CSV Import Stage 3 — Missing Email Lookup (Optional)** | 1 Perplexity search ($0.005) + 1 `gemini-2.5-flash` extraction (~$0.0012), gated to leads rated >= 7/10 | **~$0.006** / enriched lead (~$0.30 for 50 leads) | **$0.00*** |
| **8. CSV Import Stage 4 — Selective Deep Research (Optional)** | Full Research Agent run (Perplexity Search + $0 site scrape + Gemini extraction) strictly on promising thin leads rated >= 7/10 | **~$0.011 – $0.014** / lead (~$0.25 for 20 leads) | **$0.00*** |
| **9. Full 200-Lead Selective Waterfall (Realistic Mix)** | 200 triage ($0.16) + 40 Stage 3 emails ($0.25) + 20 Stage 4 deep verifies ($0.25) | **~$0.65 – $0.75 total** *(~0.35¢/lead)* | **$0.00*** |
| **10. Primary Outreach Draft — High-Fit VIP (8–10/10)** | Model 1 Strategist (`gemini-2.5-flash`: ~$0.0038) + Model 2 Copywriter (`gpt-4o`: ~$0.014 with auto prompt cache) | **~$0.018** / VIP lead | **$0.00** |
| **11. Primary Outreach Draft — Standard Fit (1–7/10)** | Model 1 Strategist (`gemini-2.5-flash`: ~$0.0038) + Model 2 Copywriter (`gpt-4o-mini`: ~$0.001 following category template) | **~$0.005** / standard lead | **$0.00** |
| **12. Secondary Platform Draft (Short Social DM)** | Reuses saved Strategy Dossier (0 Strategist calls) + 1 short `gpt-4o-mini` call (<280 chars) | **~$0.0005** / DM (0.05¢) | **$0.00** |
| **13. Reviewer Feedback "Save & Rewrite"** | Always routed to flagship `gpt-4o` with saved feedback context | **~$0.014** / rewrite | **$0.00** |
| **14. Notion Sync, 1–10 Ratings, RBAC, Exports, Analytics** | Standard web/DB requests only (no AI calls) | **$0.00** | **$0.00** |

*\*Exa provides $10/month in free credits (~600–1,200 searches/mo). Once exceeded on Free Tier, Exa pay-as-you-go costs ~$0.02–$0.05 per researched lead.*

---

### 6.3 Monthly Model-Only Cost Scenarios (Active Sweet-Spot Defaults)

| Monthly Workload | Active Sweet-Spot Models (`Perplexity Search` + `$0 Scrape` + `Gemini 2.5 Flash` + Tiered `GPT-4o` / `4o-mini`) | Max-Budget Override (`PAID_OPENAI_MODEL=gpt-4o-mini`) | Free Tier (`Groq` + `Exa`*) |
| :--- | :---: | :---: | :---: |
| **Active Pilot Campaign** *(200 CSV + 100 researched + 200 drafts)* | **~$3.50 – $4.50 / mo** | **~$2.50 – $3.00 / mo** | **$0 / mo** |
| **1,000 Leads (800 CSV + 200 Research) + 700 Drafts** | **~$11 – $12.50 / mo** | **~$8 – $9 / mo** | **$0 – $5 / mo*** |
| **1,000 Leads (500 CSV + 500 Research) + 700 Drafts** | **~$13.50 – $15.50 / mo** *(under $16/mo!)* | **~$10.50 – $11.50 / mo** | **$0 – $12 / mo*** |
| **1,000 Leads (All Autonomous Research) + 700 Drafts** | **~$18 – $20 / mo** | **~$15 – $16.50 / mo** | **$15 – $30 / mo*** |

### 6.4 Optional Environment Overrides

1. **Force `gpt-4o-mini` for all copywriting:** Set `PAID_OPENAI_MODEL=gpt-4o-mini` to save another ~$3/mo on 700 drafts.
2. **Force `gpt-4o` for all copywriting (disable tiering):** Set `PAID_OPENAI_MODEL=gpt-4o`.
3. **Force Perplexity LLM for research extraction:** Set `PAID_PERPLEXITY_RESEARCH_MODEL=sonar` (or `sonar-pro`).
4. **Gate Paid Access via Admin Panel:** Keep `can_use_paid_models = false` for external or non-essential accounts so they stay on $0 Groq Free + Exa.

---

## 7. Repository Layout, App Pages & API Reference

### 7.1 High-Level Directory Map

```text
marcom-automation/
├── agents/                        # Externalized agent system prompts, rules, schemas & eval fixtures
│   ├── brief-analyzer/            # system-prompt.md, rules.md, schema.json, examples/test-01..10
│   ├── research/                  # system-prompt.md, evidence-system-prompt.md
│   ├── personalization/           # strategist-system-prompt.md, writer-system-prompt.md
│   └── shared/global-rules.md
├── docs/                          # Architecture, schema, auth bootstrap, product specs & this guide
├── netlify/
│   ├── database/migrations/       # 19 reviewed, sequential Drizzle SQL migrations + meta/
│   └── functions/
│       └── research-worker-background.mts  # 15-min signed async background worker
├── src/
│   ├── proxy.ts                   # Next.js 16 global request & session gate
│   ├── app/                       # App Router pages (17) and REST API route handlers (41)
│   ├── auth/                      # Sessions, RBAC, Google OAuth, guest quotas, invites, CLI scripts
│   ├── components/                # React UI: campaign/, home/, layout/, personalization/, research/, ui/, workspace/
│   ├── db/
│   │   ├── schema/                # 5 Drizzle schema files defining all 32 PostgreSQL tables
│   │   ├── repositories/          # 6 typed repository modules (campaign, research, research-job, personalization, stored-file, guest-quota)
│   │   └── client.ts / env.ts / migrate.ts / seed.ts / check.ts
│   ├── lib/guest-storage.ts       # Browser localStorage persistence for anonymous Guest Mode
│   └── marcom/                    # Core domain engine (completely decoupled from React UI)
│       ├── agents/                # Brief Analyzer, Research (discovery, planner, qa, search-learning), Personalization (agent, qa)
│       ├── ai/                    # model-registry.ts, tier.ts, provider-factory.ts, fallback-providers.ts
│       ├── ingestion/             # PDF/DOCX/Google Doc normalization + Blobs/local storage adapter
│       ├── integrations/notion/   # OAuth client, DB/page builders, two-way delta sync engine
│       ├── llm/                   # Groq (+ key-pool), Gemini, OpenAI, Perplexity providers
│       ├── memory/                # Server store abstraction & contextual memory retrieval
│       ├── personalization/       # Request contracts, feedback memory engine, presentation helpers
│       ├── research/              # 1-10 rating scale, CSV parser, Stage 1 direct fetcher, 4-stage waterfall, job runner, statuses
│       ├── schemas/               # Zod v4 contracts (StructuredBrief, ResearchRecord, Personalization, Ingestion)
│       ├── search/                # SearchProvider interface + Perplexity, Exa, Groq-browser, Fake adapters
│       └── validation/            # Deterministic brief & campaign configuration validators
├── netlify.toml                   # Build command, background function bundle includes, secrets-scan omit list
├── drizzle.config.ts              # Points Drizzle Kit to src/db/schema & netlify/database/migrations
├── AGENTS.md                      # Mandatory Next.js 16 & PostgreSQL migration rules for coding agents
└── package.json                   # Scripts & dependencies
```

### 7.2 Application Pages (`src/app/`)

| Route | Purpose |
| :--- | :--- |
| `/` | **Home** dashboard (active project overview, quick actions, workflow visualizer, recent activity) |
| `/prospects` | Primary **Prospects** workspace (Status tabs, Waterfall filters, Import CSV, Run Research, slide-over dossier, Personalize, Notion sync) |
| `/overview` | Editable **Campaign Configuration** (objectives, target audiences, qualification criteria, source preferences, Category Outreach Templates) |
| `/analytics` | Campaign funnel metrics & per-target breakdown |
| `/integrations` | Notion OAuth connection status & workspace sync management |
| `/settings` | Team & Workspace Management, Admin Paid Model Access panel (admin-only), AI Model Access Showcase, Sender Details, Danger Zone (delete campaign) |
| `/login` | Sign-In (Shared Pilot / Email+Password / Google OAuth), Create Account, or Continue as Guest |
| `/bootstrap` | One-time production setup page for the initial Shared Team Pilot credential |
| `/invite/[token]` | Invitation acceptance page for workspace & project sharing links |
| `/projects`, `/projects/[id]`, `/projects/[id]/research`, `/projects/[id]/research/[recordId]`, `/research`, `/review`, `/outreach`, `/database` | Project-scoped and specialized workflow routes supported by the shared `AppShell` and `WorkspaceContext` |

### 7.3 Complete API Route Map (`src/app/api/` — 41 Routes)

| Domain | Endpoints | Description |
| :--- | :--- | :--- |
| **Auth & Bootstrap** | `GET/POST/DELETE /api/v1/auth/session`, `POST /api/v1/auth/register`, `GET /api/v1/auth/google`, `GET /api/v1/auth/google/callback`, `POST /api/internal/v1/auth/bootstrap` | Session status/login/logout, user registration, Google OAuth flow, one-time pilot credential bootstrap. |
| **Admin Model Access** | `GET /api/v1/admin/users`, `PATCH /api/v1/admin/users/[userId]` | Admin-only user directory and per-user `can_use_paid_models` permission toggle. |
| **Workspaces & Invites** | `GET/POST /api/v1/workspaces`, `PATCH/DELETE /api/v1/workspaces/[id]`, `POST /api/v1/workspaces/switch`, `GET /api/v1/workspaces/members`, `PATCH/DELETE /api/v1/workspaces/members/[membershipId]`, `GET/POST /api/v1/workspaces/invitations`, `DELETE /api/v1/workspaces/invitations/[invitationId]`, `GET/POST /api/v1/invitations/[token]` | Multi-workspace CRUD, context switching, RBAC member management, and token invitation preview/acceptance. |
| **Projects & Project Sharing** | `GET /api/projects`, `POST /api/projects/create`, `GET/PATCH/DELETE /api/projects/[id]`, `GET /api/projects/[id]/members`, `PATCH/DELETE /api/projects/[id]/members/[userId]`, `GET/POST /api/projects/[id]/invitations`, `DELETE /api/projects/[id]/invitations/[invitationId]` | Campaign CRUD, cascade deletion, and project-level collaborator invites & roles. |
| **Brief Extraction & Analysis** | `POST /api/extract`, `POST /api/analyze`, `GET /api/source-files/[id]` | File/URL text extraction, AI prefill & full StructuredBrief synthesis, authenticated stored brief download. |
| **Research, Bulk Import & Enrichment** | `GET/POST /api/projects/[id]/research`, `GET/PATCH/DELETE /api/projects/[id]/research/[recordId]`, `GET/POST/DELETE /api/projects/[id]/batch-research`, `POST /api/projects/[id]/import-leads`, `POST /api/projects/[id]/enrich-leads` | Lead listing/review/1–10 rating/status updates, async batch research (1–50 leads, poll & cancel), 4-stage CSV waterfall import (1–200 leads), on-demand Stage 3/4 enrichment. |
| **Personalization** | `GET/POST/PATCH/DELETE /api/projects/[id]/personalization` | Campaign sender settings, category templates, primary draft generation, on-demand secondary platform drafts, manual edits, and reviewer feedback rewrites. |
| **Guest Sandbox** | `GET /api/v1/guest/quota`, `POST /api/v1/guest/research`, `POST /api/v1/guest/personalization` | Quota-enforced, free-tier-locked endpoints for anonymous browser-local guest sessions. |
| **Notion Integration** | `GET /api/integrations/notion/auth`, `GET /api/integrations/notion/callback`, `GET /api/integrations/notion/status`, `POST /api/integrations/notion/disconnect`, `POST /api/projects/[id]/notion/sync` | Notion OAuth lifecycle and two-way Campaign Hub delta sync. |
| **Activity & Notifications** | `GET /api/activity`, `GET /api/notifications` | Workspace activity feed and real-time job/review notifications. |

---

## 8. Environment Variables, Local Setup & Deployment

### 8.1 Environment Variables Reference

| Variable | Required? | Default / Values | Purpose |
| :--- | :---: | :--- | :--- |
| `DATABASE_URL` | Local / Self-hosted | PostgreSQL URI | Local writable Postgres connection used by `npm run dev` & `npm run db:migrate`. |
| `NETLIFY_DB_URL` | Auto on Netlify | Injected by Netlify | Branch-aware managed PostgreSQL URL resolved via `@netlify/database`. Never run `db:migrate` against this. |
| `CONTACT_HASH_PEPPER` | Required | 32+ char secret | Keys deterministic HMAC hashes for `contact_points.value_hash`. Must stay constant per DB. |
| `AUTH_SECRET` | Required in prod | 32+ char secret | Signs sessions, CSRF tokens, guest cookies, OAuth state, and background worker payloads. |
| `APP_ACCESS_MODE` | Required in prod | `local` \| `shared` | Must be `shared` on Netlify/production (`local` is blocked in hosted builds). |
| `APP_ORIGIN` | Required in prod | e.g. `https://marcom-automation.netlify.app` | Validates CSRF origins and controls `__Host-` HTTPS cookie flags. |
| `AUTH_BOOTSTRAP_SECRET` | Temporary (1st deploy) | 32+ char secret | Enables `/bootstrap` once to create the Shared Team Pilot account; remove immediately afterward. |
| `GROQ_API_KEY` *(+ optional `GROQ_RESEARCH_API_KEY_1/_2`, `GROQ_PERSONALIZATION_API_KEY_1/_2/_3`)* | Required | Groq key(s) | Free-tier LLM pool and silent fallback for all agents. |
| `SEARCH_PROVIDER` | Recommended | `exa` \| `fake` \| `groq-browser` | Free-tier & fallback search engine (`fake` runs offline with $0 spend). |
| `EXA_API_KEY` | If `SEARCH_PROVIDER=exa` | Exa key | Neural web search for free tier and paid fallback. |
| `SEARCH_MAX_RESULTS` / `SEARCH_TIMEOUT_MS` | Optional | `50` / `15000` | Global search caps & request timeout. |
| `PERPLEXITY_API_KEY` | For Paid Research | Perplexity key | Powers paid Perplexity Search API + `sonar-pro` research LLM. |
| `GEMINI_API_KEY` | For Paid Briefs/Triage/Strategy | Google AI key | Powers `gemini-2.5-flash` for briefs, Stage 2 triage, Stage 3 extraction, and Strategist. |
| `OPENAI_API_KEY` | For Paid Copywriting | OpenAI key | Powers `gpt-4o` (Copywriter) and `gpt-4o-mini` (triage fallback). |
| `PAID_GEMINI_MODEL` / `PAID_OPENAI_MODEL` / `PAID_PERPLEXITY_MODEL` / `PAID_PERPLEXITY_RESEARCH_MODEL` / `PERPLEXITY_SEARCH_MODE` | Optional | `gemini-2.5-flash` / `gpt-4o` / `sonar` / `sonar-pro` / `search` | Zero-code model overrides for cost or quality tuning. |
| `PILOT_ADMIN_EMAIL` / `PAID_AI_ALLOWLIST_EMAILS` | Optional | Email(s) | Optional env fallback for system admin and comma-separated paid AI email allowlist. |
| `BRIEF_FILE_STORAGE` / `NETLIFY_BLOBS_REGION` | Optional | Auto (`netlify-blobs` on Netlify, `local` locally) / `us-east-2` | Selects binary storage backend for uploaded campaign briefs. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_REDIRECT_URI` | For Google Sign-In | OAuth credentials | Enables "Continue with Google" on `/login`. |
| `NOTION_CLIENT_ID` / `NOTION_CLIENT_SECRET` / `NOTION_REDIRECT_URI` | For Notion Sync | OAuth credentials | Enables Notion Campaign Hub sync on `/integrations`. |
| `AUTH_INTEGRATION_DATABASE_URL` | Testing only | Disposable PG URI | Disposable database for `npm run test:integration` (never point at prod). |

> **Netlify Secrets Scanner:** Non-secret configuration keys (`APP_ACCESS_MODE`, `APP_ORIGIN`, `SEARCH_PROVIDER`, `PAID_*_MODEL`, `NOTION_CLIENT_ID`, `GOOGLE_CLIENT_ID`, etc.) are explicitly whitelisted in `netlify.toml` under `SECRETS_SCAN_OMIT_KEYS` so Netlify builds do not fail false-positive secret scans.

### 8.2 Local Development Quickstart

```powershell
# 1. Install dependencies (Node.js >= 22.12.0)
npm install

# 2. Create local environment file and fill required keys
Copy-Item -LiteralPath '.env.example' -Destination '.env.local'

# 3. Prepare local PostgreSQL (only when using DATABASE_URL)
npm run db:migrate
npm run db:seed
npm run db:check

# 4. Optional: verify search provider connectivity
npm run search:smoke

# 5. Start Next.js dev server at http://127.0.0.1:3000
npm run dev
```

### 8.3 Verification & Quality Gates

Run these commands before committing or opening a pull request:

```powershell
npm test              # 144 unit & contract tests (no live AI/search calls required)
npm run typecheck     # Strict TypeScript check (tsc --noEmit)
npm run lint          # ESLint v9 + eslint-config-next
npm run build         # Production Next.js webpack build check
```

### 8.4 Production Deployment on Netlify

1. Connect the GitHub repository (`main` branch) to Netlify with build command `npm run build` (already declared in `netlify.toml`).
2. Attach **Netlify Database** (auto-injects branch-aware `NETLIFY_DB_URL`) and ensure **Netlify Blobs** is enabled.
3. Configure all production environment variables (`APP_ACCESS_MODE=shared`, `APP_ORIGIN`, `AUTH_SECRET`, `CONTACT_HASH_PEPPER`, AI/search/OAuth keys).
4. Push to a PR / deploy preview first to verify any new SQL migrations in `netlify/database/migrations/` on an isolated preview database branch before merging to `main`.
5. On a brand-new deployment, temporarily set `AUTH_BOOTSTRAP_SECRET`, visit `https://<your-site>/bootstrap` to create the Shared Team Pilot admin credential, then remove `AUTH_BOOTSTRAP_SECRET` and redeploy.

---

## 9. Developer Handover: Adding New Features & Critical Gotchas

### How to Safely Add Common Extensions

- **Adding a Database Field or Table:**
  1. Read `docs/database-schema.md` and the owning file under `src/db/schema/`.
  2. Edit the Drizzle table definition in `src/db/schema/*.ts` (include workspace-scoped composite FKs and `CHECK` constraints where appropriate).
  3. Run `npm run db:generate` and carefully inspect the generated file in `netlify/database/migrations/`. **Never modify an older applied migration.**
  4. Update the corresponding repository under `src/db/repositories/` and add a focused test.
- **Adding a New AI Model or Provider:**
  1. Register the model with explicit `tier: 'free' | 'paid'` and `tasks` in `src/marcom/ai/model-registry.ts`.
  2. Implement `LLMProvider` (`src/marcom/llm/provider.ts`) if introducing a new vendor, and wire it inside `src/marcom/ai/provider-factory.ts` wrapped in `FallbackLLMProvider`.
  3. Add routing & 403 entitlement tests to `src/marcom/ai/ai-tier-routing.test.ts`.
- **Adding a New API Route:**
  1. Always authorize via `authorizeCampaignRequest` or `authorizeWorkspaceRequest` (never trust client-supplied user IDs, workspace IDs, or model tiers).
  2. If the route calls an LLM or Search provider, call `enforceRequestedModelAccess(...)` and return `gate.response` on failure (`403`).
  3. Validate request payloads strictly with `zod` (`z.strictObject` where appropriate) and wrap multi-table writes in a single DB transaction.
- **Adding a New Outreach Channel:**
  1. Ensure the channel key is allowed in `OutreachPlatformChannelSchema` (`src/marcom/schemas/personalization.ts`) and the PostgreSQL `message_drafts_channel_check` constraint (`src/db/schema/personalization.ts` + new migration if adding a brand-new channel enum).
  2. Add platform formatting rules in `buildChannelSpecificPromptGuidance` (`src/marcom/agents/personalization/agent.ts`) and expose the option in `DraftsDrawer.tsx` / `DraftViewer.tsx`.

### Critical Production Gotchas (Lessons Learned)

1. **NEVER import `next/server` inside modules reachable by Netlify Background Functions:** `netlify/functions/research-worker-background.mts` is bundled as a standalone ESM function outside the Next.js server runtime. Importing `NextResponse` from `next/server` inside shared files like `src/marcom/ai/tier.ts` will crash background research jobs at runtime on Netlify! Always use the standard Web `Response.json(...)` API in shared domain modules.
2. **Next.js 16 Breaking Changes (`AGENTS.md`):** This codebase uses Next.js `16.3.8`, which uses `src/proxy.ts` (instead of legacy `middleware.ts`), async route `params` (`await params`), and `after()` for post-response local work. Consult `node_modules/next/dist/docs/` before writing new Next.js APIs.
3. **Synchronous Route Timeouts vs. Background Workers:** Netlify synchronous Next.js routes time out quickly (~10–26s depending on plan/gateway). Any multi-lead research, bulk import, or multi-lead enrichment MUST go through the PostgreSQL `jobs` queue -> `research-worker-background.mts` (15-minute runtime) with micro-batch self-relay.
4. **Local `.env.local` Database Pitfall:** If `.env.local` contains a stale `NETLIFY_DB_URL` pointing to an older Netlify dev branch, newer columns (like `users.is_admin` / `can_use_paid_models`) may not exist on that branch, causing login errors locally. Always use a local `DATABASE_URL` updated via `npm run db:migrate` for local development, or sync your Netlify dev branch.
5. **Strict Copywriting Guardrail:** Never introduce em-dashes (`—`) or en-dashes (`–`) in outreach templates, prompt examples, or copy generators — MARCOM's QA validator and brand rules explicitly forbid them.
6. **Windows PowerShell Contributors:** Use `;` instead of `&&` on PowerShell 5, invoke `npm.cmd` / `npx.cmd` when needed, and always pass `-LiteralPath` when operating on Next.js dynamic route paths containing brackets (such as `src/app/api/projects/[id]/...`).
