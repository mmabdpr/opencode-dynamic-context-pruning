import assert from "node:assert/strict"
import test from "node:test"
import { Logger, type LoggerDependencies } from "../lib/logger"

/**
 * The legacy logger is now a non-persisting compatibility facade. It must not
 * touch the filesystem at any level and must never forward free text to the
 * structured metadata sink.
 */
const SENTINEL = "PRIVATE TRANSCRIPT SENTINEL 1f9b"

function trackingDependencies() {
    const writes: string[] = []
    const mkdirs: string[] = []
    let homes = 0
    let attempts = 0
    const dependencies: LoggerDependencies = {
        env: {},
        homedir: () => {
            homes += 1
            return "/mem/home"
        },
        existsSync: () => false,
        mkdir: async (path) => {
            mkdirs.push(path)
        },
        writeFile: async (_path, data) => {
            writes.push(data)
        },
        now: () => new Date(0),
        captureStack: () => {
            attempts += 1
            return []
        },
    }
    return {
        dependencies,
        writes,
        mkdirs,
        homes: () => homes,
        attempts: () => attempts,
    }
}

test("the facade keeps the enabled flag without using any dependency", async () => {
    const enabledLogger = new Logger(true)
    const disabledLogger = new Logger(false)
    await enabledLogger.info("no-op")

    assert.equal(enabledLogger.enabled, true)
    assert.equal(disabledLogger.enabled, false)
    assert.equal("saveContext" in enabledLogger, false, "the snapshot writer is removed")
})

test("every level resolves without writing files or retaining free text", async () => {
    const tracking = trackingDependencies()
    const logger = new Logger(true, tracking.dependencies)

    await logger.debug(`debug ${SENTINEL}`, { text: SENTINEL })
    await logger.info(`info ${SENTINEL}`, { messages: [SENTINEL] })
    await logger.warn(`warn ${SENTINEL}`)
    await logger.error(`error ${SENTINEL}`, { stack: SENTINEL })

    assert.deepEqual(tracking.writes, [])
    assert.deepEqual(tracking.mkdirs, [])
    assert.equal(tracking.homes(), 1, "the legacy home is resolved once at construction")
    assert.equal(tracking.attempts(), 4, "each call is observed synchronously but writes nothing")
})

test("the disabled facade behaves like the enabled one: it only resolves", async () => {
    const tracking = trackingDependencies()
    const logger = new Logger(false, tracking.dependencies)

    await logger.info(`ignored ${SENTINEL}`)

    assert.equal(logger.enabled, false)
    assert.deepEqual(tracking.writes, [])
    assert.equal(tracking.attempts(), 1)
})

test("home and observer failures never reject construction or logging", async () => {
    const logger = new Logger(true, {
        env: {},
        homedir: () => {
            throw new Error(`home ${SENTINEL}`)
        },
        captureStack: () => {
            throw new Error(`observer ${SENTINEL}`)
        },
    })

    await assert.doesNotReject(logger.debug(`debug ${SENTINEL}`))
    await assert.doesNotReject(logger.info(`info ${SENTINEL}`))
    await assert.doesNotReject(logger.warn(`warn ${SENTINEL}`))
    await assert.doesNotReject(logger.error(`error ${SENTINEL}`))
    assert.equal(logger.enabled, true)
})
