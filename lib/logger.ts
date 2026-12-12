import { writeFile as fsWriteFile, mkdir as fsMkdir } from "fs/promises"
import { join as pathJoin } from "path"
import { existsSync as fsExistsSync } from "fs"
import { homedir as osHomedir } from "os"

type StackFrame = {
    getFileName(): string | null | undefined
}

export interface LoggerDependencies {
    env?: NodeJS.ProcessEnv
    homedir?: () => string
    existsSync?: (path: string) => boolean
    mkdir?: (path: string, options: { recursive: true }) => Promise<unknown>
    writeFile?: (path: string, data: string, options?: { flag: string }) => Promise<unknown>
    now?: () => Date
    captureStack?: () => StackFrame[]
}

function defaultCaptureStack(): StackFrame[] {
    const originalPrepareStackTrace = Error.prepareStackTrace
    const err = new Error()
    Error.prepareStackTrace = (_, stack) => stack
    const stack = err.stack as unknown as NodeJS.CallSite[]
    Error.prepareStackTrace = originalPrepareStackTrace
    return stack
}

export class Logger {
    private logDir: string
    private env: NodeJS.ProcessEnv
    private homedir: () => string
    private existsSync: (path: string) => boolean
    private mkdir: (path: string, options: { recursive: true }) => Promise<unknown>
    private writeFile: (path: string, data: string, options?: { flag: string }) => Promise<unknown>
    private now: () => Date
    private captureStack: () => StackFrame[]
    public enabled: boolean

    constructor(enabled: boolean, dependencies: LoggerDependencies = {}) {
        this.enabled = enabled
        this.env = dependencies.env ?? process.env
        this.homedir = dependencies.homedir ?? osHomedir
        this.existsSync = dependencies.existsSync ?? fsExistsSync
        this.mkdir = dependencies.mkdir ?? fsMkdir
        this.writeFile = dependencies.writeFile ?? fsWriteFile
        this.now = dependencies.now ?? (() => new Date())
        this.captureStack = dependencies.captureStack ?? defaultCaptureStack
        const configHome = this.env.XDG_CONFIG_HOME || pathJoin(this.homedir(), ".config")
        this.logDir = pathJoin(configHome, "opencode", "logs", "dcp")
    }

    private async ensureLogDir() {
        if (!this.existsSync(this.logDir)) {
            await this.mkdir(this.logDir, { recursive: true })
        }
    }

    private formatData(data?: any): string {
        if (!data) return ""

        const parts: string[] = []
        for (const [key, value] of Object.entries(data)) {
            if (value === undefined || value === null) continue

            // Format arrays compactly
            if (Array.isArray(value)) {
                if (value.length === 0) continue
                parts.push(
                    `${key}=[${value.slice(0, 3).join(",")}${value.length > 3 ? `...+${value.length - 3}` : ""}]`,
                )
            } else if (typeof value === "object") {
                const str = JSON.stringify(value)
                if (str.length < 50) {
                    parts.push(`${key}=${str}`)
                }
            } else {
                parts.push(`${key}=${value}`)
            }
        }
        return parts.join(" ")
    }

    private getCallerFile(skipFrames: number = 3): string {
        try {
            const stack = this.captureStack()

            // Skip specified number of frames to get to actual caller
            for (let i = skipFrames; i < stack.length; i++) {
                const filename = stack[i]?.getFileName()
                if (!filename || filename.includes("/logger.")) continue
                // Extract just the filename without path and extension
                const match = filename.match(/([^/\\]+)\.[tj]s$/)
                return match ? match[1]! : filename
            }
            return "unknown"
        } catch {
            return "unknown"
        }
    }

    private async write(level: string, component: string, message: string, data?: any) {
        if (!this.enabled) return

        try {
            await this.ensureLogDir()

            const timestamp = this.now().toISOString()
            const dataStr = this.formatData(data)

            const logLine = `${timestamp} ${level.padEnd(5)} ${component}: ${message}${dataStr ? " | " + dataStr : ""}\n`

            const dailyLogDir = pathJoin(this.logDir, "daily")
            if (!this.existsSync(dailyLogDir)) {
                await this.mkdir(dailyLogDir, { recursive: true })
            }

            const logFile = pathJoin(dailyLogDir, `${this.now().toISOString().split("T")[0]}.log`)
            await this.writeFile(logFile, logLine, { flag: "a" })
        } catch (error) {}
    }

    info(message: string, data?: any) {
        const component = this.getCallerFile(2)
        return this.write("INFO", component, message, data)
    }

    debug(message: string, data?: any) {
        const component = this.getCallerFile(2)
        return this.write("DEBUG", component, message, data)
    }

    warn(message: string, data?: any) {
        const component = this.getCallerFile(2)
        return this.write("WARN", component, message, data)
    }

    error(message: string, data?: any) {
        const component = this.getCallerFile(2)
        return this.write("ERROR", component, message, data)
    }

    /**
     * Strips unnecessary metadata from messages for cleaner debug logs.
     *
     * Removed:
     * - All IDs (id, sessionID, messageID, parentID)
     * - summary, path, cost, model, agent, mode, finish, providerID, modelID
     * - step-start and step-finish parts entirely
     * - snapshot fields
     * - ignored text parts
     *
     * Kept:
     * - role, time (created only), tokens (input, output, reasoning, cache)
     * - text, reasoning, tool parts with content
     * - tool calls with: tool, callID, input, output, metadata
     */
    private minimizeForDebug(messages: any[]): any[] {
        return messages.map((msg) => {
            const minimized: any = {
                role: msg.info?.role,
            }

            if (msg.info?.time?.created) {
                minimized.time = msg.info.time.created
            }

            if (msg.info?.tokens) {
                minimized.tokens = {
                    input: msg.info.tokens.input,
                    output: msg.info.tokens.output,
                    reasoning: msg.info.tokens.reasoning,
                    cache: msg.info.tokens.cache,
                }
            }

            if (msg.parts) {
                minimized.parts = msg.parts
                    .map((part: any) => {
                        if (part.type === "step-start" || part.type === "step-finish") {
                            return null
                        }

                        if (part.type === "text") {
                            if (part.ignored) return null
                            const textPart: any = { type: "text", text: part.text }
                            if (part.metadata) textPart.metadata = part.metadata
                            return textPart
                        }

                        if (part.type === "reasoning") {
                            const reasoningPart: any = { type: "reasoning", text: part.text }
                            if (part.metadata) reasoningPart.metadata = part.metadata
                            return reasoningPart
                        }

                        if (part.type === "tool") {
                            const toolPart: any = {
                                type: "tool",
                                tool: part.tool,
                                callID: part.callID,
                            }

                            if (part.state?.status) {
                                toolPart.status = part.state.status
                            }
                            if (part.state?.input) {
                                toolPart.input = part.state.input
                            }
                            if (part.state?.output) {
                                toolPart.output = part.state.output
                            }
                            if (part.state?.error) {
                                toolPart.error = part.state.error
                            }
                            if (part.metadata) {
                                toolPart.metadata = part.metadata
                            }
                            if (part.state?.metadata) {
                                toolPart.metadata = {
                                    ...(toolPart.metadata || {}),
                                    ...part.state.metadata,
                                }
                            }
                            if (part.state?.title) {
                                toolPart.title = part.state.title
                            }

                            return toolPart
                        }

                        return null
                    })
                    .filter(Boolean)
            }

            return minimized
        })
    }

    async saveContext(sessionId: string, messages: any[]) {
        if (!this.enabled) return

        try {
            const contextDir = pathJoin(this.logDir, "context", sessionId)
            if (!this.existsSync(contextDir)) {
                await this.mkdir(contextDir, { recursive: true })
            }

            const minimized = this.minimizeForDebug(messages).filter(
                (msg) => msg.parts && msg.parts.length > 0,
            )
            const timestamp = this.now().toISOString().replace(/[:.]/g, "-")
            const contextFile = pathJoin(contextDir, `${timestamp}.json`)
            await this.writeFile(contextFile, JSON.stringify(minimized, null, 2))
        } catch (error) {}
    }
}
