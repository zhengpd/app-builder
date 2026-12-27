interface MockMessageLike {
    readonly role: string;
    readonly content: readonly unknown[];
}

function readPromptMessage(messages: readonly MockMessageLike[]): string {
    const user = [...messages].reverse().find((entry) => entry.role === "user");
    const raw =
        user?.content
            .map((part) =>
                part && typeof part === "object" && "text" in part ? String(part.text) : "",
            )
            .join("") ?? "";
    try {
        const parsed = JSON.parse(raw) as { message?: unknown };
        if (typeof parsed.message === "string" && parsed.message.trim()) {
            return parsed.message.trim();
        }
    } catch {
        return "Build the requested application.";
    }
    return "Build the requested application.";
}

export function intentBuildProceedText(request: {
    readonly messages: readonly MockMessageLike[];
}): string {
    const message = readPromptMessage(request.messages).slice(0, 200);
    const quote =
        message.replace(/^(?:请)?(?:不要|别|禁止)|^(?:please )?(?:do not|don't|never)\s*/iu, "") ||
        message;
    return JSON.stringify({
        goal: message,
        actions: [
            {
                kind: "create",
                description: message,
                targetIds: [],
                source: "explicit",
                quote,
            },
        ],
        targets: [],
        constraints: [],
        ambiguities: [],
        conflicts: [],
    });
}
