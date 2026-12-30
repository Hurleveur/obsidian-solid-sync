/**
 * The parts of Obsidian the sync engine uses, on a plain folder in Node. Bundled in
 * place of the `obsidian` module (see `esbuild.config.mjs`).
 *
 * Kept to what Obsidian itself does where a sync decision reads it: a file's time in
 * whole milliseconds, so one `data.json` serves both, and dot-files left out of the
 * index. Every write lands beside its target first and is renamed onto it, so nobody
 * reading the folder (an assistant, a file sync) meets half a note.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

const REQUEST_TIMEOUT_MS = 60_000;

export const normalizePath = (p: string) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
export const parseYaml = (text: string): unknown => parse(text);
export function getFrontMatterInfo(content: string) {
	const m = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n|$)/.exec(content);
	return m ? { exists: true, frontmatter: m[1] ?? '' } : { exists: false, frontmatter: '' };
}

export async function requestUrl(opts: {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string | ArrayBuffer;
}) {
	const res = await fetch(opts.url, {
		method: opts.method ?? 'GET',
		headers: opts.headers,
		body: opts.body,
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const arrayBuffer = await res.arrayBuffer();
	const text = new TextDecoder().decode(arrayBuffer);
	const headers: Record<string, string> = {};
	res.headers.forEach((value, name) => (headers[name] = value));
	return {
		status: res.status,
		headers,
		arrayBuffer,
		text,
		get json(): unknown {
			return JSON.parse(text) as unknown;
		},
	};
}

/** What a person should see: conflicts, and a sync that keeps failing. */
export class Notice {
	static show: (message: string) => void = console.log;
	constructor(message?: string) {
		if (message) Notice.show(message);
	}
	setMessage() {}
	hide() {}
}

// Named by modules the engine shares with the plugin's screens; nothing is drawn here.
export class App {}
export class Plugin {}
export class PluginSettingTab {}
export class Setting {}
export class Modal {}
export const setIcon = () => {};

export class TFile {
	private last: { mtime: number; size: number };
	constructor(
		readonly path: string,
		private abs: string,
	) {
		this.last = statOf(abs);
	}
	/** Live, as Obsidian's is. A file deleted under a run keeps what was last seen. */
	get stat() {
		try {
			this.last = statOf(this.abs);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
		}
		return this.last;
	}
}

function statOf(abs: string) {
	const { mtimeMs, size } = fs.statSync(abs);
	return { mtime: Math.round(mtimeMs), size };
}

const bufferOf = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

export class Vault {
	configDir = '.obsidian';
	/** What a dry run would have done to the folder. Null outside one. */
	readonly planned: string[] | null;

	constructor(
		readonly root: string,
		dryRun = false,
	) {
		this.planned = dryRun ? [] : null;
	}

	abs(p: string) {
		return path.join(this.root, p);
	}

	private put(p: string, data: string | ArrayBuffer) {
		if (this.planned) {
			this.planned.push(`write ${p}`);
			return;
		}
		const target = fs.existsSync(this.abs(p)) ? fs.realpathSync(this.abs(p)) : this.abs(p);
		writeAtomic(
			target,
			typeof data === 'string' ? data : Buffer.from(data),
			// Out of sight of the folder's readers, and on the same disk as the target.
			this.abs(`${this.configDir}/plugins/solid-sync`),
		);
	}

	adapter = {
		exists: async (p: string) => fs.existsSync(this.abs(p)),
		read: async (p: string) => fs.readFileSync(this.abs(p), 'utf8'),
		readBinary: async (p: string) => bufferOf(fs.readFileSync(this.abs(p))),
		write: async (p: string, data: string) => this.put(p, data),
		writeBinary: async (p: string, data: ArrayBuffer) => this.put(p, data),
		append: async (p: string, data: string) => fs.appendFileSync(this.abs(p), data),
		mkdir: async (p: string) => void fs.mkdirSync(this.abs(p), { recursive: true }),
		rename: async (from: string, to: string) => {
			if (fs.existsSync(this.abs(to))) throw new Error(`Destination file already exists: ${to}`);
			fs.renameSync(this.abs(from), this.abs(to));
		},
		stat: async (p: string) => (fs.existsSync(this.abs(p)) ? statOf(this.abs(p)) : null),
		list: async (p: string) => {
			const entries = fs.readdirSync(this.abs(p), { withFileTypes: true });
			const named = (folders: boolean) =>
				entries.filter((e) => e.isDirectory() === folders).map((e) => `${p}/${e.name}`);
			return { files: named(false), folders: named(true) };
		},
	};

	getFileByPath(p: string): TFile | null {
		return fs.statSync(this.abs(p), { throwIfNoEntry: false })?.isFile() ? new TFile(p, this.abs(p)) : null;
	}
	getFolderByPath(p: string) {
		return fs.statSync(this.abs(p), { throwIfNoEntry: false })?.isDirectory() ? { path: p } : null;
	}
	getFiles(): TFile[] {
		return foldersUnder(this.root).flatMap((dir) =>
			fs
				.readdirSync(this.abs(dir), { withFileTypes: true })
				.filter((e) => !e.isDirectory() && !e.name.startsWith('.'))
				.map((e) => this.getFileByPath(dir ? `${dir}/${e.name}` : e.name))
				.filter((f): f is TFile => f !== null),
		);
	}

	async createFolder(p: string) {
		if (!this.planned) fs.mkdirSync(this.abs(p), { recursive: true });
	}
	async create(p: string, data: string) {
		if (fs.existsSync(this.abs(p))) throw new Error(`File already exists: ${p}`);
		this.put(p, data);
		return this.getFileByPath(p) ?? { path: p, stat: { mtime: 0, size: 0 } };
	}
	async createBinary(p: string, data: ArrayBuffer) {
		if (fs.existsSync(this.abs(p))) throw new Error(`File already exists: ${p}`);
		this.put(p, data);
		return this.getFileByPath(p) ?? { path: p, stat: { mtime: 0, size: 0 } };
	}
	async modify(f: TFile, data: string) {
		this.put(f.path, data);
	}
	async modifyBinary(f: TFile, data: ArrayBuffer) {
		this.put(f.path, data);
	}
	async read(f: TFile) {
		return this.adapter.read(f.path);
	}
	async readBinary(f: TFile) {
		return this.adapter.readBinary(f.path);
	}

	/** Into the vault's own `.trash`, where Obsidian's own setting can put them too. */
	async trash({ path: p }: { path: string }) {
		if (this.planned) {
			this.planned.push(`trash ${p}`);
			return;
		}
		const { dir, name, ext } = path.parse(this.abs(`.trash/${p}`));
		fs.mkdirSync(dir, { recursive: true });
		let to = path.join(dir, name + ext);
		for (let n = 2; fs.existsSync(to); n++) to = path.join(dir, `${name} ${n}${ext}`);
		fs.renameSync(this.abs(p), to);
	}
}

/** Every folder Obsidian would index, as vault paths; `''` is the vault itself. */
export function foldersUnder(root: string): string[] {
	const out = [''];
	for (const dir of out) {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
		} catch (e) {
			// Deleted between being listed and being read.
			if (dir && (e as NodeJS.ErrnoException).code === 'ENOENT') continue;
			throw e;
		}
		for (const e of entries) {
			if (e.isDirectory() && !e.name.startsWith('.')) out.push(dir ? `${dir}/${e.name}` : e.name);
		}
	}
	return out;
}

export function writeAtomic(target: string, data: string | Buffer, tmpDir = path.dirname(target)) {
	fs.mkdirSync(path.dirname(target), { recursive: true });
	const tmp = path.join(tmpDir, `.${path.basename(target)}.${process.pid}.tmp`);
	try {
		const mode = fs.statSync(target, { throwIfNoEntry: false })?.mode;
		fs.writeFileSync(tmp, data, mode === undefined ? {} : { mode });
		fs.renameSync(tmp, target);
	} catch (e) {
		fs.rmSync(tmp, { force: true });
		throw e;
	}
}
