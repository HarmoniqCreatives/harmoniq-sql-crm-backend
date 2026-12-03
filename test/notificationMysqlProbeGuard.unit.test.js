'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const {
  evaluateNotificationMysqlProbeGuard,
} = require('./helpers/notificationMysqlProbeGuard')

test('MySQL probe guard requires RUN_NOTIFICATION_MYSQL_PROBE=1', () => {
  assert.equal(
    evaluateNotificationMysqlProbeGuard({
      RUN_NOTIFICATION_MYSQL_PROBE: '',
      DB_ENV: 'development',
    }).ok,
    false,
  )
  assert.equal(
    evaluateNotificationMysqlProbeGuard({
      DB_ENV: 'test',
    }).ok,
    false,
  )
  assert.match(
    evaluateNotificationMysqlProbeGuard({ DB_ENV: 'development' }).reason || '',
    /RUN_NOTIFICATION_MYSQL_PROBE=1/,
  )
})

test('MySQL probe guard allows only DB_ENV development or test when opted in', () => {
  assert.deepEqual(
    evaluateNotificationMysqlProbeGuard({
      RUN_NOTIFICATION_MYSQL_PROBE: '1',
      DB_ENV: 'development',
    }),
    { ok: true, dbEnv: 'development' },
  )
  assert.deepEqual(
    evaluateNotificationMysqlProbeGuard({
      RUN_NOTIFICATION_MYSQL_PROBE: '1',
      DB_ENV: 'test',
    }),
    { ok: true, dbEnv: 'test' },
  )
  assert.deepEqual(
    evaluateNotificationMysqlProbeGuard({
      RUN_NOTIFICATION_MYSQL_PROBE: '1',
      DB_ENV: ' DEVELOPMENT ',
    }),
    { ok: true, dbEnv: 'development' },
  )
})

test('MySQL probe guard skips missing, empty, production, and unknown DB_ENV', () => {
  for (const dbEnv of [undefined, '', '   ', 'production', 'prod', 'staging', 'live']) {
    const result = evaluateNotificationMysqlProbeGuard({
      RUN_NOTIFICATION_MYSQL_PROBE: '1',
      DB_ENV: dbEnv,
    })
    assert.equal(result.ok, false, `expected skip for DB_ENV=${JSON.stringify(dbEnv)}`)
    assert.match(result.reason || '', /Refusing MySQL probe/)
  }
})
