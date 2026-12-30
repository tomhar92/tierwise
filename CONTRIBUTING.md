# Contributing to tierwise

Thanks for looking. tierwise is small on purpose: a local proxy that decides
which model tier each Claude Code turn should use, and says so honestly. Fixes,
tests, documentation and well-argued proposals are all welcome.

## Set up

Needs Node 24 or newer, on macOS or Linux (Windows users can use WSL; see the
README for why Windows itself is not supported).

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
| `src/server.ts` | The proxy: request handling, forwarding, notes, ledger. The one file that wires in the Claude Code adapter |
| `src/policy.ts` | `decide()`: hold, downgrade, upgrade or suggest |
| `src/breakEven.ts`, `src/pricing.ts` | Cache-aware cost maths and the price table |
| `src/adapter.ts` | `HarnessAdapter`: what the core needs from one client |
| `src/adapters/claude-code/` | Everything specific to Claude Code and its wire format: request reshaping, which conversation a request belongs to (`conversationKey.ts`, `reset.ts`), notes in replies, token counts |
| `src/classify.ts` | The call to the classifier |
| `src/config.ts`, `bin/config.ts` | The config file and `tierwise config` |
| `bin/` | The command-line entry points |
| `test/unit/` | Quick, in-process tests of logic |
| `test/integration/` | Tests that start a server or the program itself, including the end-to-end test |
| `scripts/` | The test runner, coverage floors, the repeat-run check and the network guard |
| `test/unit/adapterBoundary.test.ts` | Fails if anything under `src/` outside `src/adapters/` imports from an adapter |
| `docs/` | Design specs and plans; `docs/privacy.md` says what data goes where |

## How changes are made here

- **Write the failing test first**, then the change. The tests use the built-in
  Node test runner; look at a neighbouring test for the style.
- **Put the test where it belongs.** A test that starts a server or a program goes
  in `test/integration`; everything else in `test/unit`. A test directly in
  `test/` or a unit test that starts something fails the build. Bind test servers
  to `127.0.0.1`, and wait for the event you need (a response, a line in a file)
  rather than sleeping a fixed time.
- **Check that the test can fail.** For a behaviour change, break the code on
  purpose (remove the condition, flip a comparison) and confirm the test goes red.
  A test that cannot fail proves nothing. Test the edge itself: a value exactly on
  a threshold and one either side, not only a typical value. A failing assertion
  can leave a server open and make the run hang; the runner's per-test timeout
  turns that into a failure.
- **Tests never use the real network.** The runner refuses any connection to an
  address that is not this machine, so use a fake server on `127.0.0.1`. No test
  needs an API key.
- **Keep pull requests small and about one thing.** Branch from `master`.
  Describe the problem, the change, and what you checked, including what you
  did not check.
- **Never put secrets or conversation content** in tests, fixtures, issues or
  logs. The ledger intentionally holds none.
- **Prices are data that drifts.** If you change `src/pricing.ts`, update
  `PRICES_CHECKED` and cite the page you compared against.

Run these before you open a pull request; CI runs all of them:

```bash
npm test                  # the whole suite
npm run coverage          # fails if coverage falls below the floors in scripts/coverage-thresholds.json
npm run coverage:integration
npm run repeat -- 10      # the suite ten times in a row; a test that ever fails is flaky
```

If your change raises coverage, raise the floors in
`scripts/coverage-thresholds.json` to just under the new figures in the same pull
request, so it can only ever go up.

CI runs the tests on Linux with Node 24 and 26, the coverage floors, ten repeat runs,
a production dependency audit and CodeQL, and builds and checks the package. The
single `ci` check summarises them; a pull request needs it to pass. The tests also
run on macOS after a merge to `master`, but not on pull requests: the shared macOS
runners sometimes leave a job waiting for a machine, and that should not hold up a
change. If that run fails on `master`, fix it forward.

## Before you propose something big

Open an issue first. The README's "Known limitations" lists deliberate
non-goals (for example, translating between provider APIs); a proposal that
changes one is welcome, but it should say why and how it would be tested.

## Reporting bugs and security issues

Use the issue templates. For anything involving credentials or conversation
content, read `SECURITY.md` and report it privately.
