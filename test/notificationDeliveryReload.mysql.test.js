'use strict'

/**
 * Focused verification: after static Model.update(), does instance.reload({ transaction })
 * refresh lockToken on the same selected row?
 *
 * Mirrors claimQueuedDeliveries() claim pattern against MySQL CHAR(36).
 * Uses a disposable probe table unique per run (created + dropped in-test) —
 * no migrations, no writes to notification_deliveries.
 *
 * Safety (checked before any MySQL connection):
 * - Requires RUN_NOTIFICATION_MYSQL_PROBE=1
 * - Requires DB_ENV=development|test (skips missing/empty/production/unknown)
 * - Drops only the exact probe table created by this run
 *
 * Run separately from DB-blocked unit suite:
 *   RUN_NOTIFICATION_MYSQL_PROBE=1 DB_ENV=development \
 *     node --test test/notificationDeliveryReload.mysql.test.js
 */

const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const { Sequelize, DataTypes, Op, QueryTypes } = require('sequelize')
const { v4: uuidv4 } = require('uuid')
const {
  evaluateNotificationMysqlProbeGuard,
} = require('./helpers/notificationMysqlProbeGuard')

function loadBackendEnv() {
  const envPath = path.resolve(__dirname, '../.env')
  if (!fs.existsSync(envPath)) return
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf('=')
    if (idx < 0) continue
    const key = trimmed.slice(0, idx).trim()
    let value = trimmed.slice(idx + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (process.env[key] === undefined) process.env[key] = value
  }
}

loadBackendEnv()

/** Unique, MySQL-safe identifier for this probe run only. */
function createUniqueProbeTableName() {
  const suffix = `${Date.now().toString(36)}_${uuidv4().replace(/-/g, '').slice(0, 12)}`
  return `nd_reload_probe_${suffix}`
}

async function withMysqlReloadProbe(run) {
  const gate = evaluateNotificationMysqlProbeGuard(process.env)
  if (!gate.ok) {
    return { skipped: true, reason: gate.reason }
  }

  const host = process.env.DB_HOST || '127.0.0.1'
  const port = Number(process.env.DB_PORT || 3306)
  const username = process.env.DB_USER
  const password = process.env.DB_PASSWORD
  const database = process.env.DB_NAME
  if (!username || !database) {
    return { skipped: true, reason: 'DB_USER/DB_NAME not configured' }
  }

  // Final gate check immediately before opening a connection.
  const gateBeforeConnect = evaluateNotificationMysqlProbeGuard(process.env)
  if (!gateBeforeConnect.ok) {
    return { skipped: true, reason: gateBeforeConnect.reason }
  }

  const sequelize = new Sequelize(database, username, password, {
    host,
    port,
    dialect: 'mysql',
    logging: false,
  })

  try {
    await sequelize.authenticate()
  } catch (error) {
    await sequelize.close().catch(() => {})
    return {
      skipped: true,
      reason: `MySQL unavailable: ${String(error.code || error.message).slice(0, 80)}`,
    }
  }

  // Re-check after authenticate in case env was mutated — still before any DDL/DML.
  const gateAfterAuth = evaluateNotificationMysqlProbeGuard(process.env)
  if (!gateAfterAuth.ok) {
    await sequelize.close().catch(() => {})
    return { skipped: true, reason: gateAfterAuth.reason }
  }

  const tableName = createUniqueProbeTableName()
  const modelName = `NotificationDeliveryReloadProbe_${tableName}`
  let tableCreated = false
  try {
    await sequelize.query(`
      CREATE TABLE \`${tableName}\` (
        id CHAR(36) NOT NULL,
        status VARCHAR(32) NOT NULL,
        lockToken CHAR(36) NULL,
        lockExpiresAt DATETIME NULL,
        createdAt DATETIME NOT NULL,
        updatedAt DATETIME NOT NULL,
        PRIMARY KEY (id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
    `)
    tableCreated = true

    const NotificationDelivery = sequelize.define(modelName, {
      id: { type: DataTypes.CHAR(36), primaryKey: true },
      status: { type: DataTypes.STRING(32), allowNull: false },
      lockToken: { type: DataTypes.CHAR(36), allowNull: true },
      lockExpiresAt: { type: DataTypes.DATE, allowNull: true },
    }, {
      tableName,
      timestamps: true,
    })

    await run({ sequelize, NotificationDelivery, tableName })
    return { skipped: false }
  } finally {
    if (tableCreated) {
      // Drop only the exact table created by this run.
      await sequelize.query(`DROP TABLE IF EXISTS \`${tableName}\``).catch(() => {})
    }
    await sequelize.close().catch(() => {})
  }
}

test('Sequelize version under test is 6.37.x', () => {
  const version = require('sequelize/package.json').version
  assert.match(version, /^6\.37\./)
  assert.equal(version, '6.37.8')
})

test('reload after static update refreshes lockToken (MySQL CHAR(36), claim pattern)', async (t) => {
  const outcome = await withMysqlReloadProbe(async ({ sequelize, NotificationDelivery, tableName }) => {
    const id = uuidv4()
    const now = new Date()
    await NotificationDelivery.create({
      id,
      status: 'queued',
      lockToken: null,
      lockExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    })

    await sequelize.transaction(async (transaction) => {
      const rows = await NotificationDelivery.findAll({
        where: {
          status: 'queued',
          id,
        },
        limit: 1,
        lock: transaction.LOCK.UPDATE,
        transaction,
      })
      assert.equal(rows.length, 1)
      const row = rows[0]
      assert.equal(row.lockToken, null)

      const lockToken = uuidv4()
      assert.equal(lockToken.length, 36)
      const lockExpiresAt = new Date(Date.now() + 60_000)

      // Same shape as claimQueuedDeliveries(): static update, then reload.
      const [updated] = await NotificationDelivery.update({
        status: 'processing',
        lockToken,
        lockExpiresAt,
      }, {
        where: {
          id: row.id,
          [Op.or]: [
            { status: 'queued' },
            {
              status: 'processing',
              [Op.or]: [
                { lockExpiresAt: null },
                { lockExpiresAt: { [Op.lte]: now } },
              ],
            },
          ],
        },
        transaction,
      })
      assert.equal(updated, 1, 'claim update should affect exactly one row')

      // Before reload, the selected instance should still hold the pre-update value.
      assert.equal(row.lockToken, null)

      await row.reload({ transaction })

      assert.equal(
        row.lockToken,
        lockToken,
        'reload must copy the newly persisted UUID onto the same instance',
      )
      assert.equal(row.status, 'processing')
      assert.equal(String(row.lockToken || '').length, 36)

      // Independent DB read (no token logged): lengths + equality only.
      const [check] = await sequelize.query(
        `SELECT
           status AS dbStatus,
           CASE WHEN lockToken IS NULL THEN 0 ELSE CHAR_LENGTH(lockToken) END AS dbLockTokenLength,
           CASE WHEN lockToken <=> ? THEN 1 ELSE 0 END AS matchesPersisted
         FROM \`${tableName}\`
         WHERE id = ?
         LIMIT 1`,
        {
          replacements: [lockToken, id],
          type: QueryTypes.SELECT,
          transaction,
        },
      )
      assert.equal(check.dbStatus, 'processing')
      assert.equal(Number(check.dbLockTokenLength), 36)
      assert.equal(Number(check.matchesPersisted), 1)
      assert.equal(row.lockToken === lockToken, true)
    })
  })

  if (outcome.skipped) {
    t.skip(outcome.reason)
  }
})

test('reload after static update still matches after transaction commit (MySQL)', async (t) => {
  const outcome = await withMysqlReloadProbe(async ({ sequelize, NotificationDelivery }) => {
    const id = uuidv4()
    const now = new Date()
    await NotificationDelivery.create({
      id,
      status: 'queued',
      lockToken: null,
      lockExpiresAt: null,
      createdAt: now,
      updatedAt: now,
    })

    let claimed
    const persistedToken = uuidv4()

    await sequelize.transaction(async (transaction) => {
      const rows = await NotificationDelivery.findAll({
        where: { id, status: 'queued' },
        limit: 1,
        lock: transaction.LOCK.UPDATE,
        transaction,
      })
      const row = rows[0]
      const [updated] = await NotificationDelivery.update({
        status: 'processing',
        lockToken: persistedToken,
        lockExpiresAt: new Date(Date.now() + 60_000),
      }, {
        where: { id: row.id, status: 'queued' },
        transaction,
      })
      assert.equal(updated, 1)
      await row.reload({ transaction })
      claimed = row
    })

    // After commit — same in-memory instance used by processQueuedDeliveries().
    assert.equal(claimed.lockToken, persistedToken)
    assert.equal(String(claimed.lockToken).length, 36)

    // Distinct lease timestamp: ownership CAS with reloaded lockToken must succeed.
    const [renewUpdated] = await NotificationDelivery.update({
      lockExpiresAt: new Date(Date.now() + 120_000),
    }, {
      where: {
        id: claimed.id,
        lockToken: claimed.lockToken,
        status: 'processing',
      },
    })
    assert.equal(
      renewUpdated,
      1,
      'renew-style update using in-memory lockToken after reload must affect 1 row',
    )
  })

  if (outcome.skipped) {
    t.skip(outcome.reason)
  }
})

test('same-second lockExpiresAt renew returns 0 affected rows on MySQL (false lost-lock)', async (t) => {
  const outcome = await withMysqlReloadProbe(async ({ sequelize, NotificationDelivery }) => {
    const id = uuidv4()
    const lockToken = uuidv4()
    const now = new Date()
    const leaseMs = 60_000
    const claimExpires = new Date(Date.now() + leaseMs)

    await NotificationDelivery.create({
      id,
      status: 'processing',
      lockToken,
      lockExpiresAt: claimExpires,
      createdAt: now,
      updatedAt: now,
    })

    // Deterministic no-op: write the exact previously persisted DATETIME again.
    // silent:true avoids updatedAt changing and masking the lockExpiresAt no-op.
    const [sameValue] = await NotificationDelivery.update({
      lockExpiresAt: claimExpires,
    }, {
      where: {
        id,
        lockToken,
        status: 'processing',
      },
      silent: true,
    })
    assert.equal(
      sameValue,
      0,
      'MySQL reports 0 affected rows when DATETIME values are unchanged at second precision',
    )

    const [distinctWindow] = await NotificationDelivery.update({
      lockExpiresAt: new Date(claimExpires.getTime() + 5_000),
    }, {
      where: {
        id,
        lockToken,
        status: 'processing',
      },
      silent: true,
    })
    assert.equal(distinctWindow, 1)
  })

  if (outcome.skipped) {
    t.skip(outcome.reason)
  }
})

test('computeRenewLockExpiresAt same-second renew updates 1 row; wrong lockToken still 0', async (t) => {
  const { computeRenewLockExpiresAt } = require('../src/services/notificationPushService')
  const outcome = await withMysqlReloadProbe(async ({ sequelize, NotificationDelivery }) => {
    const id = uuidv4()
    const lockToken = uuidv4()
    const now = new Date()
    const leaseMs = 60_000
    const nowMs = Date.now()
    const claimExpires = new Date(nowMs + leaseMs)

    await NotificationDelivery.create({
      id,
      status: 'processing',
      lockToken,
      lockExpiresAt: claimExpires,
      createdAt: now,
      updatedAt: now,
    })

    const fixedExpires = computeRenewLockExpiresAt(nowMs, leaseMs, claimExpires)
    assert.ok(fixedExpires.getTime() > claimExpires.getTime())
    assert.notEqual(
      Math.floor(fixedExpires.getTime() / 1000),
      Math.floor(claimExpires.getTime() / 1000),
      'fixed helper must advance to a different MySQL DATETIME second',
    )

    const [ownerRenew] = await NotificationDelivery.update({
      lockExpiresAt: fixedExpires,
    }, {
      where: {
        id,
        lockToken,
        status: 'processing',
      },
      silent: true,
    })
    assert.equal(ownerRenew, 1, 'ownership renew must succeed after same-second bump')

    const [staleRenew] = await NotificationDelivery.update({
      lockExpiresAt: computeRenewLockExpiresAt(Date.now(), leaseMs, fixedExpires),
    }, {
      where: {
        id,
        lockToken: uuidv4(),
        status: 'processing',
      },
      silent: true,
    })
    assert.equal(staleRenew, 0, 'stale lockToken must not renew')

    const [wrongStatus] = await NotificationDelivery.update({
      lockExpiresAt: computeRenewLockExpiresAt(Date.now(), leaseMs, fixedExpires),
    }, {
      where: {
        id,
        lockToken,
        status: 'queued',
      },
      silent: true,
    })
    assert.equal(wrongStatus, 0, 'non-processing status must not renew')
  })

  if (outcome.skipped) {
    t.skip(outcome.reason)
  }
})
