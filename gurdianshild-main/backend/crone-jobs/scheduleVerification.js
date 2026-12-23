const prisma = require("../config/prisma");
const verificationQueue = require("../queues/verificationQueue");

const NIGHTLY_JOB_NAME = "nightly-verification";

/*
|--------------------------------------------------------------------------
| NIGHTLY VERIFICATION SCHEDULER
|--------------------------------------------------------------------------
| Pushes all users into verification queue for audit check
| Runs as batch job triggered by cron
|--------------------------------------------------------------------------
*/

async function scheduleNightlyVerification() {
  console.log("[Scheduler] Starting nightly verification job...");

  // 1. Fetch all users from PostgreSQL
  const users = await prisma.user.findMany({
    select: {
      id: true,
    },
  });

  if (!users.length) {
    console.log("[Scheduler] No users found");
    return;
  }

  let count = 0;

  // 2. Push each user into BullMQ queue
  for (const user of users) {
    await verificationQueue.add(
      "verify-user-chain",
      {
        userId: user.id,
      },
      {
        attempts: 3,
        // Remove finished jobs: BullMQ ignores a new job whose jobId still
        // exists, so one old failure would block this user's checks forever.
        removeOnComplete: true,
        removeOnFail: true,
        jobId: `verify-${user.id}`, // prevents duplicate jobs
      }
    );

    count++;
  }

  console.log(`[Scheduler] Scheduled ${count} verification jobs`);
}

// Registers the nightly job in Redis. "Upsert" means restarting the server, or
// running several servers, still leaves exactly one schedule.
async function registerNightlyVerification() {
  const pattern = process.env.VERIFICATION_CRON || "0 2 * * *"; // 2:00 AM daily
  const tz = process.env.VERIFICATION_TZ || "Asia/Kolkata";

  await verificationQueue.upsertJobScheduler(
    "nightly-verification",
    { pattern, tz },
    { name: NIGHTLY_JOB_NAME }
  );

  console.log(`[Scheduler] Nightly verification registered (${pattern}, ${tz})`);
}

module.exports = {
  NIGHTLY_JOB_NAME,
  registerNightlyVerification,
  scheduleNightlyVerification,
};