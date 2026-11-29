import { Buffer } from "node:buffer";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_HOOK_INPUT_BYTES = 2 * 1024 * 1024;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export async function readHookInput(
  maxBytes = MAX_HOOK_INPUT_BYTES,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > maxBytes) {
      throw new Error("Hook input exceeded the size limit.");
    }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function writeHookOutput(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function isMainModule(moduleUrl: string): boolean {
  return process.argv[1] !== undefined &&
    pathToFileURL(resolve(process.argv[1])).href === moduleUrl;
}
