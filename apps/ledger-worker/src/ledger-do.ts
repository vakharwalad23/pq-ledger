import { DurableObject } from "cloudflare:workers";
import {
  canonicalJson,
  encodeCheckpoint,
  leafHash,
  merkleRoot,
  signNote,
  signerFromJwk,
  toBase64,
} from "@pq-ledger/crypto-ts";
import {
  artifactsTreeReader,
  pushReceivePack,
} from "./adapters/artifacts-git.ts";
import { type GitOid, asGitOid, commitObject } from "./core/git-objects.ts";
import { applyFiles, loadBaseTrees } from "./core/git-tree.ts";
import { type PushStatus, receivePackRequest } from "./core/receive-pack.ts";

const REF = "refs/heads/main";
const BOT = { name: "ledger-bot", email: "ledger@dhruvvakharwala.dev" };
const WRITE_TTL_S = 300;
const READ_TTL_S = 900;
const MS_PER_S = 1000;
const encoder = new TextEncoder();

interface Head {
  readonly commit: GitOid;
  readonly tree: GitOid;
}

interface SealResult {
  readonly head: Head;
  readonly status: PushStatus;
  readonly objects: number;
  readonly packBytes: number;
  readonly pushMs: number;
}

export class LedgerDO extends DurableObject<Env> {
  async spikePush(repoName: string): Promise<string> {
    const createStart = Date.now();
    const created = await this.env.ARTIFACTS.create(repoName, {
      setDefaultBranch: "main",
      description: "s03 spike",
    });
    const createMs = Date.now() - createStart;
    using repo = await this.env.ARTIFACTS.get(repoName);
    const write = await repo.createToken("write", WRITE_TTL_S);
    const signers = await Promise.all([
      signerFromJwk(
        this.env.KEY_NAME,
        JSON.parse(await this.env.MLDSA_PRIVATE_KEY.get()),
      ),
      signerFromJwk(
        this.env.KEY_NAME,
        JSON.parse(await this.env.ED25519_PRIVATE_KEY.get()),
      ),
    ]);
    const [initial] = await repo.log({ ref: "main", limit: 1 });
    const head0 =
      initial === undefined
        ? null
        : { commit: asGitOid(initial.hash), tree: asGitOid(initial.treeHash) };

    const seal = async (
      head: Head | null,
      from: number,
      to: number,
      day: string,
    ): Promise<SealResult & { readonly note: string }> => {
      const size = to + 1;
      const events = Array.from({ length: size }, (_, seq) =>
        canonicalJson({ seq, type: "spike" }),
      );
      const root = merkleRoot(events.map((e) => leafHash(encoder.encode(e))));
      const note = await signNote(
        encodeCheckpoint({
          origin: `${this.env.ORIGIN_PREFIX}${repoName}`,
          size,
          root,
          extensions: [],
        }),
        signers,
      );
      const files = [
        {
          path: `entries/${day}/${String(from)}-${String(to)}.jsonl`,
          content: encoder.encode(
            events
              .slice(from)
              .map((e) => `${e}\n`)
              .join(""),
          ),
        },
        { path: `checkpoints/${String(size)}`, content: encoder.encode(note) },
        { path: "checkpoints/latest", content: encoder.encode(note) },
      ];
      const base = head
        ? await loadBaseTrees(
            artifactsTreeReader(repo),
            head.tree,
            files.map((f) => f.path),
          )
        : new Map();
      const update = applyFiles(base, files);
      const commit = commitObject({
        tree: update.root,
        parents: head ? [head.commit] : [],
        author: BOT,
        timestamp: Math.floor(Date.now() / MS_PER_S),
        message: `seal ${String(from)}-${String(to)} size=${String(size)} root=${toBase64(root)}`,
      });
      const body = receivePackRequest(
        { ref: REF, oldOid: head?.commit ?? null, newOid: commit.oid },
        [...update.objects, commit],
      );
      const pushStart = Date.now();
      const status = await pushReceivePack({
        remote: created.remote,
        token: write.plaintext,
        ref: REF,
        body,
      });
      return {
        head: { commit: commit.oid, tree: update.root },
        status,
        objects: update.objects.length + 1,
        packBytes: body.length,
        pushMs: Date.now() - pushStart,
        note,
      };
    };

    const first = await seal(head0, 0, 2, "2026/11/28");
    const second = await seal(first.head, 3, 4, "2026/11/29");
    const stale = await seal(first.head, 3, 3, "2026/11/29");
    const log = await repo.log({ ref: "main", limit: 5 });
    const latest = await repo.readFile({
      ref: "main",
      path: "checkpoints/latest",
    });
    const read = await repo.createToken("read", READ_TTL_S);
    const summary = (r: SealResult): SealResult => ({
      head: r.head,
      status: r.status,
      objects: r.objects,
      packBytes: r.packBytes,
      pushMs: r.pushMs,
    });
    return JSON.stringify({
      remote: created.remote,
      createMs,
      head0,
      seals: [summary(first), summary(second), summary(stale)],
      readback: {
        log: log.map(({ hash, message, parents }) => ({
          hash,
          message,
          parents,
        })),
        headMatches: log[0]?.hash === second.head.commit,
        latestMatches: (await latest?.text()) === second.note,
      },
      readToken: read.plaintext,
    });
  }
}
