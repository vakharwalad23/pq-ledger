---
paths:
  - "**/*.go"
---

# Go

## Concurrency

- `context.Context` is the first param of any function doing IO or blocking.
- Every `context.WithCancel/WithTimeout` paired with `defer cancel()`.
- Use `errgroup` for fan-out; no bare goroutines without an owner and exit path.
- Every goroutine has a clear termination condition (ctx done, channel closed).
- Channels: the sender owns and closes. Receivers never close.
- Prefer unbuffered or explicitly sized buffers; document size choice in one line.
- `select` on `ctx.Done()` in every blocking loop.
- Shared state guarded by `sync.Mutex`/`RWMutex` or owned by one goroutine. Never both.
- No copying of structs containing mutexes.
- `go test -race ./...` must pass. CI runs it.

## Defer

- `defer` close/unlock immediately after successful acquire.
- No `defer` inside loops; extract a function.
- Check errors from `Close` on writers (`defer func() { err = errors.Join(err, f.Close()) }()`).

## Errors

- Wrap with `%w` and context: `fmt.Errorf("seal %d-%d: %w", from, to, err)`.
- Sentinel or typed errors for callers to branch on; `errors.Is/As`.
- No `panic` outside `main` init.

## Style

- `gofmt`, `go vet`, `staticcheck` clean.
- Small interfaces defined by the consumer.
- No package-level mutable vars.
- `log/slog` only, via the shared logger.
- Byte slices for hashes and signatures; fixed-size arrays for 32-byte hashes.
