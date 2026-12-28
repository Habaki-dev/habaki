---
title: Tutorials
nav: Overview
description: Step-by-step guides for common situations, each with a small agent you can run and break.
order: 1
---

# Tutorials

Each tutorial has a small invented agent that you can copy, run and break. Do the [quickstart](../quickstart.md) first: it installs Habaki and explains the rule.

| You want to | Tutorial |
| --- | --- |
| Make sure the agent does nothing in some cases, such as drafts or spam | [When the agent must not act](./must-not-act.md) |
| Get the failure in your unit tests, next to your other tests | [Fail a unit test when the agent skips a step](./unit-test.md) |
| Check a Python agent | [Check a Python agent with pytest](./python-pytest.md) |
| Know whether a timeout makes the agent refund or send twice | [Find out what your agent does when a reply is lost](./lost-reply.md) |
| Do that for an agent made with a framework, such as the OpenAI Agents SDK, LangChain or Google ADK | [Give drill's tools to your framework](./lost-reply-frameworks.md) |
| Do that for an agent whose tools come from an MCP server | [Lose a reply when your agent uses MCP](./lost-reply-mcp.md) |
| Do that for an n8n workflow, or another agent that calls web addresses | [Lose a reply in an n8n workflow](./lost-reply-web.md) |
| Do that with a real model, for many cases, without paying for the same answer twice | [Drill an agent with a real model](./lost-reply-model.md) |
| Switch to a cheaper model or edit a prompt | [Compare a new prompt or model](./compare-models.md) |
| Add a test case, a tool or a new behaviour | [When your agent is meant to change](./change-the-rule.md) |
