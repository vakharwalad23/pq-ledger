---
name: start-step
description: Begin a build step session from plan/build-plan.md. Use at the start of every session with the step number, e.g. /start-step 6. Also resumes a partially done step.
---

# Start Step

Input: step number `N` (and optional `resume`).

1. Read `AGENTS.md`, `CLAUDE.md`, `plan/build-plan.md` (status table + section N + related flows).
2. Read only the docs sections relevant to step N.
3. Check dependencies: every step N depends on is `done` in the status table. If not, stop and report.
4. Git:
   - `git checkout dev && git pull`
   - new: `git checkout -b feat/sNN-<slug>`
   - resume: `git checkout feat/sNN-<slug> && git log --oneline dev..HEAD`
5. Read the step's `Notes` column for handoff context if resuming.
6. Produce a plan before coding:
   - files/modules to create or change, per layer (transport/service/core/adapters)
   - public contract impact (should be none or additive)
   - tests to write
   - docs to touch
   - acceptance checklist = every feature bullet in section N
7. Set step N status to `in-progress` in `plan/build-plan.md`.
8. Wait for plan approval, then implement in small Conventional Commits.
