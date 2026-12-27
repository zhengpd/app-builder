const color = "(?:红|蓝|绿|黑|白)色|#[\\da-fA-F]{3}(?:[\\da-fA-F]{3})?";
const namedButtonColor = new RegExp(
    `^(?:把|将)([\\p{L}\\p{N}]{1,16}按钮)(?:的?颜色)?改(?:成|为)(${color})[。！!]?$`,
    "u",
);

const SENSITIVE_TOKENS = [
    "登录",
    "登陆",
    "权限",
    "密码",
    "支付",
    "付费",
    "退款",
    "删除",
    "清空",
    "隐藏",
    "移除",
    "替换",
    "归属",
    "导出",
    "导入",
    "管理员",
    "角色",
    "字段",
    "迁移",
    "login",
    "auth",
    "password",
    "permission",
    "admin",
    "payment",
    "delete",
    "export",
    "schema",
    "migration",
] as const;

const STOP_CHARS = new Set("的了和与并或再又把将要想请帮我你一个在上下");
const STOP_BIGRAMS = new Set([
    "一个",
    "一下",
    "可以",
    "需要",
    "希望",
    "支持",
    "当前",
    "这个",
    "什么",
    "功能",
    "模块",
    "改成",
    "改为",
    "修改",
    "调整",
    "添加",
    "新增",
    "增加",
    "设置",
    "设为",
    "换成",
    "变为",
    "按钮",
    "页面",
    "样式",
]);

function hasToken(text: string, token: string): boolean {
    if (/^[a-z0-9 ]+$/iu.test(token)) {
        const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "iu").test(text);
    }
    return text.includes(token);
}

function contentBigrams(text: string): Set<string> {
    const result = new Set<string>();
    for (const run of text.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
        for (let index = 0; index < run.length - 1; index += 1) {
            const gram = run.slice(index, index + 2);
            if (STOP_BIGRAMS.has(gram)) continue;
            if (gram.split("").some((ch) => STOP_CHARS.has(ch))) continue;
            result.add(gram);
        }
    }
    for (const word of text.toLowerCase().match(/[a-z]{4,}/g) ?? []) result.add(word);
    return result;
}

export function isSameButtonColorScope(original: string, candidate: string): boolean {
    const originalTarget = namedButtonColor.exec(original.trim())?.[1];
    const candidateTarget = namedButtonColor.exec(candidate.trim())?.[1];
    return Boolean(originalTarget && candidateTarget && originalTarget === candidateTarget);
}

export function evaluateInstructionScope(input: {
    readonly original: string;
    readonly merged: readonly string[];
    readonly candidate: string;
}): boolean {
    const original = input.original.trim();
    const candidate = input.candidate.trim();
    const merged = input.merged.map((item) => item.trim());
    const latest = merged.at(-1);
    if (latest && latest === candidate) return true;
    if (!latest && original === candidate) return true;
    if (isSameButtonColorScope(original, candidate)) return true;
    if (/[蓝红绿黑白黄紫橙粉灰]色|#[\da-fA-F]{3,6}/iu.test(candidate)) return false;
    const authCorpus = [original, ...merged].join(" ");
    if (
        SENSITIVE_TOKENS.some((token) => hasToken(candidate, token) && !hasToken(authCorpus, token))
    ) {
        return false;
    }
    const lowerCorpus = authCorpus.toLowerCase();
    const grams = contentBigrams(candidate);
    if (!grams.size) return false;
    let hits = 0;
    for (const gram of grams) if (lowerCorpus.includes(gram)) hits += 1;
    return hits >= 2;
}
