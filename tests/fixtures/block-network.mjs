// Preload for the refusal test: any connection or child process fails loudly.
import childProcess from 'node:child_process';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const blocked = () => {
  process.stderr.write('OUTSIDE TOUCHED\n');
  process.exit(97);
};
net.Socket.prototype.connect = blocked;
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[name] = blocked;
}
syncBuiltinESMExports();
