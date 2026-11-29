import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import signedNoteVectors from "../../testdata/vectors/signed-note.json" with { type: "json" };

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // tests sign with the vector keys, whose key ids bind this name
      miniflare: { bindings: { KEY_NAME: signedNoteVectors.jwk.name } },
    }),
  ],
  test: { include: ["test/**/*.test.ts"] },
});
