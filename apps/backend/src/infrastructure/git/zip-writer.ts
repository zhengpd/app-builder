/** Minimal ZIP (store method, no compression) writer for clean source export. */

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (const byte of buf) {
        crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
    nameBuf: Buffer;
    data: Buffer;
    crc: number;
    offset: number;
}

function localHeader(entry: ZipEntry): Buffer {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0800, 6); // UTF-8 names
    header.writeUInt16LE(0, 8); // store
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.data.length, 18);
    header.writeUInt32LE(entry.data.length, 22);
    header.writeUInt16LE(entry.nameBuf.length, 26);
    return header;
}

function centralHeader(entry: ZipEntry): Buffer {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt16LE(0, 10);
    header.writeUInt32LE(entry.crc, 16);
    header.writeUInt32LE(entry.data.length, 20);
    header.writeUInt32LE(entry.data.length, 24);
    header.writeUInt16LE(entry.nameBuf.length, 28);
    header.writeUInt32LE(entry.offset, 42);
    return header;
}

export function createZipArchive(files: Readonly<Record<string, string | Buffer>>): Buffer {
    const chunks: Buffer[] = [];
    const entries: ZipEntry[] = [];
    let offset = 0;
    for (const [name, content] of Object.entries(files)) {
        const nameBuf = Buffer.from(name, "utf8");
        const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
        const entry: ZipEntry = { nameBuf, data, crc: crc32(data), offset };
        const local = localHeader(entry);
        chunks.push(local, nameBuf, data);
        offset += local.length + nameBuf.length + data.length;
        entries.push(entry);
    }
    const centralStart = offset;
    for (const entry of entries) {
        const central = centralHeader(entry);
        chunks.push(central, entry.nameBuf);
        offset += central.length + entry.nameBuf.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(offset - centralStart, 12);
    end.writeUInt32LE(centralStart, 16);
    chunks.push(end);
    return Buffer.concat(chunks);
}
