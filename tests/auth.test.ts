import assert from "node:assert/strict"
import test from "node:test"
import { configureClientAuth, getAuthorizationHeader, isSecureMode } from "../lib/auth"

function withPassword(password: string | undefined, run: () => void) {
    const previous = process.env.OPENCODE_SERVER_PASSWORD
    if (password === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
    else process.env.OPENCODE_SERVER_PASSWORD = password
    try {
        run()
    } finally {
        if (previous === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
        else process.env.OPENCODE_SERVER_PASSWORD = previous
    }
}

test("isSecureMode reflects the server password environment", () => {
    withPassword(undefined, () => assert.equal(isSecureMode(), false))
    withPassword("secret", () => assert.equal(isSecureMode(), true))
})

test("getAuthorizationHeader is undefined without a password", () => {
    withPassword(undefined, () => assert.equal(getAuthorizationHeader(), undefined))
})

test("getAuthorizationHeader defaults the username to opencode", () => {
    const previous = process.env.OPENCODE_SERVER_USERNAME
    delete process.env.OPENCODE_SERVER_USERNAME
    withPassword("secret", () => {
        const expected = `Basic ${Buffer.from("opencode:secret").toString("base64")}`
        assert.equal(getAuthorizationHeader(), expected)
    })
    if (previous === undefined) delete process.env.OPENCODE_SERVER_USERNAME
    else process.env.OPENCODE_SERVER_USERNAME = previous
})

test("getAuthorizationHeader uses the configured username", () => {
    const previous = process.env.OPENCODE_SERVER_USERNAME
    process.env.OPENCODE_SERVER_USERNAME = "alice"
    withPassword("secret", () => {
        const expected = `Basic ${Buffer.from("alice:secret").toString("base64")}`
        assert.equal(getAuthorizationHeader(), expected)
    })
    if (previous === undefined) delete process.env.OPENCODE_SERVER_USERNAME
    else process.env.OPENCODE_SERVER_USERNAME = previous
})

test("configureClientAuth returns the client unchanged without credentials", () => {
    const client = { _client: { interceptors: { request: { use() {} } } } }
    withPassword(undefined, () => assert.equal(configureClientAuth(client), client))
})

test("configureClientAuth adds auth only when the header is absent", () => {
    const previous = process.env.OPENCODE_SERVER_USERNAME
    delete process.env.OPENCODE_SERVER_USERNAME
    const interceptors: Array<(request: Request) => Request> = []
    const client = {
        _client: {
            interceptors: {
                request: {
                    use(interceptor: (request: Request) => Request) {
                        interceptors.push(interceptor)
                    },
                },
            },
        },
    }

    withPassword("secret", () => {
        assert.equal(configureClientAuth(client), client)
        assert.equal(interceptors.length, 1)
        const authorization = getAuthorizationHeader()!
        const without = new Request("http://localhost/session")
        assert.equal(interceptors[0]!(without).headers.get("Authorization"), authorization)
        const withExisting = new Request("http://localhost/session", {
            headers: { Authorization: "Bearer existing" },
        })
        assert.equal(interceptors[0]!(withExisting).headers.get("Authorization"), "Bearer existing")
    })
    if (previous === undefined) delete process.env.OPENCODE_SERVER_USERNAME
    else process.env.OPENCODE_SERVER_USERNAME = previous
})

test("configureClientAuth falls back to the public client field", () => {
    const interceptors: Array<(request: Request) => Request> = []
    const client = {
        client: {
            interceptors: {
                request: {
                    use(interceptor: (request: Request) => Request) {
                        interceptors.push(interceptor)
                    },
                },
            },
        },
    }
    withPassword("secret", () => {
        assert.equal(configureClientAuth(client), client)
        assert.equal(interceptors.length, 1)
    })
})

test("configureClientAuth tolerates clients without interceptors", () => {
    withPassword("secret", () => {
        const client = {}
        assert.equal(configureClientAuth(client), client)
    })
})
