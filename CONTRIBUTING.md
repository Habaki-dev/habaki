# Contributing to Habaki

Bug reports, trace formats that Habaki can't read, and fixes are all useful. You don't need to write code to help.

## Report a problem

Include:

- the output of `habaki --version`, and your system
- the command you ran, and what it printed
- what you expected
- the smallest trace that shows the problem, **rewritten with invented data**

Never attach a real trace, a contract from a private project or a `.habaki/` folder. A trace can hold prompts, customer data and secrets.

Don't open a public issue for a security problem. [SECURITY.md](SECURITY.md) says how to report it in private.

## Set up

You need Node.js 22 or later, npm and Bash.

```bash
npm ci
npm run typecheck
npm run build
npm test
```

The tests take one to two minutes, and work offline. Run them in this order, because several tests run the built files in `dist/`.

To try a change:

```bash
npm run habaki -- showcase
```

[CLAUDE.md](CLAUDE.md) shows where things are and lists the rules that the code depends on. They hold for people as well as for coding agents.

## Make a change

1. Start with an issue if the change affects what a command does, what a contract means or what the SDK exports. Small fixes can go straight to a pull request.
2. For a bug, add a test that fails without your fix.
3. Update [the reference](docs/reference/README.md) when you change a command, flag, setting, reason code or export. A test checks this.
4. Run the four commands above.
5. In the pull request, say what changed for someone who uses Habaki, and how you checked it.

What gets a change turned down:

- A result that is really "can't tell" becomes a pass.
- Raw trace data ends up in a saved file, a message or a log.
- A command starts to use the network.
- A test is removed or loosened to get a pass.
- A new runtime dependency that isn't needed.

## Add a trace format

1. Record a small run with the real tool and replace every value with an invented one. Say in the file that it is synthetic.
2. Put the reader in `src/ingest/`. It should produce the same `NormalizedTrace` as the other formats.
3. Test a run that passes, a run that skips the write, and a run where a tool's output is missing. The last one must be "can't tell", not a pass.
4. Add a guide in `docs/traces/`.

## Write docs

Use short, plain sentences, one title per file and relative links. Run every command you write down. Say what doesn't work.

## License

Habaki is under the [MIT license](LICENSE). By contributing, you agree that your work is under the same license.
