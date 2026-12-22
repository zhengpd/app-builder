import type { ReactNode } from "react";
import { cn } from "../../lib/cn.js";

const INLINE_TOKEN_RE = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\n]+\*)/g;

function renderInline(text: string): ReactNode[] {
    const parts = text.split(INLINE_TOKEN_RE);
    return parts.map((part, idx) => {
        if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
            return (
                <code
                    key={idx}
                    className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 font-mono text-[0.85em] text-[var(--text-primary)]"
                >
                    {part.slice(1, -1)}
                </code>
            );
        }
        if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
            return (
                <strong key={idx} className="font-semibold text-[var(--text-primary)]">
                    {part.slice(2, -2)}
                </strong>
            );
        }
        if (part.startsWith("*") && part.endsWith("*") && part.length >= 2) {
            return (
                <em key={idx} className="italic">
                    {part.slice(1, -1)}
                </em>
            );
        }
        return part;
    });
}

type MdBlock =
    | { kind: "heading"; level: 1 | 2 | 3; text: string }
    | { kind: "code"; text: string }
    | { kind: "ul"; items: string[] }
    | { kind: "ol"; items: string[] }
    | { kind: "p"; lines: string[] };

function isSpecialLine(trimmed: string): boolean {
    return (
        trimmed.startsWith("```") ||
        /^#{1,3}\s+/.test(trimmed) ||
        /^[-*]\s+/.test(trimmed) ||
        /^\d+\.\s+/.test(trimmed)
    );
}

function collectList(lines: string[], start: number, pattern: RegExp): [string[], number] {
    const items: string[] = [];
    let i = start;
    while (i < lines.length) {
        const match = pattern.exec(lines[i]!.trim());
        if (!match) break;
        items.push(match[1] ?? "");
        i += 1;
    }
    return [items, i];
}

function collectCodeBlock(lines: string[], start: number): [string, number] {
    const buf: string[] = [];
    let i = start + 1;
    while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        buf.push(lines[i]!);
        i += 1;
    }
    return [buf.join("\n"), i < lines.length ? i + 1 : i];
}

function parseBlocks(source: string): MdBlock[] {
    const lines = source.replaceAll("\r\n", "\n").split("\n");
    const blocks: MdBlock[] = [];
    let i = 0;

    while (i < lines.length) {
        const trimmed = lines[i]!.trim();
        if (!trimmed) {
            i += 1;
            continue;
        }
        if (trimmed.startsWith("```")) {
            const [text, next] = collectCodeBlock(lines, i);
            blocks.push({ kind: "code", text });
            i = next;
            continue;
        }
        const heading = /^(#{1,3})\s+(.+)$/.exec(trimmed);
        if (heading) {
            blocks.push({
                kind: "heading",
                level: heading[1]!.length as 1 | 2 | 3,
                text: heading[2]!,
            });
            i += 1;
            continue;
        }
        if (/^[-*]\s+/.test(trimmed)) {
            const [items, next] = collectList(lines, i, /^[-*]\s+(.+)$/);
            blocks.push({ kind: "ul", items });
            i = next;
            continue;
        }
        if (/^\d+\.\s+/.test(trimmed)) {
            const [items, next] = collectList(lines, i, /^\d+\.\s+(.+)$/);
            blocks.push({ kind: "ol", items });
            i = next;
            continue;
        }
        const para: string[] = [];
        while (i < lines.length && lines[i]!.trim() && !isSpecialLine(lines[i]!.trim())) {
            para.push(lines[i]!);
            i += 1;
        }
        blocks.push({ kind: "p", lines: para });
    }
    return blocks;
}

const HEADING_CLS: Record<1 | 2 | 3, string> = {
    1: "text-base font-semibold text-[var(--text-primary)]",
    2: "pt-1 text-sm font-semibold text-[var(--text-primary)]",
    3: "pt-0.5 text-xs font-semibold text-[var(--text-primary)]",
};

function renderBlock(block: MdBlock, key: number): ReactNode {
    if (block.kind === "heading") {
        return (
            <p key={key} className={HEADING_CLS[block.level]}>
                {renderInline(block.text)}
            </p>
        );
    }
    if (block.kind === "code") {
        return (
            <pre
                key={key}
                className="overflow-x-auto rounded-md bg-[var(--bg-subtle)] p-2.5 font-mono text-xs leading-relaxed text-[var(--text-primary)]"
            >
                <code>{block.text}</code>
            </pre>
        );
    }
    if (block.kind === "ul" || block.kind === "ol") {
        const Tag = block.kind;
        const listCls =
            block.kind === "ul" ? "list-disc space-y-1 pl-4" : "list-decimal space-y-1 pl-4";
        return (
            <Tag key={key} className={listCls}>
                {block.items.map((item, idx) => (
                    <li key={idx}>{renderInline(item)}</li>
                ))}
            </Tag>
        );
    }
    return (
        <p key={key} className="whitespace-pre-wrap break-words leading-relaxed">
            {block.lines.map((line, idx) => (
                <span key={idx}>
                    {idx > 0 ? <br /> : null}
                    {renderInline(line)}
                </span>
            ))}
        </p>
    );
}

export function MarkdownContent({ content, className }: { content: string; className?: string }) {
    const blocks = parseBlocks(content);
    return (
        <div
            className={cn(
                "space-y-2 break-words text-sm leading-relaxed text-[var(--text-primary)]",
                className,
            )}
        >
            {blocks.map((block, idx) => renderBlock(block, idx))}
        </div>
    );
}
