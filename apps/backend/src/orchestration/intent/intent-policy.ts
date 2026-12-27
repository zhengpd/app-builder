import { isLiteralMicroEditText } from "./literal-rules.js";
import type { IntentCandidate, IntentDecision, IntentInput, IntentIR } from "./schema.js";

const dataBoundary =
    /(?:归属|权限|仅能看到|只能看到|只能看|已有数据|历史数据|字段|所有人|(?:^|[^\p{L}])(?:ownership|permission|own tasks|existing data|historical data|field|schema|access control)(?:$|[^\p{L}]))/iu;
const clearWrite =
    /(?:请(?:修改|实现|修复|添加|删除|增加)|帮我(?:修改|实现|修复|添加|删除|增加)|(?:并|再|同时)(?:修改|实现|修复|添加|删除|增加)|\b(?:please|and|then) (?:modify|implement|fix|add|remove|delete|repair)\b)/iu;
const imperativeWrite =
    /^(?:请|帮我)?(?:修改|更新|新增|添加|删除|创建|新建|修复|实现|重构)|^(?:请|帮我)?(?:把|将)[^，。；]{1,20}?(?:改成|改为|修改)|^(?:please\s+)?(?:modify|update|add|create|build|implement|fix|remove|delete|repair|change)\b/iu;
const embeddedWrite =
    /(?:把|将)[^，。；？?]{1,20}?(?:改成|改为)|(?:改成|改为|设为|换成)|(?:(?:顺便|另外|同时|并且|以及|然后)\s*(?:能否|可否|帮我)?\s*(?:修改|添加|新增|增加|加一下|加个|加|删除|实现|更新)|(?:能否|可否)\s*(?:加一下|加|修改|实现))|\b(?:and|also|then|plus)\s+(?:please\s+)?(?:modify|update|change|add|create|build|implement|fix|remove|delete|repair|set)\b/iu;
const explicitScope =
    /(?:\b(?:only|preserve|keep|without|do not|don't)\b|保留|不要|禁止|只改|仅修改)/iu;
const historicalIntent = /(?:历史|现有|已有|existing|historical|legacy)/iu;
const ownershipScope =
    /(?:归属|自己的(?:任务|记录|数据)|只能看|只能看到|仅能看到|只有.{1,16}能|(?:^|[^\p{L}])only [^\n.]{0,30} can (?:view|see|access)|\b(?:ownership|own (?:tasks|records|data))\b)/iu;
const uncertain =
    /(?:不明|不清|未知|不确定|未确认|未决定|没有归属|待确认|unknown|unclear|unspecified|not sure)/iu;
const unresolvedPointer = /^(?:这个|那个|该|选中的?|(?:(?:the )?selected|this|that)\b)/iu;
const nonCriticalImpact =
    /^(?:layout|visual|implementation|ui_detail|布局|视觉|样式细节|实现细节)$/iu;
const clarify = (...questions: string[]): IntentDecision => ({ outcome: "clarify", questions });

function localized(input: IntentInput, chinese: string, english: string): string {
    return /\p{Script=Han}/u.test(input.message) ? chinese : english;
}

function question(input: IntentInput, chinese: string, english: string): IntentDecision {
    return clarify(localized(input, chinese, english));
}

export function unsafeFallback(input: IntentInput): IntentDecision {
    if (dataBoundary.test(input.message)) {
        return question(
            input,
            "请确认涉及的数据保留、历史数据处理方式或访问范围。",
            "Please confirm what data to retain, how existing records should be handled, or who should have access.",
        );
    }
    return question(
        input,
        "请说明想咨询还是修改，并确认要处理的对象和需要保留的内容。",
        "Are you asking a question or requesting a change? Please specify the target and what should be preserved.",
    );
}

export function materialAmbiguities(ir: IntentIR): IntentIR["ambiguities"] {
    return ir.ambiguities.filter((item) => {
        if (!nonCriticalImpact.test(item.impact) || !item.targetIds.length) return true;
        return item.targetIds.some((id) => {
            const target = ir.targets.find((candidate) => candidate.id === id);
            const linkedWrite = ir.actions.some(
                (action) =>
                    action.targetIds.includes(id) &&
                    action.kind !== "explain" &&
                    action.kind !== "diagnose" &&
                    action.kind !== "remove",
            );
            return !(target?.resolution === "resolved" && linkedWrite);
        });
    });
}

function questionForTargets(input: IntentInput, ir: IntentIR): IntentDecision | undefined {
    const ambiguities = materialAmbiguities(ir);
    if (ambiguities.length) return clarify(...ambiguities.map(({ description }) => description));
    const ambiguous = ir.targets.find(({ resolution }) => resolution === "ambiguous");
    if (ambiguous) {
        const mention = ambiguous.mention.slice(0, 320);
        return question(
            input,
            `“${mention}”指的是哪个对象？`,
            `Which object does “${mention}” refer to?`,
        );
    }
    const missingReference = ir.targets.find(
        ({ mention, resolution }) => resolution === "missing" && unresolvedPointer.test(mention),
    );
    if (missingReference) {
        const mention = missingReference.mention.slice(0, 320);
        return question(
            input,
            `请指出“${mention}”对应的对象。`,
            `Please identify the object referred to as “${mention}”.`,
        );
    }
    for (const action of ir.actions) {
        if (action.kind !== "remove") continue;
        const targets = ir.targets.filter(({ id }) => action.targetIds.includes(id));
        const unresolved = targets.some(({ resolution }) => resolution !== "resolved");
        if (!targets.length || unresolved) {
            return question(
                input,
                "请指出要修改的具体对象，以便核验它在当前版本中的状态。",
                "Which object should be changed? Please identify it in the current version.",
            );
        }
    }
    return undefined;
}

function isInterrogativeWriteClause(message: string, quote: string): boolean {
    const offset = message.indexOf(quote);
    if (offset === -1) return false;
    const leftPart =
        message
            .slice(0, offset)
            .split(/[？?!。；;，,\n]/u)
            .pop() ?? "";
    const rightPart = message.slice(offset).split(/[？?!。；;，,\n]/u)[0] ?? quote;
    return /(为什么|为何|怎么|怎样|如何|能否|可否|是否|吗|呢|\bhow\b|\bwhy\b|\bcan\s+(?:we|i)\b|\bshould\s+(?:we|i)\b)/iu.test(
        leftPart + rightPart,
    );
}

function explainBoundaryQuestion(input: IntentInput, ir: IntentIR): IntentDecision | undefined {
    if (ir.actions.some(({ source }) => source !== "explicit")) {
        return question(
            input,
            "请确认只需要解释说明，还是需要实际修改应用。",
            "Please confirm whether you only want an explanation or also want changes applied.",
        );
    }
    if (
        clearWrite.test(input.message) ||
        imperativeWrite.test(input.message.trim()) ||
        embeddedWrite.test(input.message)
    ) {
        return question(
            input,
            "请确认这次是否还需要实现或修复你在问题中提到的改动。",
            "Should the changes mentioned in your question also be implemented?",
        );
    }
    return undefined;
}

function boundaryQuestion(input: IntentInput, ir: IntentIR): IntentDecision | undefined {
    const wantsOnlyAnswer = ir.actions.every(
        ({ kind }) => kind === "explain" || kind === "diagnose",
    );
    if (wantsOnlyAnswer) return explainBoundaryQuestion(input, ir);
    if (
        ir.actions.some(
            ({ kind, source }) =>
                kind !== "explain" && kind !== "diagnose" && source === "inferred",
        )
    ) {
        return question(
            input,
            "请确认需要实际执行哪些改动。",
            "Please confirm which changes to make.",
        );
    }
    const guards = ir.constraints.filter(({ source }) => source === "explicit");
    if (explicitScope.test(input.message) && !guards.length) {
        return question(
            input,
            "请确认改动边界以及哪些功能、页面或数据需要保留。",
            "Please confirm the scope and which features, pages, or data must be preserved.",
        );
    }
    const interrogativeWrite = ir.actions.some(
        (action) =>
            action.kind !== "explain" &&
            action.kind !== "diagnose" &&
            action.source === "explicit" &&
            action.quote &&
            isInterrogativeWriteClause(input.message, action.quote),
    );
    if (interrogativeWrite) {
        return question(
            input,
            "请确认这次是需要实际修改应用，还是只需要解释如何实现。",
            "Please confirm whether you want the change applied or only an explanation.",
        );
    }
    return dataBoundaryQuestion(input);
}

function hasApplicableHistoryRule(input: IntentInput): boolean {
    const historyRule = (text: string) =>
        historicalIntent.test(text) &&
        !uncertain.test(text) &&
        (ownershipScope.test(text) || /(?:保留|不迁移|不修改|keep|preserve)/iu.test(text));
    if (historyRule(input.message)) return true;
    return Boolean(
        input.evidence?.some((item) => {
            if (item.kind !== "clarification" && item.kind !== "requirement") return false;
            const answer = item.answer ?? item.text;
            const questionTopic =
                item.question &&
                (historicalIntent.test(item.question) || ownershipScope.test(item.question));
            return (
                historyRule(answer) ||
                Boolean(
                    questionTopic &&
                    !uncertain.test(answer) &&
                    (ownershipScope.test(answer) || /(?:归属|保留|创建者|所有人)/u.test(answer)),
                )
            );
        }),
    );
}

function dataBoundaryQuestion(input: IntentInput): IntentDecision | undefined {
    const answerTexts = (input.evidence ?? []).map((item) => item.answer ?? item.text);
    const uncertainHistory = [input.message, ...answerTexts].some(
        (text) => historicalIntent.test(text) && uncertain.test(text),
    );
    if (
        input.hasBaseVersion &&
        !hasApplicableHistoryRule(input) &&
        (ownershipScope.test(input.message) ||
            (dataBoundary.test(input.message) && uncertainHistory))
    ) {
        return question(
            input,
            "请确认历史数据的归属和处理规则。",
            "Please confirm who owns the existing records and how they should be handled.",
        );
    }
    return undefined;
}

function confirmationReason(input: IntentInput, candidate: IntentCandidate): string | undefined {
    if (!candidate.conflicts?.length) return undefined;
    const details = [
        ...new Set(
            candidate.conflicts.map(({ quote, evidenceQuote }) =>
                localized(
                    input,
                    `当前要求“${quote}”，已有确认“${evidenceQuote}”。`,
                    ` Current request: “${quote}”. Previously confirmed: “${evidenceQuote}”.`,
                ),
            ),
        ),
    ]
        .sort()
        .join("");
    return localized(
        input,
        `请确认是否变更以下已确认范围。${details}`,
        `Please confirm the scope change.${details}`,
    );
}

function canMicroEdit(input: IntentInput, ir: IntentIR): boolean {
    const target = ir.targets[0];
    return (
        !!target &&
        input.hasBaseVersion &&
        ir.actions.length === 1 &&
        ir.actions[0]?.kind === "modify" &&
        ir.actions[0].source === "explicit" &&
        ir.actions[0].targetIds.length === 1 &&
        ir.actions[0].targetIds[0] === target.id &&
        ir.targets.length === 1 &&
        target.resolution === "resolved" &&
        target.kind === "element" &&
        target.reference.selected === true &&
        target.reference.locality === "isolated" &&
        !input.references?.some(({ kind }) => kind === "resource") &&
        isLiteralMicroEditText(input.latestInstruction ?? input.message)
    );
}

export function decideIntent(
    input: IntentInput,
    ir: IntentIR,
    candidate: IntentCandidate,
    approvedConfirmation?: (reason: string) => boolean,
): IntentDecision {
    if (!ir.actions.length) return unsafeFallback(input);
    const pending = questionForTargets(input, ir) ?? boundaryQuestion(input, ir);
    if (pending) return pending;
    if (ir.actions.every(({ kind }) => kind === "explain" || kind === "diagnose")) {
        return { outcome: "proceed", route: "explain_only" };
    }
    const reason = confirmationReason(input, candidate);
    if (reason && reason.length > 600) {
        return question(
            input,
            "本次请求涉及多项已确认的约束。请指出希望优先调整的范围。",
            "This request affects multiple confirmed constraints. Which part of the scope should be adjusted first?",
        );
    }
    if (reason && !approvedConfirmation?.(reason)) return { outcome: "confirm", reason };
    if (input.mode === "plan") return { outcome: "proceed", route: "plan_only" };
    if (canMicroEdit(input, ir)) return { outcome: "proceed", route: "micro_edit" };
    return {
        outcome: "proceed",
        route: input.hasBaseVersion ? "feature_iteration" : "greenfield_fullstack",
    };
}
