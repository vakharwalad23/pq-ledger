# ASCII Only

Applies to code, comments, strings, logs, docs, commit messages, PR titles and bodies, config files.

- Only ASCII characters (0x00-0x7F).
- No em dash or en dash. Use `-` or `--`.
- No smart quotes. Use `"` and `'`.
- No ellipsis character. Use `...`.
- No arrows, bullets, check marks, emoji, box-drawing or math symbols. Use `->`, `<-`, `-`, `*`, `[x]`, `>=`, `<=`, `!=`.
- No non-breaking spaces, zero-width characters or BOM.
- Exception: test vectors that must contain non-ASCII input to test canonicalization; keep them in `testdata/vectors/` and write them as `\u` escapes.

Check before commit:
```
LC_ALL=C grep -rnP '[^\x00-\x7F]' --exclude-dir=node_modules --exclude-dir=.git .
```
