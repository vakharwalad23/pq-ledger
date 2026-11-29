import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import {
  type KeysManifest,
  MANIFEST_VERSION,
  isKeysManifest,
  isValidKeyName,
  vkeyFileName,
} from "@pq-ledger/crypto-ts";
import {
  KeygenError,
  generateKeys,
  rotate,
  type GeneratedKey,
  type RotationManifest,
} from "./keygen.ts";
import { log } from "./log.ts";

const DEFAULT_OUT_DIR = "out";
const PRIVATE_FILE_MODE = 0o600;
const JSON_INDENT = 2;
const EXIT_ERROR = 1;

interface Options {
  readonly name: string;
  readonly out: string;
  readonly validFrom: Date;
  readonly rotateFrom: string | undefined;
}

export async function runKeygen(
  argv: readonly string[],
  now: Date,
): Promise<void> {
  const options = parseOptions(argv, now);
  const previous =
    options.rotateFrom === undefined
      ? undefined
      : await readManifest(options.rotateFrom);
  const keys = await generateKeys(options.name, now, options.validFrom);

  await createOutDir(options.out);
  await writeKeyFiles(options.out, keys);

  const entries = keys.map((k) => k.entry);
  let manifest: KeysManifest = { version: MANIFEST_VERSION, keys: entries };
  if (previous !== undefined) {
    const rotated = rotate(previous, keys, now);
    manifest = rotated.manifest;
    await writeJson(join(options.out, "rotation.json"), rotated.rotation);
    logRotation(rotated.rotation);
  }
  await writeJson(join(options.out, "keys", "keys.json"), manifest);

  log("info", "keys_generated", {
    key_name: options.name,
    key_ids: entries.map((e) => e.key_id),
    out: options.out,
  });
}

function parseOptions(argv: readonly string[], now: Date): Options {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        name: { type: "string" },
        out: { type: "string", default: DEFAULT_OUT_DIR },
        "valid-from": { type: "string" },
        rotate: { type: "string" },
      },
    }));
  } catch (err) {
    throw new KeygenError("invalid_args", errorMessage(err));
  }

  const { name, out, rotate: rotateFrom } = values;
  if (name === undefined || !isValidKeyName(name)) {
    throw new KeygenError(
      "invalid_args",
      "--name is required and must not contain spaces or '+'",
    );
  }
  const validFrom =
    values["valid-from"] === undefined ? now : new Date(values["valid-from"]);
  if (Number.isNaN(validFrom.getTime())) {
    throw new KeygenError("invalid_args", "--valid-from must be an ISO date");
  }
  return { name, out, validFrom, rotateFrom };
}

async function readManifest(path: string): Promise<KeysManifest> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!isKeysManifest(parsed)) {
    throw new KeygenError(
      "invalid_manifest",
      `${path} is not a v${String(MANIFEST_VERSION)} keys.json`,
    );
  }
  return parsed;
}

// a fresh out dir per run means existing private keys can never be overwritten
async function createOutDir(out: string): Promise<void> {
  await mkdir(dirname(out), { recursive: true });
  try {
    await mkdir(out);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "EEXIST") {
      throw new KeygenError("out_exists", `${out} already exists`);
    }
    throw err;
  }
  await mkdir(join(out, "keys"));
}

async function writeKeyFiles(
  out: string,
  keys: readonly GeneratedKey[],
): Promise<void> {
  for (const { file, entry, privateJwk } of keys) {
    await writeFile(join(out, `private-${file}.jwk`), toJson(privateJwk), {
      flag: "wx",
      mode: PRIVATE_FILE_MODE,
    });
    await writeFile(
      join(out, "keys", vkeyFileName(entry.alg)),
      `${entry.vkey}\n`,
      {
        flag: "wx",
      },
    );
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, toJson(value), { flag: "wx" });
}

function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, JSON_INDENT)}\n`;
}

function logRotation(rotation: RotationManifest): void {
  for (const change of rotation.changes) {
    log("info", "key_rotated", {
      alg: change.alg,
      old_key_id: change.from_key_id,
      new_key_id: change.to_key_id,
    });
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

if (import.meta.main) {
  try {
    await runKeygen(process.argv.slice(2), new Date());
  } catch (err) {
    log("error", "keygen_fail", {
      error_code: err instanceof KeygenError ? err.code : "keygen_failed",
      error: errorMessage(err),
    });
    process.exitCode = EXIT_ERROR;
  }
}
