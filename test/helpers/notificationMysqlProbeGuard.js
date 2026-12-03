'use strict'

/**
 * Safety gate for disposable MySQL probe tests (lease reload / DATETIME renew).
 *
 * Requires explicit opt-in and a non-production DB_ENV before any connection.
 */

/**
 * @param {NodeJS.ProcessEnv} [envSource]
 * @returns {{ ok: boolean, reason?: string, dbEnv?: string }}
 */
function evaluateNotificationMysqlProbeGuard(envSource = process.env) {
  const optIn = String(envSource.RUN_NOTIFICATION_MYSQL_PROBE || '').trim()
  if (optIn !== '1') {
    return {
      ok: false,
      reason: 'Set RUN_NOTIFICATION_MYSQL_PROBE=1 to enable the MySQL probe',
    }
  }

  const dbEnv = String(envSource.DB_ENV || '').trim().toLowerCase()
  if (dbEnv !== 'development' && dbEnv !== 'test') {
    return {
      ok: false,
      dbEnv: dbEnv || undefined,
      reason: dbEnv
        ? `Refusing MySQL probe when DB_ENV=${dbEnv} (allowed: development|test)`
        : 'Refusing MySQL probe when DB_ENV is missing (allowed: development|test)',
    }
  }

  return { ok: true, dbEnv }
}

module.exports = {
  evaluateNotificationMysqlProbeGuard,
}
