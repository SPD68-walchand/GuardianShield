const prisma = require("../config/prisma");
const { emit, EVENTS } = require("./socketEventService");
const incidentRepository = require("../repositories/incidentRepository");
const { listUserBackups, getObjectBody } = require("../repositories/s3BackupRepository");
const { generateHash } = require("../algorithams/generateHash");
const { buildAuditSnapshot, signAuditLog } = require("../algorithams/auditSignature");

// A long history needs more than Prisma's default 5 seconds.
const REPAIR_TX_OPTIONS = { maxWait: 10_000, timeout: 5 * 60 * 1000 };

// ---------------------------------------------------------------------------
// S3 RESTORE — fetch full sorted history for a user
// Any unparsable backup object is a hard error rather than a silently
// dropped record — a repair must never proceed on a gappy/partial history.
// ---------------------------------------------------------------------------
async function fetchTransactionHistoryFromS3(userId) {
    const backups = await listUserBackups(userId);
    const history = [];

    for (const backup of backups) {
        const body = await getObjectBody(backup.Key);
        if (!body) {
            throw new Error(`[RepairService] Empty backup body for key ${backup.Key}`);
        }

        try {
            history.push(JSON.parse(body));
        } catch (err) {
            throw new Error(
                `[RepairService] Failed to parse backup ${backup.Key}: ${err.message}`
            );
        }
    }

    return history.sort((a, b) => a.seq - b.seq);
}

// ---------------------------------------------------------------------------
// Verify the restored slice of history is contiguous (no missing sequence
// numbers) from startIndex through the end of history.
// ---------------------------------------------------------------------------
function assertContiguousHistory(history, startIndex) {
    for (let i = startIndex + 1; i < history.length; i++) {
        const prevSeq = history[i - 1].seq;
        const currSeq = history[i].seq;

        if (currSeq !== prevSeq + 1) {
            throw new Error(
                `[RepairService] Gap detected in S3 history: sequence ${prevSeq} is followed by ${currSeq} (expected ${prevSeq + 1})`
            );
        }
    }
}

// ---------------------------------------------------------------------------
// Verify the restored range attaches correctly to the trusted portion of
// the chain already in the DB.
// ---------------------------------------------------------------------------
async function assertBoundaryLinksToTrustedChain(userId, history, startIndex) {
    const firstRestored = history[startIndex];

    if (!firstRestored.prevHash) {
        // Genuinely the start of the chain — nothing to attach to.
        return;
    }

    const priorSeq = firstRestored.seq - 1;

    const priorLog = await prisma.securityLog.findUnique({
        where: {
            userId_sequenceNumber: {
                userId: Number(userId),
                sequenceNumber: priorSeq,
            },
        },
    });

    if (!priorLog) {
        throw new Error(
            `[RepairService] Cannot verify chain attachment: no existing log found at sequence ${priorSeq} for user ${userId}`
        );
    }

    if (priorLog.currentHash !== firstRestored.prevHash) {
        throw new Error(
            `[RepairService] Chain attachment mismatch at sequence ${priorSeq}: ` +
            `DB currentHash does not match prevHash of restored record ${firstRestored.seq}. ` +
            `Refusing to repair onto a broken boundary.`
        );
    }
}

// ---------------------------------------------------------------------------
// VALIDATE + PREPARE — prove every backup is genuine before touching the DB.
//
// 1. Each record's prevHash must equal the hash of the record before it.
// 2. Recalculating the hash from the backup's own data must give the hash
//    saved in that backup. A damaged or edited file fails here.
//
// Older backups were saved with the wrong createdAt, so if S3's timestamp does
// not reproduce the hash we also try the one in PostgreSQL. This is safe: a
// wrong timestamp cannot produce the right hash.
// ---------------------------------------------------------------------------
function prepareRecords(history, startIndex, dbTimestampsBySeq = new Map()) {
    return history.slice(startIndex).map((record, i, records) => {
        if (i > 0 && record.prevHash !== records[i - 1].hash) {
            throw new Error(
                `[RepairService] S3 backup ${record.seq} does not link to backup ${record.seq - 1}`
            );
        }

        const auditData = buildAuditSnapshot(record.transactionData);
        const hashTimestamp = [record.createdAt, dbTimestampsBySeq.get(record.seq)]
            .filter(Boolean)
            .find((time) => generateHash(auditData, record.prevHash, time) === record.hash);

        if (!hashTimestamp) {
            throw new Error(
                `[RepairService] S3 backup ${record.seq} is damaged: its data does not match its hash`
            );
        }

        return { ...record, auditData, hashTimestamp: new Date(hashTimestamp) };
    });
}

// ---------------------------------------------------------------------------
// LOCK — must run inside the same DB transaction as the restore.
//
// updateMany with a status condition is atomic: if two repairs race, the
// second waits for the first and then matches 0 rows, so it stops.
//
// Because the lock and the restore share one transaction, any failure or crash
// rolls back BOTH. The incident is APPROVED again and the job can be retried.
// ---------------------------------------------------------------------------
async function lockLedgerForRepair(tx, userId, incidentId) {
    const claimed = await tx.incident.updateMany({
        where: { id: incidentId, status: "APPROVED" },
        data: { status: "REPAIRING", resolvedBy: null, resolvedAt: null },
    });
    if (claimed.count !== 1) {
        throw new Error(`Incident ${incidentId} is no longer APPROVED`);
    }

    const lock = {
        status: "UNDER_REPAIR",
        lockedAt: new Date(),
        lockedReason: "Chain repair in progress",
        incidentId,
    };
    const locked = await tx.ledgerState.updateMany({
        where: { userId, status: { not: "UNDER_REPAIR" } },
        data: lock,
    });

    if (locked.count === 0) {
        const existing = await tx.ledgerState.findUnique({ where: { userId } });
        if (existing) {
            throw new Error(`Repair already in progress for user ${userId}`);
        }
        await tx.ledgerState.create({ data: { userId, ...lock } });
    }
}

// ---------------------------------------------------------------------------
// UNLOCK — called EXPLICITLY by SUPERADMIN only (not auto-called after repair)
// ---------------------------------------------------------------------------
async function unlockRepairedLedger(userId) {
    const ledger = await prisma.ledgerState.findUnique({
        where: { userId: Number(userId) },
    });

    if (!ledger) {
        throw new Error(`No ledger state found for user ${userId}`);
    }

    if (ledger.status !== "UNDER_REPAIR") {
        throw new Error(
            `Ledger for user ${userId} is in status "${ledger.status}" — can only unlock when UNDER_REPAIR`
        );
    }

    const incidentId = ledger.incidentId;

    // Mark ledger ACTIVE
    await prisma.ledgerState.update({
        where: { userId: Number(userId) },
        data: {
            status: "ACTIVE",
            lockedAt: null,
            lockedReason: null,
            incidentId: null,
        },
    });

    // Mark incident RESOLVED (if it exists and is still REPAIRING)
    if (incidentId) {
        const incident = await incidentRepository.findIncidentById(incidentId);
        if (incident && incident.status === "REPAIRING") {
            await incidentRepository.updateIncidentStatus(incidentId, "RESOLVED");
        }
    }

    emit(EVENTS.LEDGER_UNLOCKED, {
        userId,
        message: "Ledger unlocked by SUPERADMIN after repair",
        meta: { incidentId },
    });

    return { userId, unlockedAt: new Date(), incidentId };
}

// ---------------------------------------------------------------------------
// REPAIR — restore from S3, from the first corrupted record to the end
// ---------------------------------------------------------------------------
async function repairUserLedgerFromS3(rawUserId, rawIncidentId) {
    const userId = Number(rawUserId);
    const incidentId = Number(rawIncidentId);

    // STEP 1: the incident must exist, belong to this user and be APPROVED
    const incident = await incidentRepository.findIncidentById(incidentId);
    if (!incident) {
        throw new Error(`Incident ${incidentId} not found`);
    }
    if (incident.userId !== userId) {
        throw new Error(`Incident ${incidentId} does not belong to user ${userId}`);
    }
    if (incident.status !== "APPROVED") {
        throw new Error(
            `Incident ${incidentId} must be APPROVED before repair (current: ${incident.status})`
        );
    }

    // STEP 2: download the user's full history from S3
    const history = await fetchTransactionHistoryFromS3(userId);
    if (!history.length) {
        throw new Error(`No S3 backup history found for user ${userId}`);
    }

    // STEP 3: find the first corrupted record
    const { corruptionStartSeq } = incident;
    const startIndex = history.findIndex((record) => record.seq === corruptionStartSeq);
    if (startIndex === -1) {
        throw new Error(`Corruption start sequence ${corruptionStartSeq} not found in S3 history`);
    }

    // STEP 4: validate everything before changing anything
    assertContiguousHistory(history, startIndex);
    await assertBoundaryLinksToTrustedChain(userId, history, startIndex);

    const dbLogs = await prisma.securityLog.findMany({
        where: { userId, sequenceNumber: { gte: corruptionStartSeq } },
        select: { sequenceNumber: true, createdAt: true },
    });
    const lastBackup = history[history.length - 1];
    if (dbLogs.some((log) => log.sequenceNumber > lastBackup.seq)) {
        throw new Error(
            `PostgreSQL has records after ${lastBackup.seq} with no S3 backup. ` +
            `Refusing to repair, because those records would be left unlinked.`
        );
    }

    const records = prepareRecords(
        history,
        startIndex,
        new Map(dbLogs.map((log) => [log.sequenceNumber, log.createdAt]))
    );

    // STEP 5: lock + restore in ONE database transaction (all or nothing)
    await prisma.$transaction(async (tx) => {
        await lockLedgerForRepair(tx, userId, incidentId);

        for (const record of records) {
            const transactionId = Number(record.transactionId);
            const transaction = {
                userId,
                amount: record.auditData.amount,
                description: record.auditData.description,
                createdAt: new Date(record.auditData.createdAt),
            };

            await tx.transaction.upsert({
                where: { id: transactionId },
                update: transaction,
                create: { id: transactionId, ...transaction },
            });

            const log = {
                transactionId,
                previousHash: record.prevHash,
                currentHash: record.hash,
                hmacSignature: signAuditLog({
                    auditData: record.auditData,
                    previousHash: record.prevHash,
                    currentHash: record.hash,
                    sequenceNumber: record.seq,
                }),
                auditData: record.auditData,
                createdAt: record.hashTimestamp,
            };

            await tx.securityLog.upsert({
                where: { userId_sequenceNumber: { userId, sequenceNumber: record.seq } },
                update: log,
                create: { userId, sequenceNumber: record.seq, ...log },
            });
        }

        // Point the chain head at the last restored record
        const head = { latestSequence: lastBackup.seq, latestHash: lastBackup.hash };
        await tx.securityChainState.upsert({
            where: { userId },
            update: head,
            create: { userId, ...head },
        });
    }, REPAIR_TX_OPTIONS);

    // STEP 6: the ledger stays UNDER_REPAIR until a SUPER_ADMIN unlocks it
    emit(EVENTS.REPAIR_COMPLETED, {
        userId,
        message: "Ledger chain restored from S3. Awaiting SUPERADMIN unlock.",
        meta: { incidentId, restoredTransactions: records.length },
    });

    return { userId, restoredTransactions: records.length, incidentId };
}

module.exports = {
    fetchTransactionHistoryFromS3,
    assertContiguousHistory,
    assertBoundaryLinksToTrustedChain,
    prepareRecords,
    unlockRepairedLedger,      // explicit SUPERADMIN unlock
    repairUserLedgerFromS3,    // takes (userId, incidentId)
};