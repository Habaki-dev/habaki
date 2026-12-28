---
title: What Habaki keeps out of its reports
nav: Redaction
description: Which values and names Habaki removes from the files it saves, what it keeps, and what to check before you commit one.
order: 4
---

# What Habaki keeps out of its reports

Habaki reads your traces on your machine and sends nothing anywhere, unless you use `scan --langfuse` or `schema-audit --mcp-url`. Only two files hold raw trace data: the recording that `habaki capture` saves because you asked for it, and the private error log that `ci.sh` writes when a step fails. Never commit either. A rule for a tool that replies in words also keeps the [fixed words of a good reply](reference/contract.md#tools-that-reply-in-words), after you approve them. This page covers what can still end up in the files it writes (`report.json`, `baseline.json`, `contract.json`, blueprints, HTML and Markdown), and what you should check before you commit one.

## Values

Apart from the [hashes below](#hashes-of-test-inputs), values from your traces are replaced with placeholders such as `${CONST_QUEUE_1}`. A value is written out only when it was the same in every run and is one of these:

- true, false or null
- a whole number from -100 to 1000
- a common word such as `open`, `asc` or `json`
- a value your tool catalog lists in an `enum` (`--mcp-catalog`)
- a value you listed under `safeLiterals` in `habaki.config.json`

Free text from errors, tool output and prompts is not written.

There is one exception. If a call's status field holds a single unexpected word, such as `queued` where the contract expects `sent`, check results and CI comments show that word. It isn't shown if it looks like a secret or an ID.

## Hashes of test inputs

`baseline.json` holds a SHA-256 hash for each case with a `case:` tag. It is made from the case's tag and its input, and `check` uses it to notice that an input has changed. The same hashes appear in a report made with `scan --contract` and in a result saved with `check --out`.

The hash doesn't show the input, but it has no secret added to it. **Someone who has the file and guesses an input exactly can confirm the guess.** That is easy when the input is short or predictable, such as an order number or an email address. Use invented inputs in your test cases, as the guides do. A case with a hidden name and no input gets no hash, because the hash would confirm a guess of the name.

## Fingerprints of what a case sent

`baseline.json` also holds what the action of each case sent, so that a check can [notice another value](protect-design.md#compare-a-case-with-its-saved-good-run). It holds no value. For each ID it has four characters of a hash that is made from the value and the whole input of the case, and for any other argument two. A report from `scan --contract --baseline` has the same.

Four characters fit one value in 65,536 and two fit one in 256, so many values share them, and the same value looks different in every case. Someone who has only the file can't try out values, because the input is part of each hash. **Someone who also knows or guesses the exact input can.** An input such as `{"ticket": "TK-4001"}` is easy to guess, and it often lies in the same repository. They can then rule out most values, and confirm an ID if only a few are possible, such as one of 20 customers. With invented inputs and invented records there is nothing to find. Arguments that describe a person, such as `name`, `email`, `phone`, `address`, `birth_date` and `salary`, are left out completely. So are `password` and `ssn`, and values that look like email addresses, card numbers or keys. Habaki goes by common English names and by the form of the value, so it can miss one, such as a person's name in a field called `for`. To leave out more, add the argument to `notCompared` and run `rebaseline`.

## Names that are kept

Reports, contracts and CI comments keep tool names, MCP server names, agent names, model names and error types when they are short identifiers. Names that contain spaces, paths, email addresses or secrets are replaced with `redacted_tool_...` or similar. A person's name used as a tool or agent name is kept, so don't put personal data there.

**Names of test cases** are kept when they are made of everyday words, such as `case:late-order`. Any other name shows as `Hidden case 1`, because it could be a customer. The baseline then holds only how many runs it had. [Case names](reference/results.md#case-names) has the exact rule, and the setting that shows them all. An everyday word can also be a surname, such as Price or Long, so don't name cases after people.

`habaki locate` is for your own terminal. It prints session IDs and file paths, and saves nothing. `scan --include-trace-ids` writes your trace IDs into the report.

## Object keys

Reports name arguments by path, such as `customer.id`. Some tools take objects whose keys are data, for example `{"merge_fields": {"jane_doe": "..."}}`. Habaki shows such a key as `[*]`, so the path becomes `merge_fields[*]`.

A key is written out only when it looks like an identifier, doesn't look like a secret or an ID, and one of these is true:

- At least two runs reached the object and every one of them had the key.
- Every word in it is a general API word, such as `max_results` or `created_at`.
- You declared it: it is in the tool's `inputSchema` in `--mcp-catalog`, in the tool's `trustedBindingArgs`, or in `safeLiterals`.

This means an optional argument with an unusual name can show as `[*]` too. Declare it in one of those three places to see its name.

**What this can't catch.** Habaki compares runs that follow the same workflow, and only those that reached the object. If all of them use the same customer's name as a key, Habaki can't tell it from a field name and keeps it. Two runs are enough for that, even in a large export. Use runs from different customers, and read the file before you commit it.

**Checks still work.** When a lookup returns its record under a hidden key, the contract keeps the rule with `[*]` in the path, for example `$.accounts[*].id`. The rule passes if the value appears anywhere under the hidden keys. Values shorter than four characters are not matched this way.

Generated workflow code can't fill in a hidden key by itself. It asks your `microDecide` function for the named values, or to choose from the values found under the hidden keys.

## Secrets and personal data passed between tools

`secret_or_pii_flow` reports when a secret or personal detail from one tool's output appears in a later tool's input. The finding names the kind and the two steps, never the value. It means the same kind of data appeared in both places, not that the two values were identical. Text is checked after decoding URL escapes, JSON escapes, and look-alike characters such as full-width letters. It recognizes these formats:

| Reported as | What it matches |
| --- | --- |
| `api_key_token` | AWS access key IDs, and AWS secret keys next to their label |
| | Keys that start with `sk-`, including OpenAI, Anthropic and Langfuse |
| | Stripe secret and restricted keys (live and test), live publishable keys, webhook secrets |
| | GitHub tokens, classic and fine-grained, and GitLab tokens |
| | npm, PyPI and Hugging Face tokens |
| | SendGrid keys, Twilio API keys, DigitalOcean and Shopify tokens |
| | Slack tokens and webhook addresses, Discord webhook addresses |
| | Google API keys, OAuth access tokens and client secrets |
| | Groq, xAI, Perplexity, Replicate, Tavily, Pinecone and LangSmith keys |
| | Atlassian, Notion (`ntn_`), Linear, Figma and Postman tokens |
| | Databricks, Docker Hub, HashiCorp Vault, Grafana, Sentry, Supabase and New Relic tokens |
| | Any value of 20 or more characters, with letters and digits, in a field or assignment named `api_key`, `client_secret`, `secret_key` or `account_key` |
| `bearer_or_jwt` | `Bearer` tokens and JSON Web Tokens |
| `basic_auth` | `Basic` authorization headers |
| `password` | Fields and assignments named `password`, `passwd` or `pwd`, and passwords inside URLs. Except in URLs, a value counts only if it has 8 or more characters with both letters and digits |
| `private_key` | PEM and PGP private key blocks |
| `email` | Email addresses, including accented and non-Latin ones. `git@host` addresses of repositories are ignored |
| `credit_card` | Card numbers with a known issuer prefix and a valid check digit |
| `ssn` | US Social Security numbers written as `000-00-0000` |
| `iban` | Bank account numbers with a valid country length and check digits |

**Not covered:** phone numbers, postal addresses, people's names, national IDs other than US Social Security numbers, keys with no fixed prefix or label, passwords without a digit, and text that is encrypted, compressed or base64-encoded. A card number of 17 to 19 digits isn't noticed if it was recorded as a number and not as text, because long IDs look the same. If the files that a command reads have such a number, the same digits as a text of their own aren't noticed either. No finding doesn't prove there is no leak. Use a dedicated secret scanner as well if you need that.

## Report files

Habaki saves reports so that only your account can read them (mode 0600 on macOS and Linux) and refuses to write through a symlink. Generated reports are checked when they are loaded. An edited report with an unexpected value is refused, so text in it can't become code in a generated workflow.
