import { spawn } from 'node:child_process';
import { isPiBinaryMissing, resolveBundledPiExecutable } from './discovery.ts';
import { piLaunchCommand } from './launch.ts';

interface InspectOptions {
    readonly env?: NodeJS.ProcessEnv;
}

type PiInstallation = { state: 'installed'; executable: string; version?: string } | { state: 'missing' };

/** Inspect the same pi executable that the runtime would launch. */
export async function inspectPi(options?: InspectOptions): Promise<{ installation: PiInstallation }> {
    try {
        const { executable } = await resolveBundledPiExecutable({ env: options?.env ?? process.env });
        const version = await readVersion(executable, options);
        return { installation: { state: 'installed', executable, ...(version ? { version } : {}) } };
    } catch (error) {
        if (isPiBinaryMissing(error))
            return { installation: { state: 'missing' } };
        throw error;
    }
}

async function readVersion(executable: string, options?: InspectOptions): Promise<string | undefined> {
    const env = options?.env ?? process.env;
    return new Promise<string | undefined>((resolve) => {
        let output = '';
        let errorOutput = '';
        let settled = false;
        const finish = (value: string | undefined): void => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        let child: ReturnType<typeof spawn>;
        try {
            const { command, args } = piLaunchCommand(executable, ['--version']);
            child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        }
        catch {
            resolve(undefined);
            return;
        }
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            finish(undefined);
        }, 5_000);
        child.stdout?.on('data', (chunk: Buffer) => {
            if (output.length < 4_096)
                output += chunk.toString('utf8').slice(0, 4_096 - output.length);
        });
        // Some clients (e.g. Pi) print their version on stderr; stdout wins when both do.
        child.stderr?.on('data', (chunk: Buffer) => {
            if (errorOutput.length < 4_096)
                errorOutput += chunk.toString('utf8').slice(0, 4_096 - errorOutput.length);
        });
        child.on('error', () => finish(undefined));
        child.on('close', (code) => {
            const pattern = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/;
            const match = pattern.exec(output) ?? pattern.exec(errorOutput);
            finish(code === 0 ? match?.[0] : undefined);
        });
    });
}
