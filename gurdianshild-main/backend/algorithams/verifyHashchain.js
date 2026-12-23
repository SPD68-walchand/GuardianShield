const prisma = require("../config/prisma");
const ledgerEventBus = require("../events/ledgerEventBus");
const { EVENTS } = require("../events/eventTypes");
const { generateHash } = require("./generateHash");
const { isSignatureValid } = require("./auditSignature");
const {
  listUserBackups,
  readBackup,
  parseSequenceFromKey,
} = require("../repositories/s3BackupRepository");

const ACTIVE_INCIDENT_STATUSES = ["OPEN", "UNDER_REVIEW", "APPROVED", "REPAIRING"];

function buildTransactionSnapshot(transaction) {
  if (!transaction) return null;

  return {
    id: transaction.id,
    userId: transaction.userId,
    amount:
      typeof transaction.amount === "object" &&
      typeof transaction.amount.toString === "function"
        ? transaction.amount.toString()
        : transaction.amount,
    description: transaction.description,
    createdAt: transaction.createdAt,
  };
}

function snapshotsMatch(stored, live) {
  if (!stored || !live) return false;

  return (
    stored.id === live.id &&
    stored.userId === live.userId &&
    stored.amount === live.amount &&
    stored.description === live.description
  );
}

// ---------------------------------------------------------------------------
// CHECK 1 — PostgreSQL only.
// Walks the chain from record 1 and returns the FIRST problem, or null.
// ---------------------------------------------------------------------------
function findFirstLocalProblem(logs) {
  let previousHash = null;

  for (let i = 0; i < logs.length; i++) {
    const log = logs[i];
    const expectedSeq = i + 1;

    if (log.sequenceNumber !== expectedSeq) {
      return { seq: expectedSeq, reason: "missing_audit_log" };
    }
    if (
      log.previousHash !== previousHash ||
      generateHash(log.auditData, previousHash, log.createdAt) !== log.currentHash
    ) {
      return { seq: expectedSeq, reason: "hash_mismatch", log };
    }
    if (!isSignatureValid(log)) {
      return { seq: expectedSeq, reason: "invalid_signature", log };
    }
    if (!snapshotsMatch(log.auditData, buildTransactionSnapshot(log.transaction))) {
      return { seq: expectedSeq, reason: "transaction_tampered", log };
    }

    previousHash = log.currentHash;
  }

  return null;
}

// ---------------------------------------------------------------------------
// CHECK 2 — PostgreSQL against S3.
// `logs` must already form a valid chain (check 1 passed for them).
//
// Every hash includes the one before it. So if record 40 matches S3, records
// 1-40 are all original; if it does not match, everything after the change is
// different too. That gives [match, match, ..., differ, differ], which binary
// search can solve with about log2(N) downloads instead of N.
// ---------------------------------------------------------------------------
async function findFirstS3Mismatch(logs, backupKeysBySeq, readBackupFn = readBackup) {
  const comparable = logs.filter((log) => backupKeysBySeq.has(log.sequenceNumber));
  if (!comparable.length) return null;

  const differs = async (log) => {
    const backup = await readBackupFn(backupKeysBySeq.get(log.sequenceNumber));
    return (
      !backup ||
      backup.hash !== log.currentHash ||
      backup.transactionId !== log.transactionId
    );
  };

  let high = comparable.length - 1;
  if (!(await differs(comparable[high]))) return null; // newest matches: all good

  let low = 0;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (await differs(comparable[middle])) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }

  return {
    seq: comparable[low].sequenceNumber,
    reason: "s3_backup_mismatch",
    log: comparable[low],
  };
}

function indexBackupsBySeq(backups) {
  return new Map(backups.map((b) => [parseSequenceFromKey(b.Key), b.Key]));
}

// ---------------------------------------------------------------------------
// CHECK 3 — a backup that should exist but does not.
// A record whose outbox event is still waiting is just "not uploaded yet",
// so only events already marked PROCESSED count as a problem.
// ---------------------------------------------------------------------------
async function findMissingBackup(userId, logs, backupKeysBySeq) {
  const withoutBackup = logs.filter((log) => !backupKeysBySeq.has(log.sequenceNumber));
  if (!withoutBackup.length) return null;

  const processed = await prisma.auditOutbox.findMany({
    where: {
      transactionId: { in: withoutBackup.map((log) => log.transactionId) },
      status: "PROCESSED",
    },
    select: { transactionId: true },
  });
  if (!processed.length) return null;

  // An upload may have finished after our first listing, so look again.
  const latestKeys = indexBackupsBySeq(await listUserBackups(userId));
  const processedIds = new Set(processed.map((event) => event.transactionId));
  const missing = withoutBackup.find(
    (log) => processedIds.has(log.transactionId) && !latestKeys.has(log.sequenceNumber)
  );

  return missing
    ? { seq: missing.sequenceNumber, reason: "missing_s3_backup", log: missing }
    : null;
}

async function findCorruption(userId) {
  // Order matters: S3 is listed BEFORE PostgreSQL is read. A record reaches
  // PostgreSQL first and S3 second, so anything in this listing must also be
  // in the database. The other order would raise false alarms.
  const backupKeysBySeq = indexBackupsBySeq(await listUserBackups(userId));

  const logs = await prisma.securityLog.findMany({
    where: { userId },
    orderBy: { sequenceNumber: "asc" },
    include: { transaction: true },
  });

  const localProblem = findFirstLocalProblem(logs);
  const validLogs = localProblem
    ? logs.filter((log) => log.sequenceNumber < localProblem.seq)
    : logs;

  // The rewrite may start before the first local problem, so S3 goes first.
  let problem = (await findFirstS3Mismatch(validLogs, backupKeysBySeq)) || localProblem;

  if (!problem) {
    const lastBackupSeq = Math.max(0, ...backupKeysBySeq.keys());
    if (lastBackupSeq > logs.length) {
      // S3 has newer records than PostgreSQL: the newest rows were deleted.
      problem = { seq: logs.length + 1, reason: "missing_audit_log" };
    }
  }

  if (!problem) {
    problem = await findMissingBackup(userId, logs, backupKeysBySeq);
  }

  const lastKey = [...backupKeysBySeq.values()].pop() ?? null;
  return { problem, totalChecked: logs.length, latestBackupKey: lastKey };
}

// ---------------------------------------------------------------------------
// Save the incident and lock the ledger. Running verification every night must
// not create a new incident each time, so an unfinished one is reused.
// ---------------------------------------------------------------------------
async function recordCorruption(userId, problem, totalChecked) {
  const description = `Tampering detected during verification: ${problem.reason}`;

  return prisma.$transaction(async (tx) => {
    const run = await tx.verificationRun.create({
      data: {
        userId,
        status: "COMPROMISED",
        checkedLogs: totalChecked,
        failedLogs: 1,
        completedAt: new Date(),
      },
    });

    let incident = await tx.incident.findFirst({
      where: { userId, status: { in: ACTIVE_INCIDENT_STATUSES } },
      orderBy: { createdAt: "desc" },
    });
    const isNew = !incident;

    if (isNew) {
      incident = await tx.incident.create({
        data: {
          userId,
          corruptionStartSeq: problem.seq,
          status: "OPEN",
          severity: "HIGH",
          description,
          verificationRunId: run.id,
        },
      });
    } else if (problem.seq < incident.corruptionStartSeq) {
      incident = await tx.incident.update({
        where: { id: incident.id },
        data: { corruptionStartSeq: problem.seq, description, verificationRunId: run.id },
      });
    }

    const lock = {
      status: "LOCKED",
      lockedAt: new Date(),
      lockedReason: `Tampering detected: ${problem.reason}`,
      incidentId: incident.id,
    };
    const ledger = await tx.ledgerState.findUnique({ where: { userId } });

    if (!ledger) {
      await tx.ledgerState.create({ data: { userId, ...lock } });
    } else {
      // Never downgrade a ledger that is being repaired.
      await tx.ledgerState.updateMany({
        where: { userId, status: "ACTIVE" },
        data: lock,
      });
    }

    return { run, incident, isNew };
  });
}

async function verifyUserHashChain(rawUserId) {
  const userId = Number(rawUserId);

  ledgerEventBus.emitEvent(EVENTS.VERIFICATION_STARTED, {
    userId,
    message: "Hash chain verification started",
  });

  const { problem, totalChecked, latestBackupKey } = await findCorruption(userId);

  if (!problem) {
    ledgerEventBus.emitEvent(EVENTS.VERIFICATION_OK, {
      userId,
      message: "Verification passed",
      meta: { totalChecked },
    });
    return { valid: true, totalChecked, incidents: [], latestBackupKey };
  }

  const { run, incident, isNew } = await recordCorruption(userId, problem, totalChecked);
  const { seq, reason, log } = problem;

  ledgerEventBus.emitEvent(EVENTS.TAMPER_DETECTED, {
    userId,
    severity: "CRITICAL",
    message: `Tampering detected: ${reason}`,
    meta: { corruptionStartSeq: seq, reason },
  });

  if (isNew) {
    ledgerEventBus.emitEvent(EVENTS.LEDGER_LOCKED, {
      userId,
      severity: "HIGH",
      message: "Ledger locked due to tampering",
      meta: { incidentId: incident.id },
    });
    ledgerEventBus.emitEvent(EVENTS.INCIDENT_CREATED, {
      userId,
      severity: "HIGH",
      message: `Incident created: ${reason}`,
      meta: { incidentId: incident.id, reason },
    });
  }

  return {
    valid: false,
    totalChecked,
    incidents: [
      {
        incidentId: incident.id,
        logId: log?.id ?? null,
        transactionId: log?.transactionId ?? null,
        corruptionStartSeq: seq,
        reason,
        verificationId: run.id,
      },
    ],
    latestBackupKey,
  };
}

module.exports = {
  verifyUserHashChain,
  buildTransactionSnapshot,
  snapshotsMatch,
  findFirstLocalProblem,
  findFirstS3Mismatch,
};