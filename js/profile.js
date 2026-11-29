// Legacy local verifier: compatibility with the original HTML, not secure authentication.
export function hashPassword(value) {
  let hash = 2166136261;
  for (const char of String(value)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function findLocalProfile(users, email) {
  const target = String(email).trim().toLowerCase();
  return users.find((user) => user.email.toLowerCase() === target) || null;
}
