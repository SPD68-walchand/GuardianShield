process.env.NODE_ENV = 'test';
process.env.JWT_SECRET ||= 'test-secret';
process.env.S3_BUCKET_NAME ||= 'test-bucket';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateHash } = require('../../algorithams/generateHash');
const { signAuditLog } = require('../../algorithams/auditSignature');
const { findFirstLocalProblem, findFirstS3Mismatch } = require('../../algorithams/verifyHashchain');
const { prepareRecords } = require('../../services/repairService');

const TIME = '2026-01-01T00:00:00.000Z';

function buildChain(length, changedSeq) {
  let previousHash = null;
  return Array.from({ length }, (_, i) => {
    const seq = i + 1;
    const amount = seq === changedSeq ? '5000' : '500';
    const auditData = { id: seq, userId: 5, amount, description: 'Rent', createdAt: TIME };
    const currentHash = generateHash(auditData, previousHash, TIME);
    const log = {
      sequenceNumber: seq, transactionId: seq, previousHash, currentHash, auditData,
      createdAt: new Date(TIME), transaction: { ...auditData },
    };
    log.hmacSignature = signAuditLog(log);
    previousHash = currentHash;
    return log;
  });
}

const toBackup = (log) => ({
  seq: log.sequenceNumber, transactionId: log.transactionId, prevHash: log.previousHash,
  hash: log.currentHash, transactionData: log.auditData, createdAt: TIME,
});

test('a healthy chain passes, even when JSONB reorders the keys', () => {
  const chain = buildChain(5);
  const { id, userId, ...rest } = chain[2].auditData;
  chain[2].auditData = { ...rest, userId, id };
  assert.equal(findFirstLocalProblem(chain), null);
});

test('finds a changed transaction, a changed log, a bad signature and a deleted log', () => {
  let chain = buildChain(5);
  chain[2].transaction.amount = '5000';
  assert.deepEqual([findFirstLocalProblem(chain).seq, findFirstLocalProblem(chain).reason], [3, 'transaction_tampered']);

  chain = buildChain(5);
  chain[2].auditData.amount = '5000';
  assert.equal(findFirstLocalProblem(chain).reason, 'hash_mismatch');

  chain = buildChain(5);
  chain[2].hmacSignature = 'fake';
  assert.equal(findFirstLocalProblem(chain).reason, 'invalid_signature');

  chain = buildChain(5);
  chain.splice(2, 1);
  assert.deepEqual([findFirstLocalProblem(chain).seq, findFirstLocalProblem(chain).reason], [3, 'missing_audit_log']);
});

test('binary search finds the exact start of a fully rewritten chain', async () => {
  const backups = new Map(buildChain(50).map((log) => [String(log.sequenceNumber), toBackup(log)]));
  const keys = new Map([...backups.keys()].map((key) => [Number(key), key]));

  for (const changedSeq of [1, 2, 25, 47, 50]) {
    let downloads = 0;
    const read = async (key) => { downloads += 1; return backups.get(key); };
    const result = await findFirstS3Mismatch(buildChain(50, changedSeq), keys, read);
    assert.equal(result.seq, changedSeq);
    assert.ok(downloads <= 7, `used ${downloads} downloads`);
  }
  assert.equal(await findFirstS3Mismatch(buildChain(50), keys, async (k) => backups.get(k)), null);
});

test('repair refuses a damaged backup', () => {
  const history = buildChain(5).map(toBackup);
  assert.equal(prepareRecords(history, 2).length, 3);
  history[3].transactionData.amount = '9999';
  assert.throws(() => prepareRecords(history, 2), /damaged/);
});