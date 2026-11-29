import { DurableObject } from "cloudflare:workers";
import type {
  ConsistencyProof,
  InclusionProof,
  Receipt,
} from "@pq-ledger/crypto-ts";
import { createSchema, sqlLedgerStore } from "./adapters/sql-store.ts";
import { parsePayloadMode } from "./config.ts";
import { LedgerError } from "./core/errors.ts";
import type { LedgerEvent } from "./core/event.ts";
import { log } from "./logger.ts";
import {
  type AppendOptions,
  type LedgerStore,
  appendEvents,
  readConsistencyProof,
  readInclusionProof,
  readReceipt,
} from "./service/ledger.ts";

const COMPONENT = "do";

export class LedgerDO extends DurableObject<Env> {
  readonly #store: LedgerStore;
  readonly #appendOptions: AppendOptions;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = sqlLedgerStore(ctx.storage);
    this.#appendOptions = {
      payloadMode: parsePayloadMode(env.PAYLOAD_MODE),
      now: () => Date.now(),
    };
    void ctx.blockConcurrencyWhile(() => {
      createSchema(ctx.storage.sql);
      return Promise.resolve();
    });
  }

  append(event: LedgerEvent, requestId: string): Receipt {
    const [result] = appendEvents(this.#store, [event], this.#appendOptions);
    if (result === undefined) {
      throw new LedgerError("corrupt_state", "append returned no receipt");
    }
    const { receipt, duplicate } = result;
    log("info", duplicate ? "append_dup" : "append", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: receipt.entity_id,
      seq: receipt.seq,
      event_id: event.event_id,
    });
    return receipt;
  }

  appendBatch(events: readonly LedgerEvent[], requestId: string): Receipt[] {
    const results = appendEvents(this.#store, events, this.#appendOptions);
    const added = results.filter(({ duplicate }) => !duplicate);
    log("info", "append_batch", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: results[0]?.receipt.entity_id,
      count: results.length,
      dup_count: results.length - added.length,
      from_seq: added[0]?.receipt.seq,
      to_seq: added.at(-1)?.receipt.seq,
    });
    return results.map(({ receipt }) => receipt);
  }

  getReceipt(seq: number, requestId: string): Receipt {
    const receipt = readReceipt(this.#store, seq);
    log("info", "receipt_served", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: receipt.entity_id,
      seq,
    });
    return receipt;
  }

  getInclusionProof(
    seq: number,
    size: number,
    requestId: string,
  ): InclusionProof {
    const proof = readInclusionProof(this.#store, seq, size);
    log("info", "proof_served", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: proof.entity_id,
      kind: "inclusion",
      seq,
      size,
    });
    return proof;
  }

  getConsistencyProof(
    oldSize: number,
    newSize: number,
    requestId: string,
  ): ConsistencyProof {
    const proof = readConsistencyProof(this.#store, oldSize, newSize);
    log("info", "proof_served", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: proof.entity_id,
      kind: "consistency",
      old_size: oldSize,
      new_size: newSize,
    });
    return proof;
  }
}
