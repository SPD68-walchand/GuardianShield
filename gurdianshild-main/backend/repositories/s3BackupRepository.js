const {
    PutObjectCommand,
    GetObjectCommand,
    ListObjectsV2Command,
} = require("@aws-sdk/client-s3");
const s3Client = require("../config/s3");

// ----------------------------
// ENV VALIDATION (IMPORTANT)
// ----------------------------
const S3_BUCKET = process.env.S3_BUCKET_NAME;
const S3_PREFIX = process.env.S3_PREFIX || "guardianshield/users";

if (!S3_BUCKET) {
    throw new Error("❌ S3_BUCKET_NAME is missing in environment variables");
}

// ----------------------------
// KEY GENERATION
// ----------------------------
function buildTransactionBackupKey(userId, sequenceNumber, transactionId) {
    const seqPadded = String(sequenceNumber).padStart(10, "0");
    return `${S3_PREFIX}/${userId}/transactions/${seqPadded}-${transactionId}.json`;
}

// ----------------------------
// UPLOAD OBJECT
// ----------------------------
async function uploadTransactionBackup(s3Key, payload) {
    const command = new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: s3Key,
        Body: JSON.stringify(payload, null, 2),
        ContentType: "application/json",
        ServerSideEncryption:
            process.env.S3_SERVER_SIDE_ENCRYPTION || "AES256",
        Metadata: {
            "user-id": String(payload.userId || ""),
            "transaction-id": String(payload.transactionId || ""),
            "sequence-number": String(payload.seq || ""),
            "backup-type": "transaction-audit-backup",
        },
    });

    await s3Client.send(command);
    return s3Key;
}

// ----------------------------
// PARSE SEQUENCE FROM KEY
// ----------------------------
function parseSequenceFromKey(key) {
    try {
        const fileName = key.split("/").pop();
        const seqPart = fileName.split("-")[0];
        return Number(seqPart) || 0;
    } catch (err) {
        return 0;
    }
}

// ----------------------------
// LIST ALL BACKUPS OF ONE USER
// S3 returns at most 1000 keys per request, so keep asking for the next page
// until there are none left. There is no upper limit: stopping early would
// make the "latest" backup wrong and leave a repair incomplete.
// ----------------------------
async function listUserBackups(userId) {
    const prefix = `${S3_PREFIX}/${userId}/transactions/`;
    const files = [];
    let continuationToken;

    do {
        const result = await s3Client.send(
            new ListObjectsV2Command({
                Bucket: S3_BUCKET,
                Prefix: prefix,
                ContinuationToken: continuationToken,
            })
        );

        for (const obj of result.Contents || []) {
            files.push({ Key: obj.Key, LastModified: obj.LastModified });
        }

        continuationToken = result.IsTruncated
            ? result.NextContinuationToken
            : undefined;
    } while (continuationToken);

    return files.sort(
        (a, b) => parseSequenceFromKey(a.Key) - parseSequenceFromKey(b.Key)
    );
}

// ----------------------------
// GET SINGLE OBJECT
// ----------------------------
async function getObjectBody(key) {
    const command = new GetObjectCommand({
        Bucket: S3_BUCKET,
        Key: key,
    });

    const response = await s3Client.send(command);
    if (!response.Body) return null;

    const chunks = [];
    for await (const chunk of response.Body) {
        chunks.push(Buffer.from(chunk));
    }

    return Buffer.concat(chunks).toString("utf-8");
}

// ----------------------------
// DOWNLOAD + PARSE ONE BACKUP
// Returns null when the file is empty or is not valid JSON.
// ----------------------------
async function readBackup(key) {
    const body = await getObjectBody(key);
    try {
        return body ? JSON.parse(body) : null;
    } catch {
        return null;
    }
}

// ----------------------------
// EXPORTS
// ----------------------------
module.exports = {
    buildTransactionBackupKey,
    uploadTransactionBackup,
    parseSequenceFromKey,
    listUserBackups,
    getObjectBody,
    readBackup,
};