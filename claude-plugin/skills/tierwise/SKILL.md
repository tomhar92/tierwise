---
name: tierwise
description: Use when the user mentions tierwise, model routing, or why a turn ran on haiku, sonnet, opus or fable; when they ask about a router note, the tierwise status line, its spend report or ledger; or when they want to see or change a tierwise setting (ROUTER_*, TYPESAFE_*). This session was started through tierwise.
---

# tierwise

This session runs through tierwise, a local proxy that picks the model tier for
each turn so cheap turns do not pay for a bigger model. It never changes your
messages: it only chooses the model (and adjusts the request to fit it).

## Run its commands

Run tierwise with the command in `$TIERWISE_COMMAND`, which the launcher sets so it
works however tierwise was started (`npx`, a global install or a clone). Do not
assume `tierwise` is on the PATH. The value contains quoted paths, so run it
through `eval`:

```bash
eval "$TIERWISE_COMMAND config list"
```

- `config list`: every setting, its value and where it comes from (`env`, `file`
  or `default`). Secrets are masked.
- `config get KEY`: the effective value. `config set KEY VALUE` stores one.
  `config unset KEY` removes one. `config path` prints the file.
- `report [--since 1d|--today]`: what routing cost and saved.
- `reset` archives the ledger and starts a new one: ask first.

Use these commands, not a hand edit of `~/.tierwise/config.json`: they validate
the value and keep the file private (owner-only).

## Rules

- An exported environment variable overrides the stored value, so after a `set`
  check `config get KEY`: if the source is `env`, the file value is not the one
  in effect.
- A change applies the next time tierwise starts. Tell the user to restart it.
- Never read, print or ask for the API key (`TYPESAFE_API_KEY`). If it has to
  change, tell the user the command to run themselves.
- Stored settings are plain strings; tiers are `haiku`, `sonnet`, `opus` and
  `fable`.

## Common questions

- **"Why is everything on haiku?" / "routing haiku to haiku":** the router may only
  use tiers from `ROUTER_MIN_TIER` up to `ROUTER_MAX_TIER`. If both are the same,
  nothing is routed. Check both with `config get`; `config unset ROUTER_MAX_TIER`
  removes a cap (the launcher then caps at opus by default).
- **"What is the note under the reply?":** a router note says the router moved the
  conversation to another tier (with the `/model` command to go back), or, with
  `ROUTER_UPGRADE_MODE=suggest`, that a higher tier may suit the work.
- **"What did routing do?":** run `report --today` and summarise it.
- **"Turn it off for now":** the user can start without the router, or set
  `ROUTER_MIN_TIER` and `ROUTER_MAX_TIER` to the same tier to pin one model.

## Settings

- `TYPESAFE_API_KEY`: API key for the hosted classifier
- `TYPESAFE_BASE_URL`: classifier backend (default: hosted API)
- `ROUTER_UPSTREAM`: where requests are sent instead of api.anthropic.com (they carry your credentials)
- `TYPESAFE_DEFAULT_MODEL`: classifier model (default: jev-latest)
- `ROUTER_MARGIN_THRESHOLD`: confidence margin needed to switch tier
- `ROUTER_STICKY_ASSUMPTION`: turns a switch is assumed to last
- `ROUTER_RESET_CONFIDENCE_FLOOR`: min confidence to switch on a reset
- `ROUTER_MIN_TIER`: lowest tier the router may pick
- `ROUTER_MAX_TIER`: highest tier the router may pick
- `ROUTER_UPGRADE_MODE`: auto: run an upgrade on this turn when it is worth the cost; suggest: only offer it (default auto)
- `ROUTER_UPGRADE_MISS_COST_USD`: what a turn on the wrong tier costs you beyond its tokens; higher upgrades more readily (default 0.25)
- `ROUTER_UPGRADE_CONFIDENCE`: a fixed classifier confidence an automatic upgrade needs (0-1); unset, the router weighs cost instead
- `ROUTER_UPGRADE_MAX_COST_USD`: an upgrade costing more to rebuild than this stays a suggestion (default 1)
- `ROUTER_LEDGER_PATH`: where turn-by-turn cost data is logged

The README has the full table and what each setting does:
https://github.com/tomhar92/tierwise#configuration
