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

## People working on this

- Dashboard + Xero functions: Lachy, usually via Claude.
- `inbound-email` / `extract-pdf` / `save-pdf-upload`: Tom.

Both push to this same repo — don't deploy separately.

## Commit author (important — or Netlify refuses to deploy)

Netlify's free plan only builds commits to this private repo from verified team
members. Commits must be authored by a GitHub account that belongs to the Netlify
team (e.g. `lachygee`, via the repo-local git email
`364389915+lachygee@users.noreply.github.com`), and must NOT carry
`Co-Authored-By:` trailers for anyone outside the team (e.g. Claude) — otherwise
the deploy fails with "Build blocked: Unrecognized Git contributor".

## Hidden features

`XERO_ENABLED` and `MATERIALS_ENABLED` flags near the top of the script in
`index.html` are `false` for now; set to `true` to bring those features back.
