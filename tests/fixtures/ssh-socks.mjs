import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createConnection, createServer } from 'node:net';

const args = process.argv.slice(2);
const bind = /^127\.0\.0\.1:(\d+)$/.exec(args[args.indexOf('-D') + 1]);
assert.ok(bind);

const password = ' -fixture password $?! ';
const prompt = "user@ssh.example.invalid's password: ";
const askpass = process.env.SSH_ASKPASS;
assert.ok(askpass);
assert.equal(process.env.SSH_ASKPASS_REQUIRE, 'force');
const auth = spawnSync(askpass, [prompt], { encoding: 'utf8' });
assert.equal(auth.status, 0);
assert.equal(auth.stdout, `${password}\n`);

const confirmation = spawnSync(askpass, [prompt], {
  encoding: 'utf8',
  env: { ...process.env, SSH_ASKPASS_PROMPT: 'confirm' },
});
assert.equal(confirmation.status, 1);
assert.equal(confirmation.stdout, '');

// A nested SSH process inherits the helper, but has a different PID.
const jump = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    `
  import { spawnSync } from 'node:child_process';
  const response = spawnSync(process.env.SSH_ASKPASS, [process.argv[1]], { stdio: 'inherit' });
  process.exit(response.status ?? 2);
`,
    prompt,
  ],
  { encoding: 'utf8' },
);
assert.equal(jump.status, 1);
assert.equal(jump.stdout, '');

function readBytes(socket, length, consume) {
  const receive = () => {
    const bytes = socket.read(length);
    if (!bytes) return;
    socket.off('readable', receive);
    consume(bytes);
  };
  socket.on('readable', receive);
  receive();
}

// Emulate OpenSSH's SOCKS5 listener and resolve the requested name on the proxy side.
const server = createServer((socket) => {
  socket.on('error', () => socket.destroy());
  readBytes(socket, 3, (greeting) => {
    assert.deepEqual([...greeting], [5, 1, 0]);
    socket.write(Buffer.from([5, 0]));
    readBytes(socket, 5, (request) => {
      assert.deepEqual([...request.subarray(0, 4)], [5, 1, 0, 3]);
      const nameLength = request[4];
      readBytes(socket, nameLength + 2, (destination) => {
        assert.equal(destination.toString('utf8', 0, nameLength), 'localhost');
        const target = createConnection(destination.readUInt16BE(nameLength), '127.0.0.1');
        socket.once('close', () => target.destroy());
        target.on('error', () => socket.destroy());
        target.once('connect', () => {
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          socket.pipe(target).pipe(socket);
        });
      });
    });
  });
});
server.on('error', (error) => {
  console.error(
    error.code === 'EADDRINUSE' ? `bind: Address already in use ${password}` : error.message,
  );
  process.exitCode = 255;
});
server.listen(Number(bind[1]), '127.0.0.1', () => {
  console.error('debug1: Entering interactive session.');
});
