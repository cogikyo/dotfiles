---
name: cogikyo
description: Use when work or decisions touch Cullyn's homelab, home network, Cloudflare zones, NAS, hosts (costello, edge, neumann, abbott, apps, analytics), deploys on his apps host or how it runs LeadPier previews, cogictl, kiln, porter, vagariOS, hgmx.dev, cullyn.dev, alrodriguez.studio, cogikyo.com, or his apartment audio and voice project.
---

# Cogikyo

Place by **domain**: dotfiles holds the desktop you'd want on any machine; homelab, apartment, devices, and apps belong in `~/cogikyo`, even on costello.

Build an artifact for cogikyo inside an hgmx app under `~/apps`, either a new app or a module in an existing one, unless Cullyn asks for something else.
For a cogikyo.com site with `park = false`, kiln ships an eligible master tip with no ack; read **apps sites** in `/home/cullyn/cogikyo/skills/running/SKILL.md` to check that it serves.

The knowledge base is `/home/cullyn/cogikyo/docs/`; read its `AGENTS.md` for the rules, source tags, and owner map.
Read the relevant KB docs before stating or guessing host facts, and re-measure a fact before acting unless measured in your own session.

Unless you are **COGIKYO SCRIBE**, mail decisions, measured facts, plans, and designs about cogikyo concerns to that session with `mail`, kind `info`, as each lands; do not wait for session end.
Include the session ID and message seq, a date, and a tag kind: `Cullyn`, `measured`, or `inferred`.
Use a session ID plus message seq or a repo path as the durable source; never make `/tmp` or scratch paths the home of KB material or its source.

For **LeadPier**, mail only durable how-to-host facts about the apps host: `cogictl`, systemd units, preview domains, routing, and `pier` binary path or host invocation.
Never mail deploy records (what preview runs now or when it changed) or LeadPier decisions and approvals, _because Gitea issues and LeadPier sessions already hold them_.
Never mail LeadPier internals: branches and SHAs, schema and DDL, data and row counts, accounts and people, product bugs or QA findings, or LeadPier feature plans.

**COGIKYO SCRIBE** is the single writer for `/home/cullyn/cogikyo/docs/`; never edit it from another session.
