# Contributing to tierwise

Thanks for looking. tierwise is small on purpose: a local proxy that decides
which model tier each Claude Code turn should use, and says so honestly. Fixes,
tests, documentation and well-argued proposals are all welcome.

## Set up

Needs Node 20 or newer.

```bash
git clone https://github.com/tomhar92/tierwise.git
cd tierwise
npm ci
npm test          # typecheck, then the whole suite
npm run build     # compile to dist/
```

To try your build against a real session:

```bash
npm run build && npm link
tierwise config set TYPESAFE_API_KEY <your key>
tierwise
```

## How the code is laid out

| Path | What it does |
| --- | --- |
| `src/server.ts` | The proxy: request handling, forwarding, notes, ledger |
| `src/policy.ts` | `decide()`: hold, downgrade, upgrade or suggest |
| `src/breakEven.ts`, `src/pricing.ts` | Cache-aware cost maths and the price table |
| `src/conversationKey.ts`, `src/reset.ts` | Recognising which conversation a request belongs to |
| `src/classify.ts` | The call to the classifier |
| `src/config.ts`, `bin/config.ts` | The config file and `tierwise config` |
| `bin/` | The command-line entry points |
| `docs/` | Design specs and plans; `docs/privacy.md` says what data goes where |

## How changes are made here

- **Write the failing test first**, then the change. The tests use the built-in
  Node test runner (`node --test`); look at a neighbouring test for the style.
- **Check that the test can fail.** For a behaviour change, break the code on
  purpose (remove the condition, flip a comparison) and confirm the test goes red.
  A test that cannot fail proves nothing. A failing assertion can leave a server
  open and make the run hang; `--test-timeout=20000 --test-force-exit` helps
  when debugging.
- **Keep pull requests small and about one thing.** Branch from `master`.
  Describe the problem, the change, and what you checked, including what you
  did not check.
- **Never put secrets or conversation content** in tests, fixtures, issues or
  logs. The ledger intentionally holds none.
- **Prices are data that drifts.** If you change `src/pricing.ts`, update
  `PRICES_CHECKED` and cite the page you compared against.

CI runs the tests on Node 20 and 22 and builds the package.

## Before you propose something big

Open an issue first. The README's "Known limitations" lists deliberate
non-goals (for example, translating between provider APIs); a proposal that
changes one is welcome, but it should say why and how it would be tested.

## Reporting bugs and security issues

Use the issue templates. For anything involving credentials or conversation
content, read `SECURITY.md` and report it privately.
