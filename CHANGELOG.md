# Changelog

All notable changes to tierwise. Versions before 1.0 may change behaviour between
releases; anything that spends more money or changes what is sent where is
called out.

## 0.3.1 (2026-12-30)

- The default Sonnet and Opus are now 5.6 (`claude-sonnet-5-6`, `claude-opus-5-6`); the
  pricing page prices them like 5.5, which is still recognised and priced the same.
  Haiku stays at 5.5 and Fable at 5.2, the newest Anthropic lists for them. Prices
  were rechecked on 2026-12-30.

## 0.3.0 (2026-12-30)

- Claude now knows how to handle tierwise. The launcher loads a small Claude Code plugin
  for the session (a skill and the command that runs this tierwise, in
  `TIERWISE_COMMAND`), so Claude can read and change settings, read the report and
  explain "routing haiku to haiku", also under `npx`. Set `TIERWISE_SKILL=0` to start
  Claude without it.
- `tierwise config` with nothing else lists every setting and what it does and says how
  to run it under `npx`. `config get` of a setting that is not set says so.
- The help text for `ROUTER_UPGRADE_MODE` described the old rule.
- The "this may suit opus" note under a reply now appears only with
  `ROUTER_UPGRADE_MODE=suggest`. In the default mode the router has already acted on
  every upgrade worth its cost, and the note arrived after the turn it was about.
  The status line still shows the suggestion and the ledger still records it; notes
  about an upgrade the router applied are unchanged.
- **Breaking:** Node 24 or newer is required (it was 20). Node 20 is past its end of
  life, and Node 22 reaches it in April 2027. Tests now run on Node 24 and 26.
- **Behaviour change, spends money differently:** a mid-session upgrade now runs on the
  turn that needs it when it is worth the cost, not only when the classifier is at least
  0.9 sure. The router weighs the chance the current tier is too low, times what a miss
  costs you (`ROUTER_UPGRADE_MISS_COST_USD`, default $0.25), against the cache rebuild
  and the higher tier's price for a turn that did not need it. A small conversation now
  upgrades at a lower confidence than before (still above the margin rule); a very large
  one needs more than 0.9. The rebuild cap (`ROUTER_UPGRADE_MAX_COST_USD`), suggest mode
  and a pinned `/model` work as before. Setting `ROUTER_UPGRADE_CONFIDENCE` keeps its old
  meaning as a fixed threshold and replaces the cost rule.
- Error messages say what went wrong and what to check. A failed connection names the
  host and the likely fix, including when the classifier's SDK wrapped the cause (the
  log used to say only "unexpected APIConnectionError"). A rejected key, a rate limit
  and a server error each say what they mean.
- A request tierwise refuses (a web page, a wrong content type, a body that is not a
  JSON object, one over the size limit) now gets an error in Anthropic's own shape
  with a plain message, in place of a bare code such as `request_too_large`. The
  size-limit message names the setting that raises it. The error type is the new
  machine-readable field.
- An unexpected internal error says where to find the details and where to report it.

## 0.2.7 (2026-12-11, never published; its changes ship in 0.3.0)

- The default models and prices are the current generation: Haiku 5.5, Sonnet 5.5,
  Opus 5.5, Fable 5.2, with cache-read prices stated per model and Haiku 5.5's
  higher rate for prompts over 100k tokens.
- Requests moved to Haiku 5.5 are no longer reshaped like Haiku 4.5, which would
  have sent it a thinking budget it rejects.
- If the API refuses a request the router moved to another model, the router
  prints one line saying which model and why.
- Break-even is zero, not negative, when a switch is cheaper on the turn it happens.
- The router warns when its prices were last checked more than 90 days ago, and
  once per model when it sees a model other than the one the prices are for.
- **Behaviour change:** at current prices downgrades to Haiku pass the break-even
  test far more easily, so expect more of them.

## 0.2.6 (2026-12-11)

- Changing the model with `/model` no longer makes the router lose the
  conversation, so the switch is recorded and your choice stays pinned.

## 0.2.5 (2026-11-26)

- **Behaviour change:** a mid-session upgrade now runs on the turn that needs it
  when the classifier is very sure (`ROUTER_UPGRADE_CONFIDENCE`, default 0.9), the
  cache rebuild costs no more than `ROUTER_UPGRADE_MAX_COST_USD` (default 1) and
  the model was not chosen with `/model`. Set `ROUTER_UPGRADE_MODE=suggest` to keep
  upgrades manual. A note names the model it moved from; `/model <that model>`
  takes it back.
- Invalid upgrade settings turn automatic upgrades off and warn at startup.
- Requests moved up from a Haiku-shaped request use adaptive thinking.

## 0.2.4 (2026-11-24)

- The ledger records whether a router note was shown or held (`note`), and the
  status line says what to run and what switching costs once.

## 0.2.3 (2026-11-22)

- Replacing only the newest message of the history no longer counts as a lost
  conversation, which had caused needless tier changes and cache rewrites.
- The launcher warns when an exported variable overrides a different value in the
  config file, and the classifier outage warning says why (key rejected, rate
  limited, timed out).

## 0.2.2 (2026-11-22)

- A prompt that Claude Code re-sends as a plain string instead of a list of
  blocks is the same conversation.

## 0.2.1 (2026-10-18)

- The ledger records why a request was not recognised as continuing a conversation
  (`identity`), without message text.

## 0.2.0 (2026-10-18)

- `tierwise config set|get|unset|list|path`: settings and the API key persist
  across shells in `~/.tierwise/config.json` (mode 0600).
- Network failures are reported as one log line and an Anthropic-shaped error.
- The classifier's own cost is counted in the status line and report.
- Router notes wait for a reply that can carry them.
- Live status line, `report --since`, and `reset`.

## 0.1.0 (2026-10-12)

- First public release: a local proxy that routes Claude Code turns across model
  tiers with a cache-aware break-even test, a pluggable classifier (TypeSafe's
  Jev by default), a spend ledger and a one-command launcher.
