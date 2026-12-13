const { randomBytes } = require("node:crypto");
const argon2 = require("argon2");

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
};

let dummyPasswordHashPromise;

async function preparePasswordVerification() {
  if (!dummyPasswordHashPromise) {
    const randomValue = randomBytes(32);
    dummyPasswordHashPromise = argon2.hash(randomValue, ARGON2_OPTIONS);
  }
  await dummyPasswordHashPromise;
}

async function verifyGuestPassword(passwordHash, password) {
  await preparePasswordVerification();
  const usableHash = typeof passwordHash === "string" && passwordHash.length > 0;
  const hashToVerify = usableHash
    ? passwordHash
    : await dummyPasswordHashPromise;

  try {
    const matches = await argon2.verify(hashToVerify, password);
    return usableHash && matches;
  } catch {
    return false;
  }
}

async function hashGuestPassword(password) {
  return argon2.hash(password, ARGON2_OPTIONS);
}

module.exports = {
  hashGuestPassword,
  preparePasswordVerification,
  verifyGuestPassword,
};
