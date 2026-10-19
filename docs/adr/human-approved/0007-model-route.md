# 0007. Model calls go through configured endpoints

- Status: accepted
- Date: 2026-10-09
- Approved by: the user, 2026-10-09

## Context

The user chose configured Anthropic- and OpenAI-compatible endpoints over OpenRouter for the agent's model calls.

## Decision

In-game calls use an Anthropic-compatible endpoint (Anthropic Messages for Claude). The endpoints' configuration is the user's, outside this repo.

## Consequences

## Evidence

docs/AGENT_LOOP.md
