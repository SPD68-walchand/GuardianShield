const crypto = require("crypto");

// Prefer a dedicated secret. JWT_SECRET is the fallback so that rows signed
// before AUDIT_HMAC_SECRET existed still verify. There is deliberately no
// hard-coded default: a secret that is visible on GitHub protects nothing.
function getAuditSecret() {
  const secret = process.env.AUDIT_HMAC_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    throw new Error("AUDIT_HMAC_SECRET or JWT_SECRET must be set");
  }
  return secret;
}

// The one place that decides what an audit snapshot looks like.
function buildAuditSnapshot(data) {
  return {
    id: data.id,
    userId: data.userId,
    amount: String(data.amount),
    description: data.description,
    createdAt: data.createdAt,
  };
}

// PostgreSQL JSONB does not keep the original key order, so the snapshot is
// rebuilt in a fixed order before signing. Without this, a valid row would
// produce a different HMAC when it is read back from the database.
function signAuditLog({ auditData, previousHash, currentHash, sequenceNumber }) {
  return crypto
    .createHmac("sha256", getAuditSecret())
    .update(
      JSON.stringify({
        auditData: buildAuditSnapshot(auditData),
        previousHash,
        currentHash,
        sequenceNumber,
      })
    )
    .digest("hex");
}

function isSignatureValid(log) {
  const expected = Buffer.from(signAuditLog(log));
  const actual = Buffer.from(log.hmacSignature || "");
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

module.exports = { buildAuditSnapshot, signAuditLog, isSignatureValid };