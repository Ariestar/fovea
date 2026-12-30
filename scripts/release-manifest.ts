#!/usr/bin/env bun
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

function artifactManifest(out: string, files: string[]) {
  const manifest = {
    format: "fovea.release.manifest.v1",
    createdAt: new Date().toISOString(),
    artifacts: files.map((path) => {
      if (!existsSync(path)) throw new Error(`missing artifact: ${path}`);
      const bytes = readFileSync(path);
      return {
        name: basename(path),
        bytes: statSync(path).size,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    }),
  };
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function payloadOf(manifest: Record<string, unknown>) {
  const { signature: _signature, publicKey: _publicKey, ...payload } = manifest;
  return JSON.stringify(payload);
}

function signManifest(out: string, keyPath: string) {
  const manifest = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
  const key = createPrivateKey(readFileSync(keyPath, "utf8"));
  if (key.asymmetricKeyType !== "ed25519") throw new Error("signing key must be Ed25519");
  const signature = cryptoSign(null, Buffer.from(payloadOf(manifest)), key).toString("base64");
  const publicKey = createPublicKey(key).export({ type: "spki", format: "pem" }).toString();
  writeFileSync(out, `${JSON.stringify({ ...manifest, publicKey, signature }, null, 2)}\n`);
}

function verifyManifest(out: string) {
  const manifest = JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
  if (typeof manifest.publicKey !== "string" || typeof manifest.signature !== "string") {
    throw new Error("manifest is unsigned");
  }
  const publicKey = createPublicKey(manifest.publicKey);
  const ok = cryptoVerify(
    null,
    Buffer.from(payloadOf(manifest)),
    publicKey,
    Buffer.from(manifest.signature, "base64"),
  );
  if (!ok) throw new Error("manifest signature is invalid");
  console.log(`verified ${out}`);
}

const args = process.argv.slice(2);
if (args[0] === "--verify") {
  if (args.length !== 2) {
    console.error("usage: bun scripts/release-manifest.ts --verify <manifest.json>");
    process.exit(2);
  }
  verifyManifest(args[1]);
} else {
  if (args.length < 2) {
    console.error("usage: bun scripts/release-manifest.ts <out.json> <artifact>...");
    process.exit(2);
  }
  const [out, ...files] = args;
  artifactManifest(out, files);
  const keyPath = process.env.FOVEA_SIGNING_KEY;
  if (keyPath) signManifest(out, keyPath);
  console.log(`wrote ${out} (${files.length} artifacts${keyPath ? ", signed" : ", unsigned"})`);
}
