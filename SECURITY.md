# Security policy

## Report a vulnerability

Please don't open a public issue.

- **On GitHub:** open the [Security tab](https://github.com/habaki-dev/habaki/security/advisories/new) and choose "Report a vulnerability". Only you and the maintainer can see the report.
- **By email:** adam@inroad.agency

Include the Habaki version (`habaki --version`), your operating system, what an attacker could do, and the smallest example that shows it.

**Never send real traces, customer data or live keys.** Replace them with invented values first. If you can't show the problem without them, say so and we'll work out another way.

## What happens next

Habaki is maintained by one person, so these are targets and not guarantees.

| Step | Target |
| --- | --- |
| We confirm that we got your report | 3 working days |
| We tell you whether we agree, and how serious we think it is | 10 working days |
| We release a fix for a serious problem | 30 days |

We'll agree a date with you before either side publishes details, and credit you if you want that. There is no paid bug bounty.

## Supported versions

Only the newest release gets security fixes. Until 1.0.0 is out, that means the newest release candidate.

## What counts

Habaki reads files you didn't necessarily write, so we treat trace files, saved reports and tool catalogs as hostile input. Examples of what we want to hear about:

- A trace or report that runs code, writes outside the path you chose, or makes a generated workflow do something it shouldn't.
- Prompts, tool inputs, tool outputs or keys appearing in a saved report, contract, baseline or comment.
- Habaki making a network request you didn't ask for. Only `scan --langfuse`, `schema-audit --mcp-url` and a server you start with `--mcp-cmd` should reach other machines. `habaki capture` listens on 127.0.0.1 only.
- A trace that makes `habaki check` pass when a required action was skipped, repeated or used the wrong ID, in a case the documentation says is covered.
- A problem in our GitHub Actions templates that exposes secrets or gives a pull request more access than it should have.

What usually doesn't count:

- `habaki capture` and the recorder's `writeFile` saving full traces to the file you name. That is what they are for. Keep those files private.
- Someone who can already change your repository editing the contract, the workflow or the evals. Review those changes like code.
- Tool names and field names appearing in reports. They are kept on purpose.
- Reports from a dependency scanner with no way to reach the problem through Habaki.
