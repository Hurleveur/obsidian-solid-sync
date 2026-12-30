/** What the headless runner and the plugin tell each other, in files beside `data.json`. */

/** Written by the runner every `HEARTBEAT_MS`, and after each run. */
export const RUNNER_FILE = 'runner.json';
/** Written by the plugin to ask for a full check now. */
export const REQUEST_FILE = 'runner-request';
export const HEARTBEAT_MS = 30_000;

export interface RunnerStatus {
	/** When this was written: older than three heartbeats, the runner is gone. */
	at: string;
	pid: number;
	/** Notes and folders on the pods it is being told about as they change. */
	watching: number;
	/** The last full check that finished. */
	full?: { started: string; result?: string; error?: string };
}

/** The status in a `runner.json`, or null when no runner is at work behind it. */
export function readRunner(text: string, now = Date.now()): RunnerStatus | null {
	try {
		const status = JSON.parse(text) as RunnerStatus;
		return now - Date.parse(status.at) < 3 * HEARTBEAT_MS ? status : null;
	} catch {
		// Caught halfway through being written, or not ours: the next look decides.
		return null;
	}
}
