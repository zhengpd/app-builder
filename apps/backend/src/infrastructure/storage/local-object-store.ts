import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { nanoid } from "nanoid";

export interface ObjectStore {
    put(data: Buffer, prefix?: string): Promise<string>;
    get(storageKey: string): Promise<Buffer>;
    remove(storageKey: string): Promise<void>;
}

function assertSafeKey(storageKey: string): void {
    if (!/^[a-zA-Z0-9/_-]+$/.test(storageKey) || storageKey.includes("..")) {
        throw new Error("Invalid object storage key");
    }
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
    };
}
