import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { nanoid } from "nanoid";

export interface StreamPutResult {
    readonly storageKey: string;
    readonly sizeBytes: number;
    readonly sha256: string;
    readonly headerBytes: Buffer;
}

export interface StreamPutOptions {
    readonly prefix?: string;
    readonly maxBytes: number;
    readonly onTooLargeError?: () => Error;
    readonly validateHeader?: (header: Buffer) => void;
}

export interface ObjectStore {
    put(data: Buffer, prefix?: string): Promise<string>;
    get(storageKey: string): Promise<Buffer>;
    remove(storageKey: string): Promise<void>;
    stat?(storageKey: string): Promise<{ sizeBytes: number }>;
    createReadStream?(
        storageKey: string,
        range?: { start?: number; end?: number },
    ): NodeJS.ReadableStream;
    putFromStream?(stream: Readable, options: StreamPutOptions): Promise<StreamPutResult>;
    copy?(sourceKey: string, prefix?: string): Promise<string>;
}

function assertSafeKey(storageKey: string): void {
    if (!/^[a-zA-Z0-9/_-]+$/.test(storageKey) || storageKey.includes("..")) {
        throw new Error("Invalid object storage key");
    }
}

function waitForDrain(out: ReturnType<typeof createWriteStream>, getErr: () => Error | null) {
    return new Promise<void>((resolve, reject) => {
        const existing = getErr();
        if (existing) return reject(existing);
        const onDrain = () => {
            out.off("error", onError);
            resolve();
        };
        const onError = (err: Error) => {
            out.off("drain", onDrain);
            reject(err);
        };
        out.once("drain", onDrain);
        out.once("error", onError);
    });
}

function closeWriteStream(out: ReturnType<typeof createWriteStream>, getErr: () => Error | null) {
    return new Promise<void>((resolve, reject) => {
        const existing = getErr();
        if (existing) return reject(existing);
        let settled = false;
        const onError = (err: Error) => {
            if (settled) return;
            settled = true;
            reject(err);
        };
        out.once("error", onError);
        out.end((err?: Error | null) => {
            out.off("error", onError);
            if (settled) return;
            settled = true;
            if (err) reject(err);
            else resolve();
        });
    });
}

async function writeAndHashStream(
    stream: Readable,
    tempPath: string,
    options: StreamPutOptions,
): Promise<{ sizeBytes: number; sha256: string; headerBytes: Buffer }> {
    const hash = createHash("sha256");
    const headerChunks: Buffer[] = [];
    let headerLen = 0;
    let sizeBytes = 0;
    let headerChecked = false;
    let streamErr: Error | null = null;
    const out = createWriteStream(tempPath);
    out.on("error", (err) => {
        streamErr = err;
    });

    try {
        for await (const rawChunk of stream) {
            if (streamErr) throw streamErr;
            const chunk = Buffer.isBuffer(rawChunk)
                ? rawChunk
                : Buffer.from(rawChunk as Uint8Array);
            sizeBytes += chunk.length;
            if (sizeBytes > options.maxBytes) {
                throw (
                    options.onTooLargeError?.() ??
                    new Error(`Object stream exceeded maximum allowed ${options.maxBytes} bytes`)
                );
            }
            if (headerLen < 32) {
                const take = chunk.subarray(0, Math.min(chunk.length, 32 - headerLen));
                headerChunks.push(take);
                headerLen += take.length;
            }
            if (!headerChecked && headerLen >= 12) {
                headerChecked = true;
                options.validateHeader?.(Buffer.concat(headerChunks));
            }
            hash.update(chunk);
            if (!out.write(chunk)) await waitForDrain(out, () => streamErr);
        }
        if (!headerChecked) options.validateHeader?.(Buffer.concat(headerChunks));
        await closeWriteStream(out, () => streamErr);
        return { sizeBytes, sha256: hash.digest("hex"), headerBytes: Buffer.concat(headerChunks) };
    } catch (error) {
        out.destroy();
        await unlink(tempPath).catch(() => {});
        throw error;
    }
}

async function putStreamLocal(
    objectsRoot: string,
    stream: Readable,
    options: StreamPutOptions,
): Promise<StreamPutResult> {
    const prefix = options.prefix ?? "assets";
    const key = `${prefix}/${nanoid(24)}`;
    assertSafeKey(key);
    const finalPath = path.join(objectsRoot, key);
    const tempPath = path.join(objectsRoot, prefix, `.tmp-${nanoid(16)}`);
    await mkdir(path.dirname(finalPath), { recursive: true });
    const result = await writeAndHashStream(stream, tempPath, options);
    try {
        await rename(tempPath, finalPath);
    } catch (error) {
        await unlink(tempPath).catch(() => {});
        throw error;
    }
    return { storageKey: key, ...result };
}

async function copyLocalObject(
    objectsRoot: string,
    sourceKey: string,
    prefix: string,
): Promise<string> {
    assertSafeKey(sourceKey);
    const nextKey = `${prefix}/${nanoid(24)}`;
    assertSafeKey(nextKey);
    const srcPath = path.join(objectsRoot, sourceKey);
    const dstPath = path.join(objectsRoot, nextKey);
    await mkdir(path.dirname(dstPath), { recursive: true });
    await copyFile(srcPath, dstPath);
    return nextKey;
}

export function createLocalObjectStore(dataRoot: string): ObjectStore {
    const objectsRoot = path.resolve(dataRoot, "objects");
    return {
        async put(data: Buffer, prefix = "assets"): Promise<string> {
            const key = `${prefix}/${nanoid(24)}`;
            assertSafeKey(key);
            const fullPath = path.join(objectsRoot, key);
            await mkdir(path.dirname(fullPath), { recursive: true });
            await writeFile(fullPath, data);
            return key;
        },
        async get(storageKey: string): Promise<Buffer> {
            assertSafeKey(storageKey);
            return readFile(path.join(objectsRoot, storageKey));
        },
        async remove(storageKey: string): Promise<void> {
            assertSafeKey(storageKey);
            await unlink(path.join(objectsRoot, storageKey)).catch(() => {});
        },
        async stat(storageKey: string): Promise<{ sizeBytes: number }> {
            assertSafeKey(storageKey);
            const info = await stat(path.join(objectsRoot, storageKey));
            return { sizeBytes: info.size };
        },
        createReadStream(storageKey: string, range?: { start?: number; end?: number }) {
            assertSafeKey(storageKey);
            return createReadStream(path.join(objectsRoot, storageKey), range);
        },
        putFromStream: (stream, options) => putStreamLocal(objectsRoot, stream, options),
        copy: (sourceKey, prefix = "assets") => copyLocalObject(objectsRoot, sourceKey, prefix),
    };
}
