import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { deflateSync, gunzipSync, inflateSync } from 'node:zlib';
import {
  BaseCryptoProvider,
  type IAesCtr,
  type ICryptoProvider,
  type IEncryptionScheme,
} from '@mtcute/core/utils.js';
import {
  SIMD_AVAILABLE,
  ige256Decrypt,
  ige256Encrypt,
  initSync,
} from '@mtcute/wasm';

let wasmInitPromise: Promise<void> | null = null;

async function ensureWasmInitialized(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      const req = createRequire(import.meta.url);
      const wasmFile = SIMD_AVAILABLE ? 'mtcute-simd.wasm' : 'mtcute.wasm';
      const resolvedPath = req.resolve(`@mtcute/wasm/${wasmFile}`);
      const wasmBytes = await readFile(resolvedPath);
      initSync(wasmBytes);
    })().catch((err) => {
      wasmInitPromise = null;
      throw err;
    });
  }
  await wasmInitPromise;
}

/**
 * Pure Node.js + WebAssembly crypto provider for mtcute (zero native C++ addons).
 */
export class NodeWasmCryptoProvider
  extends BaseCryptoProvider
  implements ICryptoProvider
{
  public createAesCtr(key: Uint8Array, iv: Uint8Array): IAesCtr {
    const cipher = crypto.createCipheriv(`aes-${key.length * 8}-ctr`, key, iv);
    return {
      process: (data: Uint8Array): Uint8Array => cipher.update(data),
    };
  }

  public pbkdf2(
    password: Uint8Array,
    salt: Uint8Array,
    iterations: number,
    keylen = 64,
    algo = 'sha512',
  ): Promise<Uint8Array> {
    return new Promise((resolve, reject) =>
      crypto.pbkdf2(password, salt, iterations, keylen, algo, (err, buf) =>
        err !== null ? reject(err) : resolve(buf),
      ),
    );
  }

  public sha1(data: Uint8Array): Uint8Array {
    return crypto.createHash('sha1').update(data).digest();
  }

  public sha256(data: Uint8Array): Uint8Array {
    return crypto.createHash('sha256').update(data).digest();
  }

  public hmacSha256(data: Uint8Array, key: Uint8Array): Uint8Array {
    return crypto.createHmac('sha256', key).update(data).digest();
  }

  public gzip(data: Uint8Array, maxSize: number): Uint8Array | null {
    try {
      return deflateSync(data, { maxOutputLength: maxSize });
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE') {
        return null;
      }
      throw err;
    }
  }

  public gunzip(data: Uint8Array): Uint8Array {
    return gunzipSync(data);
  }

  public inflate(data: Uint8Array, maxSize: number): Uint8Array {
    return inflateSync(data, { maxOutputLength: maxSize });
  }

  public override randomFill(buf: Uint8Array): void {
    crypto.randomFillSync(buf);
  }

  public async initialize(): Promise<void> {
    await ensureWasmInitialized();
  }

  public createAesIge(key: Uint8Array, iv: Uint8Array): IEncryptionScheme {
    return {
      encrypt: (data: Uint8Array): Uint8Array => ige256Encrypt(data, key, iv),
      decrypt: (data: Uint8Array): Uint8Array => ige256Decrypt(data, key, iv),
    };
  }
}

export { SIMD_AVAILABLE };
