// Primitivas criptográficas: contraseñas, tokens de sesión y cifrado autenticado de secretos.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const SCRYPT = { N: 16_384, r: 8, p: 1, keyLength: 64, saltLength: 16 };
export const MAX_PASSWORD_LENGTH = 200;

function derive(password: string, salt: Buffer, keyLength: number, N: number, r: number, p: number) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password.normalize("NFKC"), salt, keyLength, { N, r, p, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)));
  });
}

// Formato: scrypt$N$r$p$sal$clave, con sal y clave en base64url.
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SCRYPT.saltLength);
  const key = await derive(password, salt, SCRYPT.keyLength, SCRYPT.N, SCRYPT.r, SCRYPT.p);
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  try {
    const [scheme, n, r, p, saltText, keyText] = stored.split("$");
    const N = Number(n), R = Number(r), P = Number(p);
    if (scheme !== "scrypt" || !saltText || !keyText || password.length > MAX_PASSWORD_LENGTH) return false;
    // Solo se aceptan costes conocidos para que un hash manipulado no dispare el consumo de CPU.
    if (![N, R, P].every(Number.isInteger) || N < 2 || N > 1_048_576 || R < 1 || R > 32 || P < 1 || P > 4) return false;
    const expected = Buffer.from(keyText, "base64url");
    const salt = Buffer.from(saltText, "base64url");
    if (expected.length < 32 || expected.length > 128 || salt.length < 8) return false;
    const actual = await derive(password, salt, expected.length, N, R, P);
    return timingSafeEqual(actual, expected);
  } catch { return false; }
}

// El token viaja en la cookie. La base de datos solo guarda su huella.
export function newSessionToken() { return randomBytes(32).toString("base64url"); }
export function hashToken(token: string) { return createHash("sha256").update(token).digest("hex"); }
export function fingerprint(value: string) { return createHash("sha256").update(value).digest("hex").slice(0, 32); }

const MIN_SECRET_LENGTH = 16;
const MIN_SECRET_DISTINCT = 8;
// Solo fuera de producción. Permite arrancar en local sin configurar nada.
// Es público porque vive en el repositorio: en producción se rechaza aunque alguien lo configure a mano.
export const LOCAL_FALLBACK_SECRET = "timetuck-local-only-secret-not-for-production";

// Un secreto vale si, sin los espacios de los extremos, tiene 16 caracteres o más y al menos 8 distintos.
// Así no cuelan ni dieciséis espacios ni una misma letra repetida.
export function isStrongSecret(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return trimmed.length >= MIN_SECRET_LENGTH && new Set(trimmed).size >= MIN_SECRET_DISTINCT;
}
// Comparación en tiempo constante. Las huellas igualan la longitud antes de comparar.
export function safeEqual(first: string, second: string) {
  return timingSafeEqual(createHash("sha256").update(first).digest(), createHash("sha256").update(second).digest());
}

const WEAK_SECRET = "al menos 16 caracteres y 8 distintos, sin contar los espacios de los extremos";
export function resolveAuthSecret(explicit?: string): string {
  const production = process.env.NODE_ENV === "production";
  const rejectFallback = (secret: string) => {
    if (production && secret === LOCAL_FALLBACK_SECRET) {
      throw new Error("AUTH_SECRET no puede ser el secreto local de desarrollo. Genera uno propio para producción.");
    }
    return secret;
  };
  if (explicit !== undefined) {
    if (!isStrongSecret(explicit)) throw new Error("El secreto debe tener " + WEAK_SECRET + ".");
    return rejectFallback(explicit.trim());
  }
  const configured = process.env.AUTH_SECRET ?? "";
  if (isStrongSecret(configured)) return rejectFallback(configured.trim());
  if (production) {
    throw new Error("Falta AUTH_SECRET o es débil: necesita " + WEAK_SECRET + ". Configúralo antes de usar el backend en producción.");
  }
  return LOCAL_FALLBACK_SECRET;
}

function secretKey(secret: string) {
  return Buffer.from(hkdfSync("sha256", secret, "timetuck.secrets.v1", "aes-256-gcm", 32));
}

// Formato: v1.iv.authTag.cifrado, cada parte en base64url.
export function encryptSecret(plain: string, secret?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secretKey(resolveAuthSecret(secret)), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
}

export function decryptSecret(payload: string, secret?: string): string {
  const key = secretKey(resolveAuthSecret(secret));
  try {
    const [version, ivText, tagText, dataText, extra] = payload.split(".");
    if (version !== "v1" || !ivText || !tagText || dataText === undefined || extra !== undefined) throw new Error();
    const iv = Buffer.from(ivText, "base64url"), tag = Buffer.from(tagText, "base64url");
    if (iv.length !== 12 || tag.length !== 16) throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(Buffer.from(dataText, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error("No se pudo descifrar el secreto: el contenido está alterado o la clave no coincide.");
  }
}
