export class BuildSemaphore {
    private active = 0;
    private readonly waiters: Array<() => void> = [];

    constructor(private readonly limit: number) {
        if (!Number.isInteger(limit) || limit < 1) {
            throw new Error("BuildSemaphore limit must be a positive integer.");
        }
    }

    async acquire(): Promise<() => void> {
        if (this.active < this.limit) {
            this.active += 1;
        } else {
            await new Promise<void>((resolve) => this.waiters.push(resolve));
        }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = this.waiters.shift();
            if (next) next();
            else this.active -= 1;
        };
    }
}
