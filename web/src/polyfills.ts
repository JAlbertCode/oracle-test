// Some Midnight libraries (the wallet SDK's address codec among them) use Node's
// Buffer; browsers don't have it.
import { Buffer } from 'buffer';

globalThis.Buffer ??= Buffer;
