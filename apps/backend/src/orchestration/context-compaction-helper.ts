import { shouldCompactContext, type CompactionAction } from "../agents/context-compactor.js";
import type { UnifiedMessage } from "../agents/model-gateway.js";
import type { SkillId } from "../agents/prompt-assembler.js";

export interface LoopCompactionState {
    compactions?: number;
}

const SKILL_PATTERNS: ReadonlyArray<{ readonly skill: SkillId; readonly pattern: RegExp }> = [
    {
        skill: "auth-and-permissions",
        pattern:
            /\b(auth|login|signin|sign-in|signup|register|password|session|role|permission|rbac|admin)\b|登录|注册|权限|鉴权|密码|角色/i,
    },
    {
        skill: "drizzle-sqlite-compat",
        pattern:
            /\b(schema|migration|migrate|table|column|sqlite|drizzle|database|db|sql)\b|数据库|表结构|迁移|字段/i,
    },
    {
        skill: "visual-edit-precision",
        pattern: /\b(visual edit|visual-edit|selected element|sourcefile)\b|样式微调|选中元素/i,
    },
    {
        skill: "controlled-uploads",
        pattern:
            /\b(upload|file upload|avatar|image upload|attachment|multipart)\b|上传|附件|头像/i,
    },
    {
        skill: "external-api-degrade",
        pattern:
            /\b(external api|third-party|third party|webhook|stripe|openai|weather api|payment|oauth)\b|外部接口|第三方|支付|天气接口/i,
    },
];

export function detectNeededSkills(prompt: string, hasVisualEdit: boolean): SkillId[] {
    const matched = new Set<SkillId>();
    if (hasVisualEdit) matched.add("visual-edit-precision");
    for (const entry of SKILL_PATTERNS) {
        if (entry.pattern.test(prompt)) matched.add(entry.skill);
    }
    return [...matched].sort((a, b) => a.localeCompare(b));
}

export function estimateMessagesTokens(messagesList: readonly UnifiedMessage[]): number {
    let chars = 0;
    for (const msg of messagesList) {
        for (const part of msg.content) {
            if (part.type === "text") chars += part.text.length;
            else if (part.type === "tool_call")
                chars += part.name.length + part.argumentsJson.length;
            else if (part.type === "tool_result") chars += part.name.length + part.content.length;
            else if (part.type === "file") chars += part.path.length + part.content.length;
            else if (part.type === "image") chars += 4000;
            else chars += 64;
        }
    }
    return Math.ceil(chars / 4);
}

function pruneOldToolResults(messagesList: readonly UnifiedMessage[]): UnifiedMessage[] {
    const keepStart = Math.max(1, messagesList.length - 4);
    return messagesList.map((msg, idx) => {
        if (idx >= keepStart || msg.role !== "tool") return msg;
        const nextParts = msg.content.map((part) => {
            if (part.type === "tool_result" && part.content.length > 2000) {
                return {
                    ...part,
                    content: `[pruned tool_result: ${part.name} (${part.content.length} chars)]`,
                };
            }
            return part;
        });
        return { ...msg, content: nextParts };
    });
}

function buildCheckpointMessages(messagesList: readonly UnifiedMessage[]): UnifiedMessage[] {
    const systemMsgs = messagesList.filter((m) => m.role === "system");
    const nonSystem = messagesList.filter((m) => m.role !== "system");
    if (nonSystem.length <= 4) return [...messagesList];
    let tailStart = nonSystem.length - 4;
    while (tailStart > 0 && nonSystem[tailStart]?.role === "tool") {
        tailStart -= 1;
    }
    const middle = nonSystem.slice(0, tailStart);
    const tail = nonSystem.slice(tailStart);
    const toolNames = new Set<string>();
    const snippets: string[] = [];
    for (const m of middle) {
        for (const part of m.content) {
            if (part.type === "tool_call") toolNames.add(part.name);
            else if (part.type === "text" && snippets.length < 4 && part.text.trim()) {
                snippets.push(`${m.role}: ${part.text.trim().slice(0, 140)}`);
            }
        }
    }
    const checkpointText = [
        `[Context Checkpoint] Compacted ${middle.length} earlier messages to stay within context window.`,
        toolNames.size > 0 ? `Tools used: ${[...toolNames].join(", ")}` : "",
        snippets.length > 0 ? `Highlights:\n- ${snippets.join("\n- ")}` : "",
    ]
        .filter(Boolean)
        .join("\n");
    return [
        ...systemMsgs,
        { role: "user", content: [{ type: "text", text: checkpointText }] },
        ...tail,
    ];
}

export function maybeCompactLoopMessages(
    messagesList: UnifiedMessage[],
    contextWindowTokens: number,
    breakerState?: LoopCompactionState,
): { messages: UnifiedMessage[]; action: CompactionAction; estimatedTokens: number } {
    const estimatedTokens = estimateMessagesTokens(messagesList);
    const decision = shouldCompactContext({
        currentTokens: estimatedTokens,
        contextWindowTokens,
        outputReserveTokens: 4096,
        nextToolReserveTokens: 2048,
    });
    if (decision.action === "none") {
        return { messages: messagesList, action: "none", estimatedTokens };
    }
    if (breakerState) {
        breakerState.compactions = (breakerState.compactions ?? 0) + 1;
    }
    const compacted =
        decision.action === "tier1_prune"
            ? pruneOldToolResults(messagesList)
            : buildCheckpointMessages(messagesList);
    return {
        messages: compacted,
        action: decision.action,
        estimatedTokens: estimateMessagesTokens(compacted),
    };
}
