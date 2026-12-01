import test from "node:test";
import assert from "node:assert/strict";
import { LOCAL_FALLBACK_SECRET, decryptSecret, encryptSecret, hashPassword, hashToken, isStrongSecret, newSessionToken, resolveAuthSecret, safeEqual, verifyPassword } from "./crypto.ts";

const SECRET = "secreto-de-prueba-0123456789";
function withEnv(values: Record<string, string | undefined>, run: () => void) {
  const env = process.env as Record<string, string | undefined>;
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) { if (value === undefined) delete env[key]; else env[key] = value; }
    run();
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete env[key]; else env[key] = value; }
  }
}

test("hash scrypt con sal aleatoria: verifica la correcta y rechaza la incorrecta", async () => {
  const first = await hashPassword("contraseña-larga-1");
  const second = await hashPassword("contraseña-larga-1");
  assert.match(first, /^scrypt\$16384\$8\$1\$[\w-]{22}\$[\w-]{86}$/);
  assert.notEqual(first, second);
  assert.equal(await verifyPassword("contraseña-larga-1", first), true);
  assert.equal(await verifyPassword("contraseña-larga-1", second), true);
  assert.equal(await verifyPassword("contraseña-larga-2", first), false);
  assert.equal(await verifyPassword("", first), false);
});

test("un hash almacenado mal formado o con costes absurdos nunca valida", async () => {
  const valid = await hashPassword("contraseña-larga-1");
  const parts = valid.split("$");
  for (const stored of ["", "texto-plano", "scrypt$16384$8$1$solo-sal", "bcrypt$" + parts.slice(1).join("$"),
    ["scrypt", "1073741824", "8", "1", parts[4], parts[5]].join("$"), [...parts.slice(0, 5), "AAAA"].join("$")]) {
    assert.equal(await verifyPassword("contraseña-larga-1", stored), false, stored.slice(0, 24));
  }
  assert.equal(await verifyPassword("x".repeat(201), valid), false);
});

test("tokens de sesión opacos y huella sha256 estable", () => {
  const token = newSessionToken();
  assert.match(token, /^[\w-]{43}$/);
  assert.notEqual(token, newSessionToken());
  assert.match(hashToken(token), /^[0-9a-f]{64}$/);
  assert.equal(hashToken(token), hashToken(token));
  assert.notEqual(hashToken(token), token);
  assert.equal(hashToken("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("encryptSecret y decryptSecret con AUTH_SECRET del entorno", () => {
  withEnv({ AUTH_SECRET: SECRET }, () => {
    const payload = encryptSecret("token-oauth: ñ ✓");
    assert.match(payload, /^v1\.[\w-]{16}\.[\w-]{22}\.[\w-]+$/);
    assert.ok(!payload.includes("token-oauth"));
    assert.notEqual(payload, encryptSecret("token-oauth: ñ ✓"));
    assert.equal(decryptSecret(payload), "token-oauth: ñ ✓");
    assert.equal(decryptSecret(encryptSecret("")), "");
    // El secreto explícito equivale al del entorno. Otro secreto no descifra.
    assert.equal(decryptSecret(payload, SECRET), "token-oauth: ñ ✓");
    assert.throws(() => decryptSecret(payload, "otro-secreto-distinto-987654"), /alterado/);
  });
});

test("se rechaza el texto cifrado, el authTag o el iv alterados", () => {
  const payload = encryptSecret("refresh-token-123", SECRET);
  const [version, iv, tag, data] = payload.split(".");
  const flip = (text: string) => { const bytes = Buffer.from(text, "base64url"); bytes[0] ^= 1; return bytes.toString("base64url"); };
  assert.throws(() => decryptSecret([version, iv, tag, flip(data)].join("."), SECRET), /alterado/);
  assert.throws(() => decryptSecret([version, iv, flip(tag), data].join("."), SECRET), /alterado/);
  assert.throws(() => decryptSecret([version, flip(iv), tag, data].join("."), SECRET), /alterado/);
  assert.throws(() => decryptSecret([version, iv, tag.slice(0, 10), data].join("."), SECRET), /alterado/);
  assert.throws(() => decryptSecret(["v2", iv, tag, data].join("."), SECRET), /alterado/);
  assert.throws(() => decryptSecret("basura", SECRET), /alterado/);
  assert.equal(decryptSecret(payload, SECRET), "refresh-token-123");
});

test("en producción se exige AUTH_SECRET de al menos 16 caracteres", () => {
  withEnv({ NODE_ENV: "production", AUTH_SECRET: undefined }, () => {
    assert.throws(() => resolveAuthSecret(), /AUTH_SECRET/);
    assert.throws(() => encryptSecret("x"), /AUTH_SECRET/);
  });
  withEnv({ NODE_ENV: "production", AUTH_SECRET: "corto" }, () => assert.throws(() => resolveAuthSecret(), /AUTH_SECRET/));
  withEnv({ NODE_ENV: "production", AUTH_SECRET: SECRET }, () => assert.equal(resolveAuthSecret(), SECRET));
  // Fuera de producción hay un secreto local para poder arrancar sin configuración.
  withEnv({ NODE_ENV: "test", AUTH_SECRET: undefined }, () => assert.equal(decryptSecret(encryptSecret("local")), "local"));
  assert.throws(() => resolveAuthSecret("corto"), /16 caracteres/);
});

test("en producción se rechaza un AUTH_SECRET sin entropía, de solo espacios o igual al secreto local", () => {
  const weak = [
    " ".repeat(16),                    // dieciséis espacios: largo suficiente, contenido nulo
    "\t".repeat(8) + " ".repeat(24),   // solo espacios en blanco variados
    "a".repeat(32),                    // un único carácter repetido
    "abababababababab",                // dos caracteres distintos
    "abcdefg".repeat(4),               // siete distintos: uno menos del mínimo
    "   abcdefgh1234567   ",           // quince útiles: el relleno no cuenta para la longitud
  ];
  for (const secret of weak) {
    assert.equal(isStrongSecret(secret), false, JSON.stringify(secret));
    withEnv({ NODE_ENV: "production", AUTH_SECRET: secret }, () => {
      assert.throws(() => resolveAuthSecret(), /AUTH_SECRET/, JSON.stringify(secret));
      assert.throws(() => encryptSecret("x"), /AUTH_SECRET/);
    });
    assert.throws(() => resolveAuthSecret(secret), /16 caracteres y 8 distintos/, JSON.stringify(secret));
  }
  // El secreto local es público: en producción no vale ni configurado a mano ni pasado de forma explícita.
  assert.equal(isStrongSecret(LOCAL_FALLBACK_SECRET), true);
  withEnv({ NODE_ENV: "production", AUTH_SECRET: LOCAL_FALLBACK_SECRET }, () => {
    assert.throws(() => resolveAuthSecret(), /AUTH_SECRET no puede ser el secreto local/);
    assert.throws(() => resolveAuthSecret(LOCAL_FALLBACK_SECRET), /secreto local/);
  });
  withEnv({ NODE_ENV: "production", AUTH_SECRET: "  " + LOCAL_FALLBACK_SECRET + "\n" }, () => assert.throws(() => resolveAuthSecret(), /secreto local/));
  // Fuera de producción un secreto débil no rompe el arranque: se usa el local.
  withEnv({ NODE_ENV: "development", AUTH_SECRET: " ".repeat(16) }, () => assert.equal(resolveAuthSecret(), LOCAL_FALLBACK_SECRET));
  // Un secreto fuerte con un salto de línea accidental se acepta y se normaliza, así la clave derivada es estable.
  withEnv({ NODE_ENV: "production", AUTH_SECRET: "  " + SECRET + "\n" }, () => {
    assert.equal(resolveAuthSecret(), SECRET);
    assert.equal(decryptSecret(encryptSecret("estable"), SECRET), "estable");
  });
  assert.equal(isStrongSecret(undefined), false);
  assert.equal(isStrongSecret("abcdefgh12345678"), true);
});

test("safeEqual compara cadenas de cualquier longitud sin lanzar", () => {
  assert.equal(safeEqual("codigo-de-activacion-42", "codigo-de-activacion-42"), true);
  assert.equal(safeEqual("codigo-de-activacion-42", "codigo-de-activacion-43"), false);
  assert.equal(safeEqual("corto", "codigo-de-activacion-42"), false);
  assert.equal(safeEqual("", "codigo-de-activacion-42"), false);
});
