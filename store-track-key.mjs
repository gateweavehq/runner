#!/usr/bin/env node
// Stores the runner's Track key in the current Windows user's DPAPI store, reading it without
// echo and printing no part of it. Usage: node store-track-key.mjs [KEY_ENV_NAME]
import { promptSecret, trackKeyStoreName, writeWindowsStoreKey } from "./track-key.mjs";

if (process.platform !== "win32") {
	throw new Error("the sealed runner-key store is currently available on Windows; other systems can enter the key at the runner's hidden prompt");
}
const keyEnv = process.argv[2] ?? "GATEWEAVE_TRACK_RUNNER_KEY";
const storeName = trackKeyStoreName(keyEnv);
const key = await promptSecret({ label: `${keyEnv} to store` });
await writeWindowsStoreKey({ storeName, key });
console.log(`stored the Track key for this Windows user as ${storeName}; no value was printed`);
