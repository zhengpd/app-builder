import type { IntentCandidate, IntentInput } from "./schema.js";

const simpleObject = "[\\p{L}\\p{N} _-]{1,42}";
const create = new RegExp(
    `^(?:(?:请|帮我|请帮我)?(?:创建|做|构建|新建)(?:一个|一款)?|(?:please )?(?:create|build|make) (?:a |an )?)(${simpleObject})[。.!]?$`,
    "iu",
);
const add = new RegExp(
    `^(?:(?:请|帮我)?(?:添加|增加|新增)|(?:please )?add )(${simpleObject}?)(?:(?:，|,|并|且| and |, )\\s*(保留|keep |preserve |不要增加|do not add )(${simpleObject}))?[。.!]?$`,
    "iu",
);
const consult =
    /^(?:(?:请解释|解释一下|告诉我)?数据(?:是)?如何(?:存储|保存)(?:的)?|(?:how (?:is|are) (?:the )?data (?:saved|stored)|where (?:is|are) (?:the )?data (?:saved|stored)))[?？。.]?$/iu;
const selectedColor =
    /^(?:请)?(?:将|把)?(?:选中的?(?:按钮|元素))?(?:颜色)?(?:改为|改成|设为|修改为)\s*(#[\da-f]{3}|#[\da-f]{6}|红色|蓝色|绿色|黑色|白色)[。.!]?$|^(?:please )?(?:change|set) (?:the )?selected (?:button|element)(?: color)? to\s*(#[\da-f]{3}|#[\da-f]{6}|red|blue|green|black|white)[.!]?$/iu;
const selectedSpacing =
    /^(?:请)?(?:(?:将|把)?(?:选中的?(?:按钮|元素))?)?(?:间距|内边距|外边距|宽度|高度)(?:改为|改成|设为)\s*\d{1,4}(?:px|rem|em|%)?[。.!]?$|^(?:please )?(?:change|set) (?:the )?selected (?:button|element) (?:spacing|padding|margin|width|height) to\s*\d{1,4}(?:px|rem|em|%)?[.!]?$/iu;
const selectedCopy =
    /^(?:请)?(?:将|把)?(?:选中的?(?:按钮|元素))?(?:文案|文本|文字)(?:改为|改成|设为)\s*(?:“([^”]{1,60})”|"([^"]{1,60})")[。.!]?$|^(?:please )?(?:change|set) (?:the )?selected (?:button|element)(?: text| copy| label) to\s*"([^"]{1,60})"[.!]?$/iu;

const composed =
    /(?:保留|不要|不再|取消|删除|添加|新增|增加|改成|改为|仅|只改|同时|并且|然后|如果|或者|以及|\b(?:and|or|not|without|except|remove|change|keep|preserve|then|instead|only|before|after)\b)/iu;
const sensitive =
    /(?:登陆|登录|权限|历史|归属|数据|字段|删除|账号|所有人|(?:^|\W)(?:login|permission|auth|ownership|history|historical|data|delete|field|schema|account)(?:$|\W))/iu;

export function needsScopeReview(message: string) {
    return sensitive.test(message);
}

function singleAction(
    quote: string,
    kind: IntentCandidate["actions"][number]["kind"],
    target?: IntentCandidate["targets"][number],
): IntentCandidate {
    return {
        goal: quote,
        actions: [
            {
                kind,
                description: quote,
                targetIds: target ? [target.id] : [],
                source: "explicit",
                quote,
            },
        ],
        targets: target ? [target] : [],
        constraints: [],
        ambiguities: [],
    };
}

function literalAdd(message: string): IntentCandidate | undefined {
    const match = message.match(add);
    const mention = match?.[1]?.trim();
    if (!mention || composed.test(mention) || needsScopeReview(mention)) return undefined;
    const candidate = singleAction(message, "add", {
        id: "addition",
        mention,
        kind: "feature",
        expectation: "new",
    });
    const phrase = match?.[2];
    const preserved = match?.[3]?.trim();
    if (!phrase || !preserved) return candidate;
    if (composed.test(preserved)) return undefined;
    const quote = `${phrase}${match?.[3]}`;
    candidate.constraints.push({
        kind: /^(?:不要|do not)/iu.test(phrase) ? "forbid" : "preserve",
        description: quote,
        targetIds: [],
        source: "explicit",
        quote,
    });
    return candidate;
}

export function recognizeLiteralIntent(input: IntentInput): IntentCandidate | undefined {
    const message = input.message.trim();
    if (message.length > 600) return undefined;
    if (consult.test(message)) return singleAction(message, "explain");
    if (
        input.evidence?.some(
            ({ kind }) =>
                kind === "plan" ||
                kind === "requirement" ||
                kind === "acceptance" ||
                kind === "memory_explicit" ||
                kind === "steer" ||
                kind === "clarification",
        )
    )
        return undefined;
    const selected = input.references?.filter((reference) => reference.selected);
    const selection = selected?.length === 1 ? selected[0] : undefined;
    if (input.hasBaseVersion && selection && isLiteralCosmeticModification(message)) {
        return singleAction(message, "modify", {
            id: "selection",
            mention: selection.mention,
            kind: selection.kind,
            expectation: "existing",
        });
    }
    const mention = message.match(create)?.[1]?.trim();
    if (mention && !composed.test(mention) && !needsScopeReview(mention)) {
        return singleAction(message, "create", {
            id: "application",
            mention,
            kind: "feature",
            expectation: "new",
        });
    }
    return literalAdd(message);
}

export function isLiteralCosmeticModification(message: string): boolean {
    const text = message.trim();
    return (
        selectedColor.test(text) || selectedSpacing.test(text) || isLiteralCopyModification(text)
    );
}

export function extractLiteralCopyTarget(message: string): string | undefined {
    const match = message.trim().match(selectedCopy);
    const value = (match?.[1] ?? match?.[2] ?? match?.[3])?.trim();
    return value ? value : undefined;
}

export function isLiteralCopyModification(message: string): boolean {
    return extractLiteralCopyTarget(message) !== undefined;
}

export function isLiteralMicroEditText(message: string): boolean {
    return isLiteralColorModification(message) || isLiteralCopyModification(message);
}

export function isLiteralColorModification(message: string): boolean {
    return selectedColor.test(message.trim());
}
