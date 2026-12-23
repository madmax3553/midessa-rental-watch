# Agent Rules

## Prime Directives

- **Workflow & Approval Gate:** For any bug, problem, or feature, inspect read-only first, present a concrete plan with multiple options, and workshop until explicit authorization is given for a specific scope. Once authorized, complete the work, update docs, commit, push, and provide explicit build or deployment commands for UAT.
- **Code Philosophy:** No TDD unless explicitly requested. Keep code lean and performance-first. Do not add a third-party dependency if it can reasonably be written in 500 lines of code or less.
- **Git Hygiene:** Always leave `git status` clean. Commit and push all intended changes; remove or `.gitignore` untracked artifacts.
- **TODO Tracking:** Whenever the user writes `todo ...`, persist it to `TODO.md` (or the configured issue tracker), commit, and push. Never just acknowledge it in chat.
