import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

/** Explicit pi executable override; takes precedence over every other source. */
export const PI_BIN_ENV = 'WRENYARD_PI_BIN';
/** Packaged application resources directory holding the bundled `pi/` tree. */
export const RESOURCES_DIR_ENV = 'WRENYARD_RESOURCES_DIR';
export const PI_BINARY_MISSING = 'pi_binary_missing';

export type PiExecutableSource = 'env' | 'bundled' | 'path';

export interface ResolvedPiExecutable {
    readonly executable: string;
    readonly source: PiExecutableSource;
}

export interface ResolvePiOptions {
    readonly env?: NodeJS.ProcessEnv;
    /** Executable whose location anchors the packaged layout; defaults to process.execPath. */
    readonly execPath?: string;
    readonly platform?: NodeJS.Platform;
}

export interface PiCandidate {
    readonly source: PiExecutableSource;
    readonly path: string;
}

/** No usable pi executable was found from the override, the bundle or PATH. */
export class PiBinaryMissingError extends Error {
    readonly code = PI_BINARY_MISSING;

    constructor(readonly candidates: readonly PiCandidate[]) {
        super('pi executable not found: set WRENYARD_PI_BIN, install the bundled runtime or put pi on PATH');
        this.name = 'PiBinaryMissingError';
    }
}

export function isPiBinaryMissing(error: unknown): error is PiBinaryMissingError {
    return error instanceof PiBinaryMissingError;
}

function executableNames(platform: NodeJS.Platform): readonly string[] {
    return platform === 'win32' ? ['pi.cmd', 'pi.exe', 'pi'] : ['pi'];
}

/** Resources roots from the explicit override and the packaged daemon layout. */
export function bundledResourceRoots(options: ResolvePiOptions = {}): string[] {
    const env = options.env ?? process.env;
    const execDir = dirname(resolve(options.execPath ?? process.execPath));
    const roots: string[] = [];
    const explicit = env[RESOURCES_DIR_ENV]?.trim();
    if (explicit && isAbsolute(explicit))
        roots.push(explicit);
    if (basename(execDir) === 'wrenyard')
        roots.push(dirname(execDir));
    if (basename(execDir) === 'runtime' && basename(dirname(execDir)) === 'wrenyard')
        roots.push(dirname(dirname(execDir)));
    return [...new Set(roots.map((root) => resolve(root)))];
}

/** Bundled `Resources/pi/bin/pi` candidates for every resources root. */
export function bundledPiCandidates(options: ResolvePiOptions = {}): string[] {
    const names = executableNames(options.platform ?? process.platform);
    return bundledResourceRoots(options).flatMap((root) => names.map((name) => join(root, 'pi', 'bin', name)));
}

function pathCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
    const key = platform === 'win32'
        ? Object.keys(env).find((name) => name.toLowerCase() === 'path') ?? 'Path'
        : 'PATH';
    const names = executableNames(platform);
    return (env[key] ?? '').split(delimiter).filter((dir) => dir && isAbsolute(dir))
        .flatMap((dir) => names.map((name) => join(dir, name)));
}

/** A regular file the current user may execute (existence alone on win32). */
async function usable(path: string, platform: NodeJS.Platform): Promise<string | undefined> {
    try {
        if (!(await stat(path)).isFile())
            return undefined;
        await access(path, platform === 'win32' ? constants.F_OK : constants.X_OK);
    } catch {
        return undefined;
    }
    return await realpath(path).catch(() => path);
}

/**
 * Resolve the pi executable bundled-first: WRENYARD_PI_BIN, then the packaged
 * `Resources/pi/bin/pi`, then `pi` on PATH. An unusable candidate (missing,
 * relative, not a file or not executable) falls through to the next source.
 * Throws {@link PiBinaryMissingError} (`pi_binary_missing`) when none is usable.
 */
export async function resolveBundledPiExecutable(options: ResolvePiOptions = {}): Promise<ResolvedPiExecutable> {
    const env = options.env ?? process.env;
    const platform = options.platform ?? process.platform;
    const candidates: PiCandidate[] = [];
    const override = env[PI_BIN_ENV]?.trim();
    if (override)
        candidates.push({ source: 'env', path: override });
    for (const path of bundledPiCandidates({ ...options, env, platform }))
        candidates.push({ source: 'bundled', path });
    for (const path of pathCandidates(env, platform))
        candidates.push({ source: 'path', path });
    for (const candidate of candidates) {
        if (!isAbsolute(candidate.path))
            continue;
        const executable = await usable(candidate.path, platform);
        if (executable)
            return { executable, source: candidate.source };
    }
    throw new PiBinaryMissingError(candidates);
}
