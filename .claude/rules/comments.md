# Comments

- Comment only where a logical decision or technical trade-off is made.
- One line. No multi-line comment blocks, no banners, no ASCII art.
- Explain why, never what. If the code needs a "what" comment, rename or restructure instead.
- No comments restating types, params or return values.
- No docblocks on obvious functions. Exported API docs only when the contract is non-obvious, one line.
- No commented-out code.
- No TODO/FIXME without an issue reference: `// TODO(#12): ...`.
- No change-log comments ("added by", "fixed on", "new").

Good:
```
// sync transaction keeps seq assignment and insert atomic under DO input gates
```

Bad:
```
// increment the counter
/* This function appends an event to the ledger.
   It takes an event and returns a receipt. */
```
