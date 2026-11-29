import { type SigningKeys, parseSigningKeys } from "../core/signing-keys.ts";

type KeyBindings = Pick<
  Env,
  "KEY_NAME" | "KEYS_JSON" | "MLDSA_PRIVATE_KEY" | "ED25519_PRIVATE_KEY"
>;

export async function loadSigningKeys(env: KeyBindings): Promise<SigningKeys> {
  const [manifest, mldsa, ed25519] = await Promise.all([
    env.KEYS_JSON.get(),
    env.MLDSA_PRIVATE_KEY.get(),
    env.ED25519_PRIVATE_KEY.get(),
  ]);
  return parseSigningKeys(env.KEY_NAME, manifest, [mldsa, ed25519]);
}
