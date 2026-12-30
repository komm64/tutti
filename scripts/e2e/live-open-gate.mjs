/**
 * Import this FIRST in a script that opens or reads live SNS pages without
 * posting. It stops the script before it connects to a browser, unless the
 * owner's approval names it: { kind: 'open', platform: '<script name>', ... }.
 */
import { basename } from 'node:path';
import { createRealPostGuard } from './real-post-guard.mjs';

const script = basename(process.argv[1] ?? '', '.mjs');
await createRealPostGuard({ kind: 'open' }).beforePost([script], script);
