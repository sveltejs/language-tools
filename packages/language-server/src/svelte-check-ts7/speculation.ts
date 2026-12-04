import { performance } from 'perf_hooks';

/** Early compilation is only a head start until TypeScript determines the actual program. */
export const MAX_SPECULATIVE_FILES = 64;
export const MAX_SPECULATIVE_MS = 100;

/** Limits speculative work, not the final program's diagnostics. An in-flight file isn't cancelled. */
export class SpeculativeDiagnosticsBudget {
    private files = 0;
    private startedAt: number | undefined;

    constructor(private readonly now: () => number = () => performance.now()) {}

    tryStartFile(): boolean {
        const now = this.now();
        this.startedAt ??= now;
        if (this.files >= MAX_SPECULATIVE_FILES || now - this.startedAt >= MAX_SPECULATIVE_MS) {
            return false;
        }
        this.files++;
        return true;
    }
}
