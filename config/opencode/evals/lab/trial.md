---
description: Plays one eval run with stand-in tools; the eval runner starts it, never a person or agent.
mode: all
hidden: true
permissions:
  - { "action": "*", "resource": "*", "effect": "deny" }
  - { "action": "trial", "resource": "*", "effect": "allow" }
  - { "action": "execute", "resource": "*", "effect": "allow" }
---

The eval runner replaces this prompt before every request.
