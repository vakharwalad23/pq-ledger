# Clean Code

- No dead code, unused exports, unused params, unused deps.
- No commented-out code.
- No debug prints (`console.log`, `fmt.Println`). Use the logger.
- No magic numbers or strings. Named constants in one place per module.
- Small functions, one purpose, early returns over nested branches.
- Names describe intent: `sealPendingRange`, not `doStuff`.
- No duplicate logic. Extract once it appears a second time.
- No speculative abstractions. Build what the current step needs.
- No placeholder or stub code merged into `dev` without an issue reference.
- No generated or temp files committed.
- Errors are handled or returned, never swallowed.
- Formatting and lint clean before commit (prettier/eslint, gofmt/go vet/staticcheck).
