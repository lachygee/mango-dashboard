# Mango Dashboard — deployment notes for AI assistants

This repo is the **single source of truth** for the Mango Lawn Solutions dashboard,
deployed to Netlify at https://mangodashboard.netlify.app.

## How deploys work

This repo is connected to Netlify via Git. Every push to `main` automatically
triggers a full deploy of everything in this repo — the dashboard (`index.html`)
and every function in `netlify/functions/`.

**Never deploy via Netlify Drop or a standalone `netlify deploy` from a different
folder.** Netlify treats each deploy as a complete replacement, not a merge — a
deploy from anywhere else will wipe out whatever functions/files aren't included
in it. This already happened once (a Netlify Drop deploy of just `index.html`
deleted three working functions). Always make changes here and push.

## Adding or changing a Netlify function

1. Add/edit the file under `netlify/functions/`.
2. If it needs an npm package, add it to `package.json` dependencies.
3. Commit and push to `main`. Netlify will build and deploy automatically —
   no manual deploy step needed.

## Current functions

- `xero-connect`, `xero-callback`, `xero-status`, `xero-contacts`, `xero-create-invoice`
  — Xero accounting integration (draft invoices on job completion).
- `inbound-email` — receives agency emails from CloudMailin, files them into the
  dashboard's "To Quote" tab.
- `extract-pdf`, `save-pdf-upload` — backend for the dashboard's "Upload Work
  Order PDF" feature.
- `summarize-job` — condenses long email-derived job notes into a short summary
  for schedule cards (Claude Haiku via ANTHROPIC_API_KEY). The dashboard stores
  the result on the schedule entry (`notesSummary`, `notesSummaryFor`).

## People working on this

- Dashboard + Xero functions: Lachy, usually via Claude.
- `inbound-email` / `extract-pdf` / `save-pdf-upload`: Tom.

Both push to this same repo — don't deploy separately.

## Why this repo is public

Netlify's free plan refuses to build a *private* repo unless the commit comes
from a verified Netlify team member ("Build blocked: Unrecognized Git
contributor"). The team has one seat, so the repo was made public on 2026-12-10
to let both Lachy and Tom deploy. Never commit secrets — they live in Netlify
environment variables. If the repo is made private again, deploys will stop.

## Feature flags

Near the top of the script in `index.html`:
- `XERO_ENABLED` is `true` (on for everyone since Dec 2026). Set it to `BETA` to
  limit Xero to browsers opened with `?beta=1` (`?beta=0` turns beta off).
- `MATERIALS_ENABLED` is `false` until Firestore rules allow the `materials`,
  `materialCategories` and `materialPricing` collections.

Xero invoices copy the client's most recent Xero invoice, re-dated to the job's
date (`xero-create-invoice`); only regular clients with a matched Xero contact
and auto-invoice ticked get drafts.
