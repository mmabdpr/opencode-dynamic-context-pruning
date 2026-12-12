import assert from "node:assert/strict"
import test from "node:test"
import {
    compressDisabledByOpencode,
    hasExplicitToolPermission,
    permissionPatternMatches,
    resolveEffectiveCompressPermission,
} from "../lib/host-permissions"

test("wildcard deny disables compress", () => {
    assert.equal(compressDisabledByOpencode({ "*": "deny" }), true)
})

test("later explicit compress allow overrides wildcard deny", () => {
    assert.equal(
        compressDisabledByOpencode({
            "*": "deny",
            compress: "allow",
        }),
        false,
    )
})

test("agent wildcard deny disables compress even when global config allows it", () => {
    assert.equal(
        resolveEffectiveCompressPermission(
            "allow",
            {
                global: { question: "allow" },
                agents: {
                    fast: { "*": "deny", question: "allow" },
                },
            },
            "fast",
        ),
        "deny",
    )
})

test("agent explicit allow overrides global wildcard deny", () => {
    assert.equal(
        resolveEffectiveCompressPermission(
            "allow",
            {
                global: { "*": "deny" },
                agents: {
                    build: { compress: "allow" },
                },
            },
            "build",
        ),
        "allow",
    )
})

test("permission wildcards follow opencode-style matching", () => {
    assert.equal(compressDisabledByOpencode({ "c?mpress": "deny" }), true)
})

test("pattern-specific denies do not disable the whole tool", () => {
    assert.equal(
        compressDisabledByOpencode({
            compress: {
                "/tmp/*": "deny",
            },
        }),
        false,
    )
})

test("compress permission resolution works without Array.findLast", () => {
    const originalFindLast = Array.prototype.findLast

    try {
        delete (Array.prototype as Array<unknown> & { findLast?: unknown }).findLast

        assert.equal(
            compressDisabledByOpencode({
                "*": "deny",
                compress: "allow",
            }),
            false,
        )
    } finally {
        Array.prototype.findLast = originalFindLast
    }
})

test("explicit compress permissions are detected", () => {
    assert.equal(hasExplicitToolPermission({ compress: "ask" }, "compress"), true)
    assert.equal(hasExplicitToolPermission({ "*": "deny" }, "compress"), false)
})

test("explicit permission detection works without Object.hasOwn", () => {
    const originalHasOwn = Object.hasOwn

    try {
        delete (Object as typeof Object & { hasOwn?: unknown }).hasOwn

        assert.equal(hasExplicitToolPermission({ compress: "ask" }, "compress"), true)
        assert.equal(hasExplicitToolPermission({ "*": "deny" }, "compress"), false)
    } finally {
        Object.hasOwn = originalHasOwn
    }
})

test("missing permission config never disables compress", () => {
    assert.equal(compressDisabledByOpencode(undefined), false)
    assert.equal(compressDisabledByOpencode(undefined, { question: "allow" }), false)
})

test("non-action pattern entries are ignored when building rules", () => {
    assert.equal(
        compressDisabledByOpencode({
            compress: {
                "/tmp/*": "maybe" as unknown as "deny",
            },
        }),
        false,
    )
})

test("a permission key ending in a wildcard matches the bare tool name", () => {
    assert.equal(compressDisabledByOpencode({ "compress *": "deny" }), true)
    assert.equal(compressDisabledByOpencode({ "bash *": "deny" }), false)
})

test("base deny always wins without consulting host permissions", () => {
    assert.equal(
        resolveEffectiveCompressPermission("deny", {
            global: { "*": "allow" },
            agents: {},
        }),
        "deny",
    )
})

test("permission resolution without an agent ignores agent config", () => {
    assert.equal(
        resolveEffectiveCompressPermission("ask", {
            global: { "*": "allow" },
            agents: { build: { "*": "deny" } },
        }),
        "ask",
    )
})

test("hasExplicitToolPermission treats an undefined config as no permission", () => {
    assert.equal(hasExplicitToolPermission(undefined, "compress"), false)
})

test("permission patterns are case-sensitive on posix platforms", () => {
    assert.equal(permissionPatternMatches("compress", "COMPRESS", "linux"), false)
    assert.equal(permissionPatternMatches("compress", "compress", "linux"), true)
})

test("permission patterns are case-insensitive on win32 and normalize separators", () => {
    assert.equal(permissionPatternMatches("compress", "COMPRESS", "win32"), true)
    assert.equal(permissionPatternMatches("dir/file", "dir\\file", "linux"), true)
    assert.equal(permissionPatternMatches("dir/file", "dir?file", "linux"), true)
})
