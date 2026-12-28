// Exercise the real plugin CLI against a local OpenSSH SFTP server.
// The SSH transport uses the existing ssh2 dependency and temporary credentials.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const Path = require('node:path');
const { spawn } = require('node:child_process');
const { generateKeyPairSync } = require('node:crypto');
const { Transform } = require('node:stream');
const { test } = require('node:test');
const { Server } = require('ssh2');

const pluginPath = Path.resolve(__dirname, '../index.js');
const serverPath = [
	process.env.SFTP_SERVER,
	'/usr/libexec/sftp-server',
	'/usr/lib/openssh/sftp-server',
	'/usr/lib/ssh/sftp-server'
].find((file) => file && fs.existsSync(file));

// Packet filters let us test missing extensions and server errors while retaining
// real OpenSSH file operations. SFTP packets can span multiple stream chunks.
function filterPackets(filter) {
	let pending = Buffer.alloc(0);
	return new Transform({
		transform(chunk, encoding, callback) {
			try {
				pending = Buffer.concat([pending, chunk]);
				while (pending.length >= 4) {
					const size = pending.readUInt32BE(0) + 4;
					if (pending.length < size) break;
					const packet = filter(pending.subarray(0, size));
					if (packet) this.push(packet);
					pending = pending.subarray(size);
				}
				callback();
			}
			catch (err) { callback(err); }
		}
	});
}

function readString(packet, offset) {
	return packet.toString('utf8', offset + 4, offset + 4 + packet.readUInt32BE(offset));
}

function statusPacket(request, code) {
	// SSH_FXP_STATUS, request ID, status code, empty message and language strings.
	const packet = Buffer.alloc(21);
	packet.writeUInt32BE(17, 0);
	packet[4] = 101;
	packet.writeUInt32BE(request.readUInt32BE(5), 5);
	packet.writeUInt32BE(code, 9);
	return packet;
}

test('atomic transfers', { skip: !serverPath && 'OpenSSH sftp-server is required; set SFTP_SERVER to its path.' }, async (t) => {
	const root = fs.mkdtempSync(Path.join(os.tmpdir(), 'xyplug-sftp-test-'));
	const clients = new Set();
	const children = new Set();
	const state = { mode: '', renames: [], uploads: [], failWrite: false, failRead: false };
	const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
	const server = new Server({ hostKeys: [hostKey] }, (client) => {
		clients.add(client);
		client.on('error', () => {});
		client.on('close', () => clients.delete(client));
		client.on('authentication', (ctx) => {
			if ((ctx.method === 'password') && (ctx.password === 'test-password')) ctx.accept();
			else ctx.reject();
		});
		client.on('ready', () => client.on('session', (accept) => {
			const session = accept();
			session.on('subsystem', (acceptSub, reject, info) => {
				if (info.name !== 'sftp') return reject();
				const channel = acceptSub();
				const child = spawn(serverPath, ['-d', root]);
				children.add(child);
				child.on('close', () => children.delete(child));
				channel.on('error', () => {});
				child.stdin.on('error', () => {});
				channel.on('close', () => child.kill());
				
				const requests = filterPackets((packet) => {
					if ((packet[4] === 3) && /\.part$/.test(readString(packet, 9))) state.uploads.push(readString(packet, 9));
					if ((packet[4] === 5) && state.downloadDir) {
						// fastGet creates its local destination before requesting remote data.
						for (const file of fs.readdirSync(state.downloadDir)) {
							if (file.endsWith('.part')) state.downloads.add(file);
						}
					}
					if (packet[4] === 18) state.renames.push('standard');
					if ((packet[4] === 200) && (readString(packet, 9) === 'posix-rename@openssh.com')) {
						state.renames.push('posix');
						if ((state.mode === 'unsupported') || (state.mode === 'denied')) {
							channel.write(statusPacket(packet, state.mode === 'unsupported' ? 8 : 3));
							return null;
						}
					}
					if (((packet[4] === 6) && state.failWrite) || ((packet[4] === 5) && state.failRead)) {
						channel.write(statusPacket(packet, 4));
						return null;
					}
					return packet;
				});
				const responses = filterPackets((packet) => {
					if ((packet[4] !== 2) || (state.mode !== 'no-extension')) return packet;
					
					// Remove only POSIX rename from the server's VERSION extension list.
					const parts = [packet.subarray(0, 9)];
					for (let offset = 9; offset < packet.length;) {
						const start = offset;
						const name = readString(packet, offset);
						offset += 4 + packet.readUInt32BE(offset);
						offset += 4 + packet.readUInt32BE(offset);
						if (name !== 'posix-rename@openssh.com') parts.push(packet.subarray(start, offset));
					}
					const filtered = Buffer.concat(parts);
					filtered.writeUInt32BE(filtered.length - 4, 0);
					return filtered;
				});
				channel.pipe(requests).pipe(child.stdin);
				child.stdout.pipe(responses).pipe(channel);
			});
		}));
	});
	
	t.after(() => {
		for (const client of clients) client.end();
		for (const child of children) child.kill();
		server.close();
		fs.rmSync(root, { recursive: true, force: true });
	});
	await new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	
	function directory(name) {
		const dir = Path.join(root, name);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	}
	
	// Run an independent plugin process, just as xyOps does, and collect its final wire message.
	function run(params) {
		return new Promise((resolve, reject) => {
			const child = spawn(process.execPath, [pluginPath], { cwd: root });
			let stdout = '', stderr = '';
			const timer = setTimeout(() => {
				child.kill('SIGKILL');
				reject(new Error('Plugin timed out: ' + stderr));
			}, 15000);
			child.stdout.on('data', (chunk) => stdout += chunk);
			child.stderr.on('data', (chunk) => stderr += chunk);
			child.on('error', reject);
			child.on('close', () => {
				clearTimeout(timer);
				try {
					const messages = stdout.trim().split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line));
					const final = messages.find((item) => 'code' in item);
					assert.ok(final, 'Missing final message: ' + stdout + stderr);
					resolve(final);
				}
				catch (err) { reject(err); }
			});
			child.stdin.end(JSON.stringify({ xy: 1, params: {
				hostname: '127.0.0.1', port: server.address().port, username: 'test', password: 'test-password', ...params
			} }));
		});
	}
	
	const source = directory('source');
	const remote = directory('remote');
	const local = directory('local');
	fs.writeFileSync(Path.join(source, 'report.csv'), 'NEW REPORT\n');
	const upload = { tool: 'uploadFiles', localPath: source, remotePath: remote, atomic: true };
	const download = { tool: 'downloadFiles', remotePath: remote, localPath: local, filespec: '*.csv', atomic: true };
	
	await t.test('uploads replace existing files and preserve unrelated .part files', async () => {
		fs.writeFileSync(Path.join(remote, 'report.csv'), 'OLD REPORT\n');
		fs.writeFileSync(Path.join(remote, 'report.csv.part'), 'KEEP ME');
		const result = await run(upload);
		assert.equal(result.code, 0);
		assert.equal(fs.readFileSync(Path.join(remote, 'report.csv'), 'utf8'), 'NEW REPORT\n');
		assert.equal(fs.readFileSync(Path.join(remote, 'report.csv.part'), 'utf8'), 'KEEP ME');
		assert.deepEqual(state.renames, ['posix']);
		assert.deepEqual(fs.readdirSync(remote).sort(), ['report.csv', 'report.csv.part']);
	});
	
	await t.test('downloads replace existing files, preserve .part files and attach final paths', async () => {
		fs.writeFileSync(Path.join(local, 'report.csv'), 'OLD LOCAL\n');
		fs.writeFileSync(Path.join(local, 'report.csv.part'), 'KEEP ME');
		const result = await run(download);
		assert.equal(result.code, 0);
		assert.equal(fs.readFileSync(Path.join(local, 'report.csv'), 'utf8'), 'NEW REPORT\n');
		assert.equal(fs.readFileSync(Path.join(local, 'report.csv.part'), 'utf8'), 'KEEP ME');
		assert.deepEqual(result.files, [Path.join(local, 'report.csv')]);
		assert.deepEqual(fs.readdirSync(local).sort(), ['report.csv', 'report.csv.part']);
	});
	
	for (const mode of ['no-extension', 'unsupported']) {
		await t.test(mode + ': new names succeed and existing destinations are preserved', async () => {
			state.mode = mode;
			state.renames = [];
			const target = directory(mode);
			let result = await run({ ...upload, remotePath: target });
			assert.equal(result.code, 0);
			fs.writeFileSync(Path.join(target, 'report.csv'), 'KEEP OLD REPORT');
			result = await run({ ...upload, remotePath: target });
			assert.notEqual(result.code, 0);
			assert.match(result.description, /does not support POSIX rename/);
			assert.equal(fs.readFileSync(Path.join(target, 'report.csv'), 'utf8'), 'KEEP OLD REPORT');
			assert.deepEqual(fs.readdirSync(target), ['report.csv']);
			assert.deepEqual(state.renames, mode === 'no-extension' ? ['standard', 'standard'] : ['posix', 'standard', 'posix', 'standard']);
		});
	}
	
	await t.test('permission errors do not fall back to standard rename', async () => {
		state.mode = 'denied';
		state.renames = [];
		const result = await run(upload);
		assert.notEqual(result.code, 0);
		assert.deepEqual(state.renames, ['posix']);
		assert.deepEqual(fs.readdirSync(remote).sort(), ['report.csv', 'report.csv.part']);
		state.mode = '';
	});
	
	await t.test('failed uploads clean up only their own temporary file', async () => {
		state.failWrite = true;
		const result = await run(upload);
		state.failWrite = false;
		assert.notEqual(result.code, 0);
		assert.equal(fs.readFileSync(Path.join(remote, 'report.csv'), 'utf8'), 'NEW REPORT\n');
		assert.equal(fs.readFileSync(Path.join(remote, 'report.csv.part'), 'utf8'), 'KEEP ME');
		assert.deepEqual(fs.readdirSync(remote).sort(), ['report.csv', 'report.csv.part']);
	});
	
	await t.test('failed downloads preserve local files and the remote source', async () => {
		state.failRead = true;
		const result = await run({ ...download, delete: true });
		state.failRead = false;
		assert.notEqual(result.code, 0);
		assert.equal(fs.readFileSync(Path.join(local, 'report.csv'), 'utf8'), 'NEW REPORT\n');
		assert.equal(fs.readFileSync(Path.join(local, 'report.csv.part'), 'utf8'), 'KEEP ME');
		assert.deepEqual(fs.readdirSync(local).sort(), ['report.csv', 'report.csv.part']);
		assert.ok(fs.existsSync(Path.join(remote, 'report.csv')));
		assert.equal(result.files, undefined);
	});
	
	await t.test('failed local renames retain the remote source and clean up only their temporary file', async () => {
		const blocked = directory('blocked-local');
		fs.mkdirSync(Path.join(blocked, 'report.csv'));
		fs.writeFileSync(Path.join(blocked, 'report.csv.part'), 'KEEP ME');
		const result = await run({ ...download, localPath: blocked, delete: true });
		assert.notEqual(result.code, 0);
		assert.ok(fs.statSync(Path.join(blocked, 'report.csv')).isDirectory());
		assert.equal(fs.readFileSync(Path.join(blocked, 'report.csv.part'), 'utf8'), 'KEEP ME');
		assert.deepEqual(fs.readdirSync(blocked).sort(), ['report.csv', 'report.csv.part']);
		assert.ok(fs.existsSync(Path.join(remote, 'report.csv')));
		assert.equal(result.files, undefined);
	});
	
	await t.test('concurrent uploads use distinct temporary paths and publish complete files', async () => {
		const other = directory('other-source');
		const first = Buffer.alloc(512 * 1024, 'A');
		const second = Buffer.alloc(512 * 1024, 'B');
		fs.writeFileSync(Path.join(source, 'report.csv'), first);
		fs.writeFileSync(Path.join(other, 'report.csv'), second);
		state.uploads = [];
		const results = await Promise.all([run(upload), run({ ...upload, localPath: other })]);
		assert.ok(results.every((result) => result.code === 0));
		assert.equal(state.uploads.length, 2);
		assert.equal(new Set(state.uploads).size, 2);
		for (const file of state.uploads) assert.match(file, /report\.csv\.[a-f0-9]{12}\.part$/);
		const final = fs.readFileSync(Path.join(remote, 'report.csv'));
		assert.ok(final.equals(first) || final.equals(second));
		assert.deepEqual(fs.readdirSync(remote).sort(), ['report.csv', 'report.csv.part']);
	});
	
	await t.test('concurrent downloads use distinct temporary paths and publish complete files', async () => {
		const otherRemote = directory('other-remote');
		const destination = directory('concurrent-local');
		const first = fs.readFileSync(Path.join(remote, 'report.csv'));
		const second = Buffer.alloc(512 * 1024, 'C');
		fs.writeFileSync(Path.join(otherRemote, 'report.csv'), second);
		state.downloadDir = destination;
		state.downloads = new Set();
		const results = await Promise.all([
			run({ ...download, localPath: destination }),
			run({ ...download, localPath: destination, remotePath: otherRemote })
		]);
		state.downloadDir = '';
		assert.ok(results.every((result) => result.code === 0));
		assert.equal(state.downloads.size, 2);
		for (const file of state.downloads) assert.match(file, /report\.csv\.[a-f0-9]{12}\.part$/);
		const final = fs.readFileSync(Path.join(destination, 'report.csv'));
		assert.ok(final.equals(first) || final.equals(second));
		assert.deepEqual(fs.readdirSync(destination), ['report.csv']);
	});
	
	await t.test('recursive and empty-file transfers delete remote sources after successful downloads', async () => {
		const nestedSource = directory('nested-source');
		fs.mkdirSync(Path.join(nestedSource, 'nested'));
		fs.writeFileSync(Path.join(nestedSource, 'empty.txt'), '');
		fs.writeFileSync(Path.join(nestedSource, 'nested/data.txt'), 'NESTED');
		const nestedRemote = directory('nested-remote');
		const nestedLocal = directory('nested-local');
		let result = await run({ ...upload, localPath: nestedSource, remotePath: nestedRemote, recursive: true });
		assert.equal(result.code, 0);
		assert.equal(result.data.count, 2);
		result = await run({ ...download, remotePath: nestedRemote, localPath: nestedLocal, filespec: '*', recursive: true, delete: true });
		assert.equal(result.code, 0);
		assert.equal(result.data.count, 2);
		assert.equal(fs.readFileSync(Path.join(nestedLocal, 'nested/data.txt'), 'utf8'), 'NESTED');
		assert.equal(fs.statSync(Path.join(nestedLocal, 'empty.txt')).size, 0);
		assert.deepEqual(fs.readdirSync(nestedRemote), ['nested']);
		assert.deepEqual(fs.readdirSync(Path.join(nestedRemote, 'nested')), []);
	});
	
	await t.test('non-atomic uploads keep their existing overwrite behavior', async () => {
		state.renames = [];
		const result = await run({ ...upload, atomic: false });
		assert.equal(result.code, 0);
		assert.deepEqual(state.renames, []);
	});
});
