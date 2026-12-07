import assert from 'node:assert/strict';
import { createConnection, createServer } from 'node:net';

const args = process.argv.slice(2);
const bind = /^127\.0\.0\.1:(\d+)$/.exec(args[args.indexOf('-D') + 1]);
assert.ok(bind);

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
  console.error(error.code === 'EADDRINUSE' ? 'bind: Address already in use' : error.message);
  process.exitCode = 255;
});
server.listen(Number(bind[1]), '127.0.0.1', () => {
  console.error('debug1: Entering interactive session.');
});
