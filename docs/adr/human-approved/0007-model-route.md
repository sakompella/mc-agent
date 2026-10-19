# 0007. Model calls go through configured endpoints

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09

## Context

The user chose configured Anthropic- and OpenAI-compatible endpoints over OpenRouter for the agent's model calls.

## Decision

In-game calls use an Anthropic-compatible endpoint (Anthropic Messages for Claude). Code reaches it only through `ANTHROPIC_BASE_URL` and `ANTHROPIC_API_KEY` in the root `.env`. (GPT calls use the OpenAI-compatible endpoint at `OPENAI_BASE_URL` with `OPENAI_API_KEY`.) The endpoints' configuration is the user's, outside this repo.

## Consequences

## Evidence

docs/history/agent-loop-2026-10-09.md
