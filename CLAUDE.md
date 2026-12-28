# Habaki

Habaki is a TypeScript command-line tool, with a small SDK, that turns AI agent traces into offline regression tests. `protect` learns a rule from good runs and `check` fails when a later run skips the required write, repeats it or uses an ID that it didn't look up. It can't tell whether an ID that the agent looked up was the right one, unless a saved good run has the same case name and input. Node.js 22 or later, npm, ES modules. zod is the only runtime dependency.

Read README.md first. Read SPEC.md before you change behavior, but trust the code where they differ: parts of the spec are plans.

## Commands

```bash
npm ci
npm run typecheck
npm run build
npm test
npx vitest run test/protect.test.ts     # one file
npm run habaki -- check --help           # run the CLI from source
```

Run typecheck, build and test in that order before you call work done. Several tests run `dist/`, so they check old code if you skip the build.

## Where things are

| Path | What it holds |
| --- | --- |
| `src/cli.ts` | Every command except the five below: flags, help text (`COMMAND_HELP`), output, exit codes |
| `src/protect/`, `src/capture/`, `src/emit/share-command.ts` | `protect`, `showcase`, `capture` and `share` |
| `src/drill/`, `python/habaki_drill.py` | `drill`: loses a reply on purpose. Both runners write one record, and only `judge.ts` judges it. Both can play an MCP server on this computer, and never connect to a real one |
| `src/ingest/` | Reads each trace format and turns it into one shape, `NormalizedTrace` |
| `src/ir/` | Types and zod schemas for traces, contracts and reports |
| `src/analyze/check.ts` | Decides pass, fail or can't tell |
| `src/protect/review.ts` | Learns a rule from good runs, or says why it can't |
| `src/protect/diagnose.ts` | Explains a refusal and tries flags that would fix it |
| `src/analyze/redact.ts` | Decides what may appear in a saved file |
| `src/emit/` | Writes reports, pages, contracts and generated code. `plain-english.ts` has the wording for each reason code |
| `src/sdk/`, `src/index.ts` | The recorder and the public API |
| `team/` | Not in the public repository. A separate self-hosted server, in beta, with its own license, `package.json` and tests. Read `team/README.md` first. It imports modules from the root `dist/`, so build the root before it |
| `docs/` | Customer docs. The website is built from this folder |

## Rules that aren't obvious from the code

- **"Can't tell" is never a pass.** When evidence is missing, report it as unverified. Don't guess, and don't turn it into a warning by default.
- **An empty check must fail.** No matching runs means exit 1.
- **No raw trace data in saved files or output.** Prompts, tool data, real IDs, paths and trace IDs stay out unless the user passed a flag for it. `locate` shows paths and session IDs in the terminal only. Only `capture` saves raw traces. Error messages must not repeat file contents.
- **No network** except `scan --langfuse` and `schema-audit --mcp-url`. No telemetry.
- **Write files through the existing private-file helpers.** They use mode 0600 and refuse symbolic links.
- **The baseline and the contract are read by people in pull requests.** Keep them stable and readable.
- **The public API is what `src/index.ts` exports.** Adding or removing a name is a decision, and `test/sdk-package.test.ts` pins the list.
- **No new runtime dependency** without a strong reason. The package is installed offline.

## Changing a command

1. Change the flag and its line in `COMMAND_HELP`. `test/cli-help.test.ts` fails when they differ.
2. Change `docs/reference/`. `test/reference-docs.test.ts` fails when a command, flag, setting, reason code or SDK export isn't documented, or when the docs list a flag that doesn't exist.
3. Run the command and look at what it prints. Try it with a missing file, an empty file and the wrong kind of file.
4. Add a line to `CHANGELOG.md`. If people with an older version have to do something, or a saved rule gives another result, say so in `docs/upgrading.md` too.

A new reason code also needs an entry in `src/emit/plain-english.ts` or in `CAUSES` in `src/protect/diagnose.ts`.

## Tests

- Tests must run offline and need nothing outside the root `package.json`.
- Many tests check exact wording. If you change the wording on purpose, change the test. Never delete, skip or loosen a check to get a pass.
- For a bug, first write a test that fails.
- Use invented data only, and label it as synthetic.

## Writing

Docs, messages and commits use short, plain sentences. Say what Habaki can't do. No em dashes. Don't invent customers, numbers or results, and don't describe something as available before it is. Don't call a report free of personal data: redaction is good but not complete. Run every command you document.

## Never commit

Real traces, secrets, `.env` files or `.habaki/`.
