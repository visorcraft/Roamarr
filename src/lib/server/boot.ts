import { kit, getExistingDb, closeDb } from './db';
import { startScheduler, stopScheduler } from './scheduler';
import { ensureDefaultBenefitTemplates } from './benefitTemplates';
import { applyPendingRestore, cleanupRestoreOldDirectories } from './restore';
import { validateSecretFormat } from './crypto';

export type ShutdownOptions = {
	drainTimeoutMs?: number;
	exit?: (code: number) => void;
};

let shutdownPromise: Promise<void> | null = null;
let sigtermHandler: (() => void) | null = null;
let sigintHandler: (() => void) | null = null;

export function requireSecret(secret: string | undefined) {
	if (!secret) throw new Error('ROAMARR_SECRET is required to start Roamarr');
	const validation = validateSecretFormat(secret);
	if (!validation.ok) throw new Error(validation.error);
}

let booted = false;
let missingSecret = false;
let bootError: string | undefined;

export function isMissingSecret() {
	return missingSecret;
}

export function getBootError() {
	return bootError;
}

/**
 * Idempotent one-time boot: enforce secret, apply any pending restore from a
 * previous backup upload, open/migrate the kit database, ensure the settings
 * singleton, then start the scheduler.
 * Migrations always run before the scheduler ticks (global constraint:
 * "Migrations run on boot before the scheduler starts").
 *
 * If ROAMARR_SECRET is not set or the database cannot be opened, the app
 * records the state and returns early so the setup page can render diagnostics.
 * The request handler blocks every other route and the setup action.
 */
export function bootApp() {
	if (booted) return;
	booted = true;
	if (!process.env.ROAMARR_SECRET) {
		missingSecret = true;
		return;
	}

	try {
		requireSecret(process.env.ROAMARR_SECRET);

		// Apply a pending restore before opening the database so the replacement
		// directory is used on this boot.
		applyPendingRestore();

		// Trigger lazy open/migrate of the MongrelDB Kit singleton.
		kit.tableNames();

		// Pending restore is complete; remove the old database directory if one was
		// kept as a backup.
		cleanupRestoreOldDirectories();

		ensureDefaultBenefitTemplates();
		startScheduler();
		registerShutdownHooks();
		// Warm MiniLM/ONNX if admin previously enabled semantic search (non-blocking).
		void import('./embeddings')
			.then(async ({ getEmbeddingsConfig }) => {
				const cfg = getEmbeddingsConfig();
				if (cfg.enabled && cfg.status === 'ready') {
					const { ensureEmbeddingModel } = await import('./embeddings/model');
					await ensureEmbeddingModel(cfg.model);
				}
			})
			.catch((e) => console.error('[embeddings] warm-up failed', e));
	} catch (e) {
		bootError = e instanceof Error ? e.message : String(e);
	}
}

/**
 * Stop the scheduler, flush and close the database, then optionally exit.
 * Repeated and overlapping calls share one in-flight shutdown.
 */
export function gracefulShutdown(signal?: string, opts: ShutdownOptions = {}): Promise<void> {
	if (shutdownPromise) return shutdownPromise;
	shutdownPromise = (async () => {
		if (signal) console.info(`[boot] received ${signal}, shutting down gracefully`);
		try {
			const { drained } = await stopScheduler({ drainTimeoutMs: opts.drainTimeoutMs });
			if (!drained) console.warn('[boot] scheduler drain timed out');
		} catch (e) {
			console.error('[boot] scheduler shutdown failed', e);
		}
		try {
			getExistingDb()?.flush();
		} catch (e) {
			console.error('[boot] flush during shutdown failed', e);
		}
		try {
			closeDb();
		} catch (e) {
			console.error('[boot] close during shutdown failed', e);
		}
		if (opts.exit) opts.exit(0);
	})();
	return shutdownPromise;
}

/** Attach one SIGTERM and one SIGINT listener. Further calls do nothing. */
export function registerShutdownHooks(opts: ShutdownOptions = {}): void {
	if (sigtermHandler || sigintHandler) return;
	const exit = opts.exit ?? ((code: number) => process.exit(code));
	const drainTimeoutMs = opts.drainTimeoutMs;
	sigtermHandler = () => {
		void gracefulShutdown('SIGTERM', { drainTimeoutMs, exit });
	};
	sigintHandler = () => {
		void gracefulShutdown('SIGINT', { drainTimeoutMs, exit });
	};
	process.on('SIGTERM', sigtermHandler);
	process.on('SIGINT', sigintHandler);
}

/** Remove shutdown listeners registered by {@link registerShutdownHooks}. */
export function unregisterShutdownHooks(): void {
	if (sigtermHandler) {
		process.off('SIGTERM', sigtermHandler);
		sigtermHandler = null;
	}
	if (sigintHandler) {
		process.off('SIGINT', sigintHandler);
		sigintHandler = null;
	}
}

/** Test hook: drop shutdown listeners and boot flags. */
export function resetBootStateForTests(): void {
	unregisterShutdownHooks();
	shutdownPromise = null;
	booted = false;
	missingSecret = false;
	bootError = undefined;
}
