#!/usr/bin/env bun
import { generateKeyPairSync } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error("usage: bun scripts/generate-release-key.ts <private.pem> <public.pem>");
  process.exit(2);
}
const [privatePath, publicPath] = args;
if (existsSync(privatePath) || existsSync(publicPath)) {
  console.error("refusing to overwrite existing key file");
  process.exit(1);
}
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
writeFileSync(privatePath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
writeFileSync(publicPath, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 });
console.log(`generated Ed25519 key pair: ${privatePath}, ${publicPath}`);
console.log("Set the private PEM as FOVEA_SIGNING_KEY_PEM in repository secrets before running release.yml.");
