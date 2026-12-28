const DESIGN_CONSULT_EXCLUDE =
    /(?:存在哪里|如何存储|怎么存|为什么需要|怎么实现原理|what is a design|how is the design stored|where is the design)/iu;

const DESIGN_PREVIEW_ZH =
    /(?:(?:先|再)(?:帮我|给我)?(?:出|画|做|生成|来)(?:一个|一份|一张|一版|个|份|张|版)?.*?(?:设计图|设计稿|效果图|视觉稿|原型图|界面图|UI图)|(?:出|画|生成)(?:一个|一份|一张|一版|个|份|张|版)?(?:设计图|设计稿|效果图|视觉稿|原型图|界面图|UI图)(?:我)?看看)/iu;

// Require explicit preview/mockup/wireframe-first intent so building apps like
// "Create a design portfolio website" or "Create a design system app" is never hijacked.
const DESIGN_PREVIEW_EN =
    /(?:(?:show|create|generate|make|draw)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:ui\s+|visual\s+)?(?:(?:design|ui)\s+(?:preview|mockup|image)|(?:mockup|wireframe)\s*(?:preview|image|first)?)\b|(?:design|mockup|wireframe)\s+(?:preview|image)\s+first\b)/iu;

const EXPLICIT_DESIGN_REVISION_ZH =
    /(?:重新设计|重画|重新画|再出(?:一个|一份|一张|一版)(?:设计图|设计稿|效果图)?|换个风格(?:重画|重新设计|再出)|再生成(?:一张|一版)(?:设计图|设计稿|效果图))/iu;

const IMPLICIT_DESIGN_REVISION_ZH = /(?:不够好|不满意|不太满意|不好看|太丑)/iu;

const EXPLICIT_DESIGN_REVISION_EN =
    /(?:\bredesign\b|regenerate\s+(?:the\s+)?(?:design|mockup)|try\s+another\s+(?:design|mockup)|draw\s+(?:the\s+)?(?:design|mockup)\s+again)/iu;

const IMPLICIT_DESIGN_REVISION_EN = /\bnot good enough\b/iu;

const CODE_CHANGE_HINT =
    /(?:改成|改为|调浅|调深|阴影|边距|间距|按钮|接口|数据库|字段|逻辑|代码|修复|添加|新增|删除|\b(?:button|api|database|field|code|fix|add|remove|shadow|padding|margin)\b)/iu;

// Require explicit reference to the shown design ("按这个/按这版/照这个/按设计图")
// or a pure short confirmation phrase so "好的，做一个用户设置页面" is never hijacked.
const DESIGN_APPROVAL_ZH =
    /(?:^(?:可以|好的|好|行|不错|满意|就这样|就这个|挺好|很好|同意)[，,。！!\s]*(?:(?:就)?(?:按这个|按这版|按这个设计|按这版设计|按设计图?|照这个|照着这个)(?:设计图?|效果图?)?(?:实现|做|开始做|开发|构建|写代码|生成应用)?|(?:开始)?(?:实现|开发|构建)(?:吧|它)?[。.！!]?$)|(?:就)?按(?:这个|这版)(?:设计图?|效果图)?(?:实现|开发|构建|做吧))/iu;

const DESIGN_APPROVAL_EN =
    /(?:^(?:looks good|great|ok|okay|yes|approved|perfect)[,.!\s]*(?:(?:please\s+)?(?:implement|build|create|code)\s+(?:this|it|the app|from this design)\b|(?:go ahead|proceed)\b)[.!]?$|(?:implement|build)\s+(?:from\s+)?this\s+(?:design|mockup)\b)/iu;

export function isDesignPreviewRequest(message: string): boolean {
    const trimmed = message.trim();
    if (!trimmed || DESIGN_CONSULT_EXCLUDE.test(trimmed)) return false;
    return DESIGN_PREVIEW_ZH.test(trimmed) || DESIGN_PREVIEW_EN.test(trimmed);
}

export function isDesignRevisionRequest(message: string, hasActiveDesignReview: boolean): boolean {
    if (!hasActiveDesignReview) return false;
    const trimmed = message.trim();
    if (!trimmed || DESIGN_CONSULT_EXCLUDE.test(trimmed)) return false;
    if (EXPLICIT_DESIGN_REVISION_ZH.test(trimmed) || EXPLICIT_DESIGN_REVISION_EN.test(trimmed)) {
        return true;
    }
    if (CODE_CHANGE_HINT.test(trimmed)) return false;
    return IMPLICIT_DESIGN_REVISION_ZH.test(trimmed) || IMPLICIT_DESIGN_REVISION_EN.test(trimmed);
}

export function isDesignApprovalRequest(message: string, hasActiveDesignReview: boolean): boolean {
    if (!hasActiveDesignReview) return false;
    const trimmed = message.trim();
    if (!trimmed || DESIGN_CONSULT_EXCLUDE.test(trimmed)) return false;
    if (EXPLICIT_DESIGN_REVISION_ZH.test(trimmed) || EXPLICIT_DESIGN_REVISION_EN.test(trimmed)) {
        return false;
    }
    return DESIGN_APPROVAL_ZH.test(trimmed) || DESIGN_APPROVAL_EN.test(trimmed);
}
