# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue. Use GitHub's
private vulnerability reporting: on the repository page choose **Security**,
then **Report a vulnerability**.

Include the version (`npm ls -g tierwise`), what you did, and what happened.
Do not include API keys or conversation content; describe the shape of the
problem instead.

You can expect an acknowledgement within a few days. This is a small project, so
there is no fixed fix deadline, but a report that exposes a user's credentials
or conversation is treated as the highest priority.

## Supported versions

Only the latest release on npm receives fixes.

## What is in scope

tierwise sits between Claude Code and the network, so these matter most:

- anything that sends conversation content or credentials somewhere
  `docs/privacy.md` does not say;
- another program or web page being able to use the local proxy;
- the config file or ledger exposing a secret to other users of the machine;
- a crafted request that makes the proxy misroute, leak across conversations,
  or crash.

What the classifier backend or Anthropic's API does with data you send them is
governed by their own policies and is out of scope here.
