function normalize(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(normalize)
    if (value !== null && typeof value === "object") {
        const source = value as Record<string, unknown>
        const sorted: Record<string, unknown> = {}
        for (const key of Object.keys(source).sort()) {
            const next = source[key]
            if (next !== undefined) sorted[key] = normalize(next)
        }
        return sorted
    }
    return value
}

export function canonicalJson(value: unknown): string {
    return JSON.stringify(normalize(value)) ?? "null"
}

export function cloneJson<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
}
