import { DurableObject } from "cloudflare:workers";
import {
  type ConsistencyProof,
  type InclusionProof,
  type Receipt,
  toBase64,
} from "@pq-ledger/crypto-ts";
import { artifactsRepoHost } from "./adapters/artifacts-repo.ts";
import { loadSigningKeys } from "./adapters/secrets-keys.ts";
import { createSchema, sqlLedgerStore } from "./adapters/sql-store.ts";
import {
  parsePayloadMode,
  parsePositiveInt,
  parseWitnessSchedule,
} from "./config.ts";
import { LedgerError, describeError } from "./core/errors.ts";
import type { LedgerEvent } from "./core/event.ts";
import { LEDGER_BOT_NAME } from "./core/repo-files.ts";
import { type SealPolicy, sealAlarmAt } from "./core/seal-state.ts";
import { emailHash, log } from "./logger.ts";
import type { PushLog } from "./service/git-push.ts";
import {
  type AppendOptions,
  type LedgerStatus,
  type LedgerStore,
  appendEvents,
  readCheckpoint,
  readConsistencyProof,
  readInclusionProof,
  readReceipt,
  readStatus,
} from "./service/ledger.ts";
import {
  type InitResult,
  type ProvisionDeps,
  provisionLedger,
} from "./service/provision.ts";
import {
  type PreparedSeal,
  type SealDeps,
  prepareSeal,
  pushPreparedSeal,
  sealableCount,
} from "./service/seal.ts";
import {
  type WitnessDeps,
  type WitnessSent,
  claimWitnessRun,
  sendCheckpoint,
  updateWitnessEmail,
  witnessDueAt,
} from "./service/witness.ts";

const COMPONENT = "do" as const;
const GIT_COMPONENT = "git" as const;
const EMAIL_COMPONENT = "email" as const;
// ponytail: fixed retry after a failed seal; exponential with a failure counter if outages run long
const SEAL_RETRY_MS = 60_000;

export class LedgerDO extends DurableObject<Env> {
  readonly #store: LedgerStore;
  readonly #appendOptions: AppendOptions;
  readonly #deps: ProvisionDeps & SealDeps & WitnessDeps;
  readonly #sealPolicy: SealPolicy;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const now = (): number => Date.now();
    this.#store = sqlLedgerStore(ctx.storage);
    this.#appendOptions = {
      payloadMode: parsePayloadMode(env.PAYLOAD_MODE),
      now,
    };
    this.#sealPolicy = {
      intervalMs: parsePositiveInt("SEAL_INTERVAL_MS", env.SEAL_INTERVAL_MS),
      maxBatch: parsePositiveInt("MAX_BATCH", env.MAX_BATCH),
    };
    this.#deps = {
      store: this.#store,
      host: artifactsRepoHost(env.ARTIFACTS),
      loadKeys: () => loadSigningKeys(env),
      originPrefix: env.ORIGIN_PREFIX,
      author: { name: LEDGER_BOT_NAME, email: env.GIT_AUTHOR_EMAIL },
      witnessSchedule: parseWitnessSchedule(
        env.WITNESS_EMAIL_HOUR,
        env.WITNESS_TZ,
      ),
      verifyUrl: env.VERIFY_URL,
      sendEmail: async (message) => {
        await env.EMAIL.send({ from: env.WITNESS_FROM, ...message });
      },
      now,
      sleep: (ms) => scheduler.wait(ms),
    };
    void ctx.blockConcurrencyWhile(() => {
      createSchema(ctx.storage.sql);
      return Promise.resolve();
    });
  }

  async init(
    entityId: string,
    witnessEmail: string,
    requestId: string,
  ): Promise<InitResult> {
    const started = Date.now();
    const { info, outcome } = await provisionLedger(
      this.#deps,
      entityId,
      witnessEmail,
      gitLog(requestId, entityId),
    );
    log("info", "init", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: entityId,
      repo: info.repo,
      commit_sha: info.head_sha,
      outcome,
      email_hash: emailHash(witnessEmail),
      duration_ms: Date.now() - started,
    });
    await this.#scheduleAlarm();
    return info;
  }

  async append(event: LedgerEvent, requestId: string): Promise<Receipt> {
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
    await this.#scheduleAlarm();
    return receipt;
  }

  async appendBatch(
    events: readonly LedgerEvent[],
    requestId: string,
  ): Promise<Receipt[]> {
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
    await this.#scheduleAlarm();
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

  // null size: the latest checkpoint
  getCheckpoint(size: number | null, requestId: string): string {
    const checkpoint = readCheckpoint(this.#store, size);
    log("info", "checkpoint_served", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: this.#store.entityId(),
      size: checkpoint.size,
    });
    return checkpoint.note;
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

  status(requestId: string): LedgerStatus {
    const status = readStatus(this.#store);
    log("info", "status_served", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: status.entity_id,
      size: status.size,
      pending: status.pending,
    });
    return status;
  }

  async setWitnessEmail(email: string, requestId: string): Promise<void> {
    const changed = updateWitnessEmail(this.#deps, email);
    log("info", "witness_email_set", {
      component: COMPONENT,
      request_id: requestId,
      entity_id: this.#store.entityId(),
      email_hash: emailHash(email),
      changed,
    });
    await this.#scheduleAlarm();
  }

  // sends now, outside the daily schedule; a failure is thrown to the caller, nothing is retried
  async resendWitness(requestId: string): Promise<{ size: number }> {
    const checkpoint = readCheckpoint(this.#store, null);
    const sent = await sendCheckpoint(this.#deps, checkpoint);
    this.#logWitnessSent(requestId, sent, "resend");
    return { size: sent.size };
  }

  // jobs catch their own errors: a thrown alarm is retried only a few times, then dropped
  override async alarm(): Promise<void> {
    const requestId = crypto.randomUUID();
    const sealRetryAt = await this.#runSeal(requestId);
    // after the seal, so the witness gets the newest checkpoint
    await this.#runWitness(requestId);
    const at = this.#nextAlarmAt(sealRetryAt);
    if (at !== null) await this.ctx.storage.setAlarm(at);
  }

  // null on success or nothing to seal; else when to retry
  async #runSeal(requestId: string): Promise<number | null> {
    const entityId = this.#store.entityId();
    const started = Date.now();
    let prepared: PreparedSeal | null = null;
    try {
      prepared = await prepareSeal(this.#deps);
      if (prepared === null) return null;
      const { fromSeq, toSeq, root } = prepared.seal;
      const fields = {
        component: COMPONENT,
        request_id: requestId,
        entity_id: entityId,
        from_seq: fromSeq,
        to_seq: toSeq,
      };
      log("info", "seal_start", fields);
      const head = await pushPreparedSeal(
        this.#deps,
        prepared,
        gitLog(requestId, entityId),
      );
      log("info", "seal_ok", {
        ...fields,
        size: toSeq + 1,
        root: toBase64(root),
        commit_sha: head.commit,
        duration_ms: Date.now() - started,
      });
      return null;
    } catch (err) {
      log("error", "seal_fail", {
        component: COMPONENT,
        request_id: requestId,
        entity_id: entityId,
        from_seq: prepared?.seal.fromSeq,
        to_seq: prepared?.seal.toSeq,
        retry_in_ms: SEAL_RETRY_MS,
        ...describeError(err),
      });
      return Date.now() + SEAL_RETRY_MS;
    }
  }

  async #runWitness(requestId: string): Promise<void> {
    const checkpoint = claimWitnessRun(this.#deps);
    if (checkpoint === null) return;
    try {
      const sent = await sendCheckpoint(this.#deps, checkpoint);
      this.#logWitnessSent(requestId, sent, "daily");
    } catch (err) {
      log("warn", "witness_fail", {
        component: EMAIL_COMPONENT,
        request_id: requestId,
        entity_id: this.#store.entityId(),
        size: checkpoint.size,
        retry_at: witnessDueAt(this.#store),
        ...describeError(err),
      });
    }
  }

  #logWitnessSent(
    requestId: string,
    sent: WitnessSent,
    trigger: "daily" | "resend",
  ): void {
    log("info", "witness_sent", {
      component: EMAIL_COMPONENT,
      request_id: requestId,
      entity_id: this.#store.entityId(),
      size: sent.size,
      email_hash: emailHash(sent.to),
      trigger,
    });
  }

  // single alarm: the earliest of the next seal (or its retry) and the next witness run
  #nextAlarmAt(sealRetryAt: number | null): number | null {
    const sealAt =
      sealRetryAt ??
      sealAlarmAt(sealableCount(this.#store), Date.now(), this.#sealPolicy);
    const times = [sealAt, witnessDueAt(this.#store)].filter(
      (time) => time !== null,
    );
    return times.length === 0 ? null : Math.min(...times);
  }

  // keeps an earlier alarm: a full batch may pull the seal forward, never push it back
  async #scheduleAlarm(): Promise<void> {
    const at = this.#nextAlarmAt(null);
    if (at === null) return;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) {
      await this.ctx.storage.setAlarm(at);
    }
  }
}

function gitLog(requestId: string, entityId: string | null): PushLog {
  return (level, event, fields) => {
    log(level, event, {
      component: GIT_COMPONENT,
      request_id: requestId,
      entity_id: entityId,
      ...fields,
    });
  };
}
