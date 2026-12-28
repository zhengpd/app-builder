const VIDEO_CONSULT_EXCLUDE =
    /(?:存在哪里|如何存储|怎么存|为什么需要|实现原理|视频网站|视频播放器|video\s+player|video\s+platform|video\s+app|how\s+is\s+video\s+stored)/iu;

const VIDEO_GENERATE_ZH =
    /(?:(?:帮我|给我|先|再)?(?:生成|制作|做|来)(?:一个|一段|一条|一版)?(?:(?:\d+秒|手冲|产品|品牌|开场|背景|宣传|展示|氛围|动态|首屏)[^，。！？\n]{0,20})?视频(?:看看|素材|片段|背景)?|图生视频|文生视频)/iu;

const VIDEO_GENERATE_EN =
    /(?:(?:generate|create|make)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:\d+\s*s(?:ec)?\s+)?(?:(?:hero|background|promo|product|intro|short)\s+){0,3}video\b|\btext[- ]to[- ]video\b|\bimage[- ]to[- ]video\b)/iu;

export function isExplicitVideoGenerationRequest(message: string): boolean {
    const trimmed = message.trim();
    if (!trimmed || VIDEO_CONSULT_EXCLUDE.test(trimmed)) return false;
    return VIDEO_GENERATE_ZH.test(trimmed) || VIDEO_GENERATE_EN.test(trimmed);
}
