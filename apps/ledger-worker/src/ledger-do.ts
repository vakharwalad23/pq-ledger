import { DurableObject } from "cloudflare:workers";
import {
  type ConsistencyProof,
  type InclusionProof,
  type InitResult,
  type Receipt,
  toBase64,
} from "@pq-ledger/crypto-ts";
import { artifactsRepoHost } from "./adapters/artifacts-repo.ts";
import { httpAddCheckpoint } from "./adapters/http-witness.ts";
import { loadSigningKeys } from "./adapters/secrets-keys.ts";
import { createSchema, sqlLedgerStore } from "./adapters/sql-store.ts";
import {
  parseExternalWitnesses,
  parsePayloadMode,
  parsePositiveInt,
  parseWitnessSchedule,
} from "./config.ts";
import {
  type AlarmOutcome,
  type AlertThresholds,
  type SealOutcome,
  type WitnessOutcome,
  alertMessage,
  isSealFailure,
} from "./core/alerts.ts";
import { LedgerError, describeError } from "./core/errors.ts";
import type { LedgerEvent } from "./core/event.ts";
import { LEDGER_BOT_NAME } from "./core/repo-files.ts";
import { type SealPolicy, sealAlarmAt } from "./core/seal-state.ts";
import { emailHash, log } from "./logger.ts";
import { updateAlerts } from "./service/alerts.ts";
import {
  type CosignDeps,
  collectCosignatures,
  pushPendingCosign,
} from "./service/cosign.ts";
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
import { type ProvisionDeps, provisionLedger } from "./service/provision.ts";
import {
  type PreparedSeal,
  type SealDeps,
  prepareSeal,
  pushPreparedSeal,
  sealableCount,
} from "./service/seal.ts";
import {
  type SelfCheckDeps,
  claimSelfCheck,
  runSelfCheck,
  selfCheckDueAt,
} from "./service/self-check.ts";
import {
  type WitnessDeps,
  type WitnessSent,
  checkpointToEmail,
  claimWitnessRun,
  sendCheckpoint,
  updateWitnessEmail,
  witnessDueAt,
} from "./service/witness.ts";

const COMPONENT = "do" as const;
const GIT_COMPONENT = "git" as const;
const EMAIL_COMPONENT = "email" as const;
const WITNESS_COMPONENT = "witness" as const;
// ponytail: fixed retry after a failed seal; exponential with a failure counter if outages run long
const SEAL_RETRY_MS = 60_000;
const SELF_CHECK_ERROR = "check_error";

export class LedgerDO extends DurableObject<Env> {
  readonly #store: LedgerStore;
  readonly #appendOptions: AppendOptions;
  readonly #deps: ProvisionDeps &
    SealDeps &
    WitnessDeps &
    SelfCheckDeps &
    CosignDeps;
  readonly #sealPolicy: SealPolicy;
  readonly #alertThresholds: AlertThresholds;
  readonly #alertEmail: string;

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
    this.#alertThresholds = {
      sealFails: parsePositiveInt("ALERT_SEAL_FAILS", env.ALERT_SEAL_FAILS),
      backlog: parsePositiveInt("ALERT_BACKLOG", env.ALERT_BACKLOG),
    };
    this.#alertEmail = env.ALERT_EMAIL;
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
      witnesses: parseExternalWitnesses(env.EXTERNAL_WITNESSES),
      addCheckpoint: httpAddCheckpoint,
      selfCheckIntervalMs: parsePositiveInt(
        "SELF_CHECK_INTERVAL_MS",
        env.SELF_CHECK_INTERVAL_MS,
      ),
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
    // a cosign commit that may have landed is settled first, or the seal would see HEAD moved
    await this.#pushPendingCosign(requestId);
    const seal = await this.#runSeal(requestId);
    // after the seal, so the witnesses and the self-check see the newest checkpoint
    const witnessDue = claimWitnessRun(this.#deps);
    const witness = witnessDue ? await this.#runWitness(requestId) : "idle";
    if (witnessDue) await this.#runCosign(requestId);
    const selfCheckFaults = await this.#runSelfCheck(requestId);
    await this.#runAlerts(requestId, {
      seal,
      witness,
      selfCheckFaults,
      backlog: sealableCount(this.#store),
    });
    const retryAt = Date.now() + SEAL_RETRY_MS;
    const at = this.#nextAlarmAt(
      isSealFailure(seal) ? retryAt : null,
      this.#store.meta("pending_cosign") === null ? null : retryAt,
    );
    if (at !== null) await this.ctx.storage.setAlarm(at);
  }

  async #runSeal(requestId: string): Promise<SealOutcome> {
    const entityId = this.#store.entityId();
    const started = Date.now();
    let prepared: PreparedSeal | null = null;
    try {
      prepared = await prepareSeal(this.#deps);
      if (prepared === null) return "idle";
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
        pending: sealableCount(this.#store),
        checkpoint_count: this.#store.checkpointCount(),
        duration_ms: Date.now() - started,
      });
      return "sealed";
    } catch (err) {
      log("error", "seal_fail", {
        component: COMPONENT,
        request_id: requestId,
        entity_id: entityId,
        from_seq: prepared?.seal.fromSeq,
        to_seq: prepared?.seal.toSeq,
        pending: sealableCount(this.#store),
        retry_in_ms: SEAL_RETRY_MS,
        ...describeError(err),
      });
      return prepared === null ? "sign_failed" : "push_failed";
    }
  }

  async #runWitness(requestId: string): Promise<WitnessOutcome> {
    const checkpoint = checkpointToEmail(this.#store);
    if (checkpoint === null) return "idle";
    try {
      const sent = await sendCheckpoint(this.#deps, checkpoint);
      this.#logWitnessSent(requestId, sent, "daily");
      return "sent";
    } catch (err) {
      log("warn", "witness_fail", {
        component: EMAIL_COMPONENT,
        request_id: requestId,
        entity_id: this.#store.entityId(),
        size: checkpoint.size,
        retry_at: witnessDueAt(this.#store),
        ...describeError(err),
      });
      return "failed";
    }
  }

  // failures are logged and retried: a witness at the next daily run, a pending push at the next alarm
  async #runCosign(requestId: string): Promise<void> {
    const fields = {
      component: WITNESS_COMPONENT,
      request_id: requestId,
      entity_id: this.#store.entityId(),
    };
    let run;
    try {
      run = await collectCosignatures(this.#deps);
    } catch (err) {
      log("error", "cosign_fail", { ...fields, ...describeError(err) });
      return;
    }
    if (run === null) return;
    for (const result of run.results) {
      if ("error" in result) {
        log("warn", "cosign_fail", {
          ...fields,
          witness: result.witness,
          size: run.size,
          ...describeError(result.error),
        });
      } else {
        log("info", "cosign_ok", {
          ...fields,
          witness: result.witness,
          size: run.size,
          old_size: result.oldSize,
        });
      }
    }
    await this.#pushPendingCosign(requestId);
  }

  async #pushPendingCosign(requestId: string): Promise<void> {
    const entityId = this.#store.entityId();
    const started = Date.now();
    const fields = {
      component: WITNESS_COMPONENT,
      request_id: requestId,
      entity_id: entityId,
    };
    try {
      const pushed = await pushPendingCosign(
        this.#deps,
        gitLog(requestId, entityId),
      );
      if (pushed === null) return;
      log("info", "cosig_pushed", {
        ...fields,
        size: pushed.size,
        witnesses: pushed.witnesses,
        commit_sha: pushed.head.commit,
        duration_ms: Date.now() - started,
      });
    } catch (err) {
      log("error", "cosig_push_fail", {
        ...fields,
        retry_in_ms: SEAL_RETRY_MS,
        ...describeError(err),
      });
    }
  }

  // null when not due; a check that cannot run is itself a fault, so a silent daily check still alerts
  async #runSelfCheck(requestId: string): Promise<readonly string[] | null> {
    if (!claimSelfCheck(this.#deps)) return null;
    const started = Date.now();
    const fields = {
      component: COMPONENT,
      request_id: requestId,
      entity_id: this.#store.entityId(),
    };
    try {
      const result = await runSelfCheck(this.#deps);
      const outcome = {
        ...fields,
        size: result.size,
        commit_sha: result.commitSha,
        duration_ms: Date.now() - started,
      };
      if (result.faults.length === 0) {
        log("info", "self_check_ok", outcome);
      } else {
        log("error", "self_check_fail", {
          ...outcome,
          remote_sha: result.remoteSha,
          faults: result.faults,
        });
      }
      return result.faults;
    } catch (err) {
      log("error", "self_check_fail", {
        ...fields,
        faults: [SELF_CHECK_ERROR],
        duration_ms: Date.now() - started,
        ...describeError(err),
      });
      return [SELF_CHECK_ERROR];
    }
  }

  // ponytail: one email per raise, not retried; the alert stays active and logged if the send fails
  async #runAlerts(requestId: string, outcome: AlarmOutcome): Promise<void> {
    const { state, raised, cleared } = updateAlerts(
      this.#store,
      outcome,
      this.#alertThresholds,
    );
    const entityId = this.#store.entityId() ?? "";
    const fields = {
      component: COMPONENT,
      request_id: requestId,
      entity_id: entityId,
    };
    for (const alert of raised) {
      log("error", "alert_raised", {
        ...fields,
        alert,
        seal_fail_streak: state.sealFailStreak,
        backlog: outcome.backlog,
        faults: state.selfCheckFaults,
      });
    }
    for (const alert of cleared)
      log("info", "alert_cleared", { ...fields, alert });
    if (raised.length === 0) return;
    try {
      await this.#deps.sendEmail({
        to: this.#alertEmail,
        ...alertMessage(entityId, raised, state, outcome.backlog),
      });
    } catch (err) {
      log("warn", "alert_email_fail", {
        ...fields,
        component: EMAIL_COMPONENT,
        alerts: raised,
        email_hash: emailHash(this.#alertEmail),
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

  // single alarm: the earliest of the next seal (or its retry), cosign push retry, witness run and self-check
  #nextAlarmAt(
    sealRetryAt: number | null,
    cosignRetryAt: number | null,
  ): number | null {
    const sealAt =
      sealRetryAt ??
      sealAlarmAt(sealableCount(this.#store), Date.now(), this.#sealPolicy);
    const times = [
      sealAt,
      cosignRetryAt,
      witnessDueAt(this.#store),
      selfCheckDueAt(this.#store),
    ].filter((time) => time !== null);
    return times.length === 0 ? null : Math.min(...times);
  }

  // keeps an earlier alarm: a full batch may pull the seal forward, never push it back
  async #scheduleAlarm(): Promise<void> {
    const at = this.#nextAlarmAt(null, null);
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
