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

export function shouldCompactLoopContext(
    budget: { readonly estimatedTokens: number; readonly effectiveBudget: number },
    force = false,
): boolean {
    return force || budget.estimatedTokens / Math.max(1, budget.effectiveBudget) >= 0.85;
}
