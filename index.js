#!/usr/bin/env node

// SFTP Transfer Plugin for xyOps
// Copyright (c) 2026 PixlCore LLC
// MIT License

const fs = require('fs');
const Path = require('path');
const PosixPath = require('path').posix;
const { createHash, randomBytes } = require('crypto');
const { Client } = require('ssh2');

const app = {
	conn: null,
	sftp: null,
	finalSent: false,
	shuttingDown: false,
	started: Date.now(),
	progressDone: 0,
	progressTotal: 0,
	progressLabel: '',
	verbose: false,
	
	async run() {
		// Read the full xyOps job JSON from STDIN.
		const job = await readJob();
		this.job = job;
		this.params = job.params || {};
		this.secrets = collectSecrets(job);
		this.started = Date.now();
		this.verbose = toBool(this.params.verbose, false);
		
		// Validate the selected tool before connecting, so config mistakes are easy to spot.
		const tool = String(this.params.tool || '').trim();
		const func = 'tool_' + tool;
		if (!tool || !this[func]) {
			return this.fatal('tool', 'Unknown or missing tool: ' + (tool || '(none)'));
		}
		
		this.installSignalHandlers();
		await this.connect();
		
		// Let the selected tool do the actual SFTP work.
		await this[func]();
	},
	
	async connect() {
		const target = parseTarget(
			String(this.params.hostname || '').trim(),
			String(this.params.username || resolveNamedValue('SFTP_USER', this.secrets) || '').trim(),
			this.params.port
		);
		const auth = resolveAuth(this.params, this.secrets);
		const timeoutSec = toPositiveInt(this.params.connect_timeout_sec, 30);
		const config = buildSshConfig(target, auth, this.params.host_fingerprint, timeoutSec);
		
		if (this.verbose) {
			config.debug = (message) => process.stderr.write(`[ssh2] ${message}\n`);
		}
		
		console.log(`Connecting to SFTP server: ${target.username}@${target.host}:${target.port}...`);
		
		this.conn = await connectSsh(config);
		this.conn.on('error', (err) => {
			if (this.shuttingDown || this.finalSent) return;
			this.fatal('sftp', err && err.message ? err.message : 'SFTP connection error.');
		});
		
		this.sftp = await openSftp(this.conn);
		const home = await this.realpath('.');
		console.log(`Connected. Remote working directory: ${home || '.'}`);
	},
	
	async tool_uploadFiles() {
		// Upload local files to the SFTP server. Blank local path means xyOps job temp dir.
		const localPath = this.params.localPath || './';
		const remotePath = normalizeRemotePath(this.params.remotePath || '');
		const recursive = toBool(this.params.recursive, false);
		const atomic = toBool(this.params.atomic, false);
		const matcher = makeGlobMatcher(this.params.filespec || '*');
		const files = await listLocalFiles(localPath, recursive, matcher);
		
		if (!files.length) {
			return this.sendFinal({
				code: 0,
				data: { files: [], bytes: 0, count: 0 }
			});
		}
		
		const uploaded = [];
		const bytes = files.reduce((sum, file) => sum + file.size, 0);
		this.setProgressTotal(bytes, 'uploading');
		
		for (const file of files) {
			const remoteFile = joinRemotePath(remotePath, file.relative);
			
			// Keep temporary uploads beside the destination, with a separate name for every transfer.
			const transferFile = atomic ? remoteFile + '.' + randomBytes(6).toString('hex') + '.part' : remoteFile;
			const remoteDir = PosixPath.dirname(remoteFile);
			
			this.setProgressLabel(`Uploading ${file.relative}`);
			if (remoteDir && (remoteDir !== '.')) await this.ensureRemoteDir(remoteDir);
			try {
				await this.fastPut(file.path, transferFile, file.size, file.relative);
				if (atomic) await this.renameRemote(transferFile, remoteFile);
			}
			catch (err) {
				if (atomic) await this.unlink(transferFile).catch(() => {});
				throw err;
			}
			
			uploaded.push({
				localPath: file.path,
				remotePath: remoteFile,
				filename: file.name,
				size: file.size
			});
		}
		
		this.sendFinal({
			code: 0,
			data: { files: uploaded, bytes, count: uploaded.length }
		});
	},
	
	async tool_downloadFiles() {
		// Download remote SFTP files to local disk. Blank local path means xyOps job temp dir.
		const remotePath = normalizeRemotePath(this.params.remotePath || '');
		const localPath = Path.resolve(this.params.localPath || './');
		const recursive = toBool(this.params.recursive, false);
		const atomic = toBool(this.params.atomic, false);
		const matcher = makeGlobMatcher(this.params.filespec || '*');
		const files = await this.selectRemoteFiles(remotePath, recursive, matcher);
		const downloaded = [];
		const attached = [];
		const bytes = files.reduce((sum, file) => sum + file.size, 0);
		
		this.setProgressTotal(bytes, 'downloading');
		
		for (const file of files) {
			const relPath = sanitizeRelativePath(recursive ? file.relative : file.name);
			const localFile = Path.resolve(localPath, fromPosixPath(relPath));
			
			// A unique name keeps existing .part files and concurrent downloads separate.
			const transferFile = atomic ? localFile + '.' + randomBytes(6).toString('hex') + '.part' : localFile;
			
			this.setProgressLabel(`Downloading ${relPath}`);
			await ensureLocalDir(Path.dirname(localFile));
			try {
				await this.fastGet(file.path, transferFile, file.size, relPath);
				if (atomic) await fs.promises.rename(transferFile, localFile);
			}
			catch (err) {
				if (atomic) await fs.promises.unlink(transferFile).catch(() => {});
				throw err;
			}
			
			if (toBool(this.params.delete, false)) {
				await this.unlink(file.path);
			}
			
			downloaded.push({
				remotePath: file.path,
				localPath: localFile,
				filename: file.name,
				size: file.size,
				modifiedAt: file.modifiedAt || ''
			});
			attached.push(localFile);
		}
		
		this.sendFinal({
			code: 0,
			files: toBool(this.params.attach, true) ? attached : [],
			data: { files: downloaded, bytes, count: downloaded.length }
		});
	},
	
	async tool_listFiles() {
		// List remote SFTP files and return their metadata as job data.
		const remotePath = normalizeRemotePath(this.params.remotePath || '');
		const recursive = toBool(this.params.recursive, false);
		const matcher = makeGlobMatcher(this.params.filespec || '*');
		const files = await this.selectRemoteFiles(remotePath, recursive, matcher);
		const bytes = files.reduce((sum, file) => sum + file.size, 0);
		
		this.sendTable(files);
		this.sendFinal({
			code: 0,
			data: { files, bytes, count: files.length }
		});
	},
	
	async tool_deleteFiles() {
		// Delete remote SFTP files, with an optional dry run for safe workflow testing.
		const remotePath = normalizeRemotePath(this.params.remotePath || '');
		const recursive = toBool(this.params.recursive, false);
		const dry = toBool(this.params.dry, false);
		const matcher = makeGlobMatcher(this.params.filespec || '*');
		const files = await this.selectRemoteFiles(remotePath, recursive, matcher);
		const bytes = files.reduce((sum, file) => sum + file.size, 0);
		const deleted = [];
		
		this.setProgressTotal(files.length, dry ? 'dry run' : 'deleting');
		
		for (const file of files) {
			this.setProgressLabel((dry ? 'Dry run: ' : 'Deleting ') + file.path);
			if (!dry) await this.unlink(file.path);
			deleted.push(file);
			this.finishTransferProgress(1);
		}
		
		this.sendFinal({
			code: 0,
			data: { files: deleted, bytes, count: deleted.length, dry }
		});
	},
	
	async selectRemoteFiles(remotePath, recursive, matcher) {
		// Gather remote file metadata, then apply filters, sorting and max count.
		let files = await this.walkRemote(remotePath, recursive, remotePath);
		files = files.filter((file) => matcher(file.name));
		files = applyDateFilters(files, this.params.older, this.params.newer);
		files = sortFiles(files, this.params.sort || '');
		
		const max = toPositiveInt(this.params.max, 0);
		if (max > 0) files = files.slice(0, max);
		
		return files;
	},
	
	async walkRemote(remotePath, recursive, rootPath) {
		// Recursively list remote directories when requested. Directories are not returned.
		const dir = remotePath || '.';
		let list = null;
		
		try {
			list = await this.readdir(dir);
		}
		catch (err) {
			// If the remote path is a file instead of a directory, return that one file.
			const stat = await this.statFileMaybe(dir);
			if (stat && stat.isFile()) {
				return [this.buildRemoteFile(dir, PosixPath.basename(dir), stat, rootPath)];
			}
			throw new Error(`Failed to list remote path '${dir}': ${err.message}`);
		}
		
		const files = [];
		for (const item of list) {
			if (!item || (item.filename === '.') || (item.filename === '..')) continue;
			const attrs = item.attrs || {};
			const itemPath = joinRemotePath(remotePath, item.filename);
			
			if (attrs.isDirectory && attrs.isDirectory()) {
				if (recursive) {
					const subFiles = await this.walkRemote(itemPath, recursive, rootPath);
					files.push(...subFiles);
				}
			}
			else if (attrs.isFile && attrs.isFile()) {
				files.push(this.buildRemoteFile(itemPath, item.filename, attrs, rootPath));
			}
		}
		
		return files;
	},
	
	buildRemoteFile(filePath, filename, attrs, rootPath) {
		// Normalize ssh2 ATTRS into plain JSON that xyOps can merge into job output.
		return {
			name: filename,
			path: normalizeRemotePath(filePath),
			relative: relativeRemotePath(rootPath, filePath),
			size: Number(attrs.size) || 0,
			mode: attrs.mode || 0,
			uid: attrs.uid || 0,
			gid: attrs.gid || 0,
			modifiedAt: attrs.mtime ? new Date(attrs.mtime * 1000).toISOString() : '',
			rawModifiedAt: attrs.mtime || 0
		};
	},
	
	async fastPut(localPath, remotePath, size, label) {
		// ssh2 can report progress within a single transfer via the step callback.
		let lastTransferred = 0;
		await new Promise((resolve, reject) => {
			this.sftp.fastPut(localPath, remotePath, {
				step: (transferred) => {
					lastTransferred = transferred;
					this.reportTransferProgress(transferred, size, label);
				}
			}, (err) => err ? reject(err) : resolve());
		});
		this.finishTransferProgress(size || lastTransferred || 0);
	},
	
	async renameRemote(oldPath, newPath) {
		// POSIX rename can atomically replace an existing destination without deleting it first.
		try {
			return await callSftp(this.sftp, 'ext_openssh_rename', oldPath, newPath);
		}
		catch (err) {
			// ssh2 throws when the extension is not advertised. A server may also reject it
			// with SSH_FX_OP_UNSUPPORTED (8). Preserve all other errors without retrying.
			if ((err.code !== 8) && (err.message !== 'Server does not support this extended request')) throw err;
		}
		
		// Standard SFTP rename still supports new filenames on servers without the extension.
		// Never unlink the destination to work around its restriction on existing files.
		try {
			return await callSftp(this.sftp, 'rename', oldPath, newPath);
		}
		catch (err) {
			throw new Error(`Failed to rename temporary upload to '${newPath}': ${err.message}. This server does not support POSIX rename; standard SFTP rename cannot replace an existing file.`);
		}
	},
	
	async fastGet(remotePath, localPath, size, label) {
		// The progress math is global across all files in the job, not just the active file.
		let lastTransferred = 0;
		await new Promise((resolve, reject) => {
			this.sftp.fastGet(remotePath, localPath, {
				step: (transferred) => {
					lastTransferred = transferred;
					this.reportTransferProgress(transferred, size, label);
				}
			}, (err) => err ? reject(err) : resolve());
		});
		this.finishTransferProgress(size || lastTransferred || 0);
	},
	
	reportTransferProgress(transferred, size, label) {
		if (!this.progressTotal) return;
		const done = Math.min(this.progressDone + Math.min(transferred, size || transferred), this.progressTotal);
		this.sendUpdate({
			progress: done / this.progressTotal,
			status: this.progressLabel || label || ''
		});
	},
	
	finishTransferProgress(amount) {
		this.progressDone += amount;
		if (this.progressTotal) {
			this.sendUpdate({
				progress: Math.min(this.progressDone / this.progressTotal, 1),
				status: this.progressLabel
			});
		}
	},
	
	setProgressTotal(total, label) {
		this.progressDone = 0;
		this.progressTotal = total || 0;
		this.progressLabel = label || '';
		if (this.progressTotal) this.sendUpdate({ progress: 0, status: titleCase(label) });
	},
	
	setProgressLabel(label) {
		this.progressLabel = label || '';
		if (label) this.sendUpdate({ status: label });
	},
	
	async ensureRemoteDir(dir) {
		// SFTP has no portable recursive mkdir, so create one path segment at a time.
		const cleanDir = normalizeRemotePath(dir);
		if (!cleanDir || (cleanDir === '.') || (cleanDir === '/')) return;
		
		const absolute = cleanDir.startsWith('/');
		const parts = cleanDir.split('/').filter(Boolean);
		let current = absolute ? '/' : '';
		
		for (const part of parts) {
			current = current && (current !== '/') ? PosixPath.join(current, part) : (absolute ? '/' + part : part);
			await this.mkdirIgnoreExisting(current);
		}
	},
	
	async mkdirIgnoreExisting(dir) {
		try {
			await this.mkdir(dir);
		}
		catch (err) {
			const stat = await this.statFileMaybe(dir);
			if (stat && stat.isDirectory && stat.isDirectory()) return;
			throw err;
		}
	},
	
	async statFileMaybe(filePath) {
		try { return await this.stat(filePath); }
		catch (err) { return null; }
	},
	
	readdir(remotePath) {
		return callSftp(this.sftp, 'readdir', remotePath);
	},
	
	stat(remotePath) {
		return callSftp(this.sftp, 'stat', remotePath);
	},
	
	mkdir(remotePath) {
		return callSftp(this.sftp, 'mkdir', remotePath);
	},
	
	unlink(remotePath) {
		return callSftp(this.sftp, 'unlink', remotePath);
	},
	
	realpath(remotePath) {
		return callSftp(this.sftp, 'realpath', remotePath);
	},
	
	sendTable(files) {
		// Provide a small table for human-friendly job details, in addition to JSON data.
		const rows = files.slice(0, 100).map((file) => [
			file.path,
			formatBytes(file.size),
			file.modifiedAt || file.rawModifiedAt || ''
		]);
		
		this.sendUpdate({
			table: {
				title: 'SFTP File Listing',
				header: ['Remote Path', 'Size', 'Modified'],
				rows,
				caption: files.length > 100 ? `Showing first 100 of ${files.length} files.` : `${files.length} file(s) found.`
			}
		});
	},
	
	sendUpdate(payload) {
		payload.xy = 1;
		console.log(JSON.stringify(payload));
	},
	
	fatal(code, description) {
		return this.sendFinal({ code, description });
	},
	
	sendFinal(payload) {
		if (this.finalSent) return;
		this.finalSent = true;
		payload.xy = 1;
		
		try {
			if (this.conn) this.conn.end();
		}
		catch (err) {
			// Ignore close errors while finishing the job.
		}
		
		process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(0));
	},
	
	installSignalHandlers() {
		const handler = (signal) => {
			this.shuttingDown = true;
			try {
				if (this.conn) this.conn.end();
			}
			catch (err) {
				// Ignore close errors during shutdown.
			}
			if (!this.finalSent) {
				this.finalSent = true;
				process.stdout.write(`${JSON.stringify({ xy: 1, code: `signal:${signal}`, description: `Plugin interrupted by ${signal}.` })}\n`);
			}
			setTimeout(() => process.exit(0), 100).unref();
		};
		
		process.once('SIGTERM', () => handler('SIGTERM'));
		process.once('SIGINT', () => handler('SIGINT'));
	}
};

async function readJob() {
	const chunks = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	
	const raw = Buffer.concat(chunks).toString('utf8').trim();
	if (!raw) fatalEarly('input', 'No JSON input received on STDIN.');
	
	try {
		return JSON.parse(raw);
	}
	catch (err) {
		fatalEarly('input', `Failed to parse JSON input: ${err.message}`);
	}
}

function parseTarget(hostname, username, portFallback) {
	const host = String(hostname || '').trim();
	const user = String(username || '').trim();
	const port = toPositiveInt(portFallback, 22);
	
	if (!host) fatalEarly('params', "Required parameter 'hostname' was not provided.");
	if (!user) fatalEarly('params', "Required parameter 'username' was not provided.");
	
	return { host, port, username: user };
}

function resolveAuth(params, secrets) {
	let privateKey = resolveNamedValue('SFTP_PRIVATE_KEY', secrets) || resolveNamedValue('SSH_PRIVATE_KEY', secrets);
	const passphrase = resolveNamedValue('SFTP_PASSPHRASE', secrets) || resolveNamedValue('SSH_PASSPHRASE', secrets);
	const password = String(params.password || resolveNamedValue('SFTP_PASSWORD', secrets) || resolveNamedValue('SSH_PASSWORD', secrets) || '');
	const agent = process.env.SSH_AUTH_SOCK || '';
	
	// A private key may be specified as a file path in params.
	if (params.private_key_file) {
		try { privateKey = fs.readFileSync(params.private_key_file, 'utf8'); }
		catch (err) {
			fatalEarly('auth', 'Failed to read private key file: ' + params.private_key_file + ': ' + err.message);
		}
	}
	
	if (!privateKey && !password && !agent) {
		fatalEarly(
			'auth',
			'No SFTP auth credentials were found. Set SFTP_PRIVATE_KEY, SFTP_PASSWORD, SSH_PRIVATE_KEY, SSH_PASSWORD, or provide an ssh-agent via SSH_AUTH_SOCK.'
		);
	}
	
	return { privateKey, passphrase, password, agent };
}

function buildSshConfig(target, auth, fingerprint, connectTimeoutSec) {
	const config = {
		host: target.host,
		port: target.port,
		username: target.username,
		readyTimeout: connectTimeoutSec * 1000,
		keepaliveInterval: 15000,
		keepaliveCountMax: 4
	};
	
	if (auth.privateKey) config.privateKey = Buffer.from(auth.privateKey, 'utf8');
	if (auth.passphrase) config.passphrase = auth.passphrase;
	if (auth.password) config.password = auth.password;
	if (!auth.privateKey && !auth.password && auth.agent) config.agent = auth.agent;
	
	const expected = String(fingerprint || '').trim();
	if (expected) {
		config.hostVerifier = function(hostKey) {
			const actualSha256 = `SHA256:${createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '')}`;
			const actualMd5 = createHash('md5').update(hostKey).digest('hex').match(/.{2}/g).join(':');
			return matchesFingerprint(expected, actualSha256, actualMd5);
		};
	}
	
	return config;
}

function matchesFingerprint(expected, actualSha256, actualMd5) {
	const value = String(expected || '').trim();
	if (!value) return true;
	if (/^sha256:/i.test(value)) return value === actualSha256;
	if (/^[a-f0-9]{2}(?::[a-f0-9]{2}){15}$/i.test(value)) return value.toLowerCase() === actualMd5.toLowerCase();
	return (`SHA256:${value.replace(/^SHA256:/i, '').replace(/=+$/, '')}` === actualSha256);
}

function connectSsh(config) {
	return new Promise((resolve, reject) => {
		const conn = new Client();
		conn.once('ready', () => resolve(conn));
		conn.once('error', reject);
		conn.connect(config);
	});
}

function openSftp(conn) {
	return new Promise((resolve, reject) => {
		conn.sftp((err, sftp) => err ? reject(err) : resolve(sftp));
	});
}

function callSftp(sftp, method, ...args) {
	return new Promise((resolve, reject) => {
		sftp[method](...args, (err, result) => err ? reject(err) : resolve(result));
	});
}

function collectSecrets(job) {
	const secrets = {};
	if (!job || !job.secrets || (typeof job.secrets !== 'object') || Array.isArray(job.secrets)) return secrets;
	
	for (const [key, value] of Object.entries(job.secrets)) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
		if ((value === undefined) || (value === null)) continue;
		secrets[key] = String(value);
	}
	
	return secrets;
}

function resolveNamedValue(name, secrets) {
	if (!name) return '';
	if (Object.prototype.hasOwnProperty.call(secrets, name)) return String(secrets[name]);
	if (Object.prototype.hasOwnProperty.call(process.env, name)) return String(process.env[name]);
	return '';
}

function toBool(value, fallback) {
	if (value === undefined || value === null || value === '') return !!fallback;
	if (typeof value === 'boolean') return value;
	if (typeof value === 'number') return !!value;
	const text = String(value).trim().toLowerCase();
	if (/^(1|true|yes|y|on)$/.test(text)) return true;
	if (/^(0|false|no|n|off)$/.test(text)) return false;
	return !!fallback;
}

function toPositiveInt(value, fallback) {
	if (value === undefined || value === null || value === '') return fallback;
	const num = parseInt(value, 10);
	return Number.isFinite(num) && (num >= 0) ? num : fallback;
}

function normalizeRemotePath(remotePath) {
	const text = String(remotePath || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
	return text || '';
}

function joinRemotePath(base, file) {
	const safeBase = normalizeRemotePath(base);
	const safeFile = String(file || '').replace(/\\/g, '/').replace(/^\/+/, '');
	if (!safeBase || (safeBase === '.')) return safeFile;
	return PosixPath.join(safeBase, safeFile);
}

function relativeRemotePath(rootPath, filePath) {
	const root = normalizeRemotePath(rootPath);
	const file = normalizeRemotePath(filePath);
	if (!root || (root === '.')) return file.replace(/^\/+/, '');
	if (file === root) return PosixPath.basename(file);
	if (file.indexOf(root + '/') === 0) return file.slice(root.length + 1);
	return PosixPath.basename(file);
}

function fromPosixPath(filePath) {
	return String(filePath || '').split('/').filter(Boolean).join(Path.sep);
}

function sanitizeRelativePath(filePath) {
	// Never allow remote listing names to escape the requested local download directory.
	const parts = String(filePath || '').split('/').filter((part) => part && (part !== '.') && (part !== '..'));
	return parts.join('/') || 'download';
}

async function ensureLocalDir(dir) {
	await fs.promises.mkdir(dir, { recursive: true });
}

async function listLocalFiles(localPath, recursive, matcher) {
	const resolved = Path.resolve(localPath || './');
	const stat = await fs.promises.stat(resolved);
	
	if (stat.isFile()) {
		const name = Path.basename(resolved);
		return matcher(name) ? [{
			path: resolved,
			name,
			relative: name,
			size: stat.size
		}] : [];
	}
	
	if (!stat.isDirectory()) return [];
	return walkLocalDir(resolved, resolved, recursive, matcher);
}

async function walkLocalDir(root, dir, recursive, matcher) {
	const entries = await fs.promises.readdir(dir, { withFileTypes: true });
	const files = [];
	
	for (const entry of entries) {
		const fullPath = Path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (recursive) {
				const subFiles = await walkLocalDir(root, fullPath, recursive, matcher);
				files.push(...subFiles);
			}
			continue;
		}
		
		if (!entry.isFile() || !matcher(entry.name)) continue;
		
		const stat = await fs.promises.stat(fullPath);
		files.push({
			path: fullPath,
			name: entry.name,
			relative: Path.relative(root, fullPath).split(Path.sep).join('/'),
			size: stat.size
		});
	}
	
	return files.sort((a, b) => a.relative.localeCompare(b.relative));
}

function makeGlobMatcher(pattern) {
	const text = String(pattern || '*').trim() || '*';
	const patterns = text.split(',').map((item) => item.trim()).filter(Boolean);
	const regexes = patterns.map(globToRegExp);
	
	return function(filename) {
		return regexes.some((regex) => regex.test(filename));
	};
}

function globToRegExp(glob) {
	let output = '^';
	let i = 0;
	
	while (i < glob.length) {
		const char = glob[i++];
		if (char === '*') {
			if (glob[i] === '*') {
				i++;
				output += '.*';
			}
			else output += '[^/]*';
		}
		else if (char === '?') output += '[^/]';
		else output += escapeRegExp(char);
	}
	
	output += '$';
	return new RegExp(output);
}

function escapeRegExp(char) {
	return char.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
}

function applyDateFilters(files, older, newer) {
	const olderSec = parseAgeSeconds(older);
	const newerSec = parseAgeSeconds(newer);
	if (!olderSec && !newerSec) return files;
	
	const now = Date.now();
	return files.filter((file) => {
		if (!file.modifiedAt) return false;
		const mtime = Date.parse(file.modifiedAt);
		if (!Number.isFinite(mtime)) return false;
		if (olderSec && !(mtime < (now - (olderSec * 1000)))) return false;
		if (newerSec && !(mtime > (now - (newerSec * 1000)))) return false;
		return true;
	});
}

function parseAgeSeconds(value) {
	if (value === undefined || value === null || value === '') return 0;
	if (typeof value === 'number') return value > 0 ? value : 0;
	const text = String(value).trim().toLowerCase();
	if (!text) return 0;
	if (/^\d+(\.\d+)?$/.test(text)) return Number(text);
	
	const match = text.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/);
	if (!match) return 0;
	
	const amount = Number(match[1]);
	const unit = match[2];
	if (/^s/.test(unit)) return amount;
	if (/^m/.test(unit)) return amount * 60;
	if (/^h/.test(unit)) return amount * 3600;
	if (/^d/.test(unit)) return amount * 86400;
	if (/^w/.test(unit)) return amount * 604800;
	return 0;
}

function sortFiles(files, sortMode) {
	const mode = String(sortMode || '').trim().toLowerCase();
	const list = files.slice();
	
	if (mode === 'newest') {
		list.sort((a, b) => Date.parse(b.modifiedAt || 0) - Date.parse(a.modifiedAt || 0));
	}
	else if (mode === 'oldest') {
		list.sort((a, b) => Date.parse(a.modifiedAt || 0) - Date.parse(b.modifiedAt || 0));
	}
	else if (mode === 'largest') {
		list.sort((a, b) => b.size - a.size);
	}
	else if (mode === 'smallest') {
		list.sort((a, b) => a.size - b.size);
	}
	else {
		list.sort((a, b) => a.path.localeCompare(b.path));
	}
	
	return list;
}

function formatBytes(bytes) {
	const value = Number(bytes) || 0;
	if (value < 1024) return value + ' B';
	if (value < 1048576) return (value / 1024).toFixed(1) + ' KB';
	if (value < 1073741824) return (value / 1048576).toFixed(1) + ' MB';
	return (value / 1073741824).toFixed(1) + ' GB';
}

function titleCase(text) {
	text = String(text || '');
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function fatalEarly(code, description) {
	process.stdout.write(`${JSON.stringify({ xy: 1, code, description })}\n`);
	process.exit(0);
}

app.run().catch((err) => {
	if (app.finalSent) return;
	if (app.verbose && err) {
		process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
	}
	else if (err) {
		console.error(err);
	}
	return app.fatal('error', err && err.message ? err.message : 'Unknown error');
});
