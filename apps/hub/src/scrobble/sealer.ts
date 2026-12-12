/**
 * Credentials at rest (F60): a Last.fm session key or a ListenBrainz token is sealed with
 * AES-256-GCM before it reaches the database, bound to its profile and service, so a copied
 * database or backup alone does not hand out anyone's account, and a sealed value moved to another
 * profile's row does not open. The key comes from `RENAISSANCE_HUB_SECRET`, or from a random key
 * file the hub writes beside the database (owner-only) on first use.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const VERSION = 'v1';

export interface Sealer {
  seal(plain: string, context: string): string;
  /** The plain value, or null when it does not open (another key, another context, tampered). */
  open(sealed: string, context: string): string | null;
}

export function createSealer(secret: string | Buffer): Sealer {
  const key = Buffer.from(
    hkdfSync('sha256', secret, 'renaissance-hub', 'scrobble-credentials', 32),
  );
  return {
    seal(plain, context) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(context, 'utf8'));
      const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [VERSION, iv.toString('base64'), tag.toString('base64'), body.toString('base64')].join(
        ':',
      );
    },
    open(sealed, context) {
      const [version, iv, tag, body] = sealed.split(':');
      if (version !== VERSION || !iv || !tag || body === undefined) return null;
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
        decipher.setAAD(Buffer.from(context, 'utf8'));
        decipher.setAuthTag(Buffer.from(tag, 'base64'));
        return Buffer.concat([
          decipher.update(Buffer.from(body, 'base64')),
          decipher.final(),
        ]).toString('utf8');
      } catch {
        return null;
      }
    },
  };
}

/** The file that holds the generated key when no `RENAISSANCE_HUB_SECRET` is set. */
export function keyFilePath(databasePath: string): string {
  return join(dirname(databasePath), 'hub-secret.key');
}

/**
 * The sealer for a hub: the configured secret, else the key file beside the database (made once,
 * readable by the hub's user only), else, for an in-memory database, a key that lasts the process.
 */
export function hubSealer(secret: string | undefined, databasePath: string): Sealer {
  if (secret) return createSealer(secret);
  if (databasePath === ':memory:') return createSealer(randomBytes(32));
  const file = keyFilePath(databasePath);
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    // `wx`: never overwrite a key another start wrote meanwhile; the read below takes whichever won.
    try {
      writeFileSync(file, randomBytes(32).toString('base64'), { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const stored = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64');
  if (stored.length < 32) throw new Error(`The hub's key file ${file} is damaged`);
  return createSealer(stored);
}

/** A sealer made on first use, so a hub nobody scrobbles from never writes a key file. */
export function lazySealer(make: () => Sealer): Sealer {
  let made: Sealer | undefined;
  const get = (): Sealer => (made ??= make());
  return {
    seal: (plain, context) => get().seal(plain, context),
    open: (sealed, context) => get().open(sealed, context),
  };
}
