---
name: cogikyo
description: Use when work or decisions touch Cullyn's homelab, home network, Cloudflare zones, NAS, hosts (costello, edge, neumann, abbott, apps, analytics), deploys on his apps host or how it runs LeadPier previews, cogictl, kiln, porter, vagariOS, hgmx.dev, cullyn.dev, alrodriguez.studio, cogikyo.com, his apartment audio and voice project, or OpenCode Sessions features in the TUI or Lab client. Also use when he asks to buy a web domain, for any project.
---

# Cogikyo

This skill only says where to look; cogikyo's facts live in `~/cogikyo` and change too fast to copy here.
Read the `~/cogikyo` source that covers the task before stating a fact or acting.
Re-measure a fact before acting on it unless you measured it in this session.

Place by **domain**: dotfiles holds the desktop you'd want on any machine; homelab, apartment, devices, and apps belong in `~/cogikyo`, even on costello.
Build an artifact for cogikyo inside an hgmx app under `~/apps`, either a new app or a module in an existing one, unless Cullyn asks for something else.

## Where to look

- Read `~/cogikyo/AGENTS.md` before editing `~/cogikyo`, running `cogictl`, or restarting a cogikyo service from another directory.
  - Its approvals and push rules govern cogikyo work from any directory, though they load only in sessions opened there.
- The knowledge base is `~/cogikyo/docs/`:
  - `README.md` indexes it.
  - `AGENTS.md` defines its source tags and which page owns each fact.
  - `sessions.md` names the session that owns each concern.
- To buy a web domain for any project, follow **Buying a domain** in `network.md` there.
- `rg` the docs for a term and read the matching section; read a whole file only when the task needs all of it.

## OpenCode Sessions

These terms name the surfaces of OpenCode Sessions work:

- **Server** is the OpenCode backend, and the **TUI** is its terminal UI.
- **Lab** is the site lab.cogikyo.com, and the **Lab client** is its web UI for OpenCode sessions.
  - Mobile and desktop are the Lab client's layouts, not separate clients, and they can differ.
  - "Lab client" alone covers both layouts.
- The **Bridge** carries data and actions between OpenCode and Lab.

A Sessions change usually affects both the TUI and the Lab client, so check its impact on each and address the affected surfaces; neither UI has to copy the other.
The repo you start in does not settle scope.
From either side, read the relevant sections of `~/cogikyo/docs/bridge-contract.md`, then inspect the matching paths on the other side:

- **TUI and Server plugins:** read the matching section of `~/dotfiles/config/opencode/plugins/README.md` ([Sessions](../../../plugins/README.md#sessions) for the pickers), then inspect the plugin source.
- **Lab client:** `~/apps/lab.cogikyo.com/AGENTS.md` for owners and the file map, then Sessions source such as `views/pages/sessions/` and `routes/sessions.go`.
- The contract's `dot:`, `lab:`, and `cog:` locators name the paths on each side.

Edit each repo only as its own `AGENTS.md` allows; reading the other side grants no edit rights there.

## Mail

Unless you are **Cogikyo Scribe**, mail decisions, measured facts, plans, and designs about cogikyo concerns to that session with `mail`, kind `info`, as each lands; do not wait for session end.
Include the session ID and message seq, a date, and a tag kind: `Cullyn`, `measured`, or `inferred`.
Use a session ID plus message seq or a repo path as the durable source; never make `/tmp` or scratch paths the home of KB material or its source.

For **LeadPier**, mail only durable how-to-host facts about the apps host: `cogictl`, systemd units, preview domains, routing, and `pier` binary path or host invocation.
Never mail deploy records (what preview runs now or when it changed) or LeadPier decisions and approvals, _because Gitea issues and LeadPier sessions already hold them_.
Never mail LeadPier internals: branches and SHAs, schema and DDL, data and row counts, accounts and people, product bugs or QA findings, or LeadPier feature plans.

**Cogikyo Scribe** is the single writer for `~/cogikyo/docs/`; never edit it from another session.
