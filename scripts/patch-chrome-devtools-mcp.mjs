#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const candidates = [
  resolve(repositoryRoot, "node_modules/chrome-devtools-mcp"),
  resolve(repositoryRoot, "apps/desktop/node_modules/chrome-devtools-mcp"),
];
const packageRoot = candidates.find((candidate) => existsSync(resolve(candidate, "package.json")));
if (!packageRoot) throw new Error("chrome-devtools-mcp is not installed.");

const packageJson = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8"));
if (packageJson.version !== "1.7.0") {
  throw new Error(`Unsupported chrome-devtools-mcp version ${packageJson.version}; review CoilCoil compatibility patches first.`);
}

function patchFile(relativePath, replacements) {
  const path = resolve(packageRoot, relativePath);
  let source = readFileSync(path, "utf8");
  let changed = false;
  for (const { before, after, marker } of replacements) {
    if (source.includes(marker ?? after)) continue;
    const first = source.indexOf(before);
    const last = source.lastIndexOf(before);
    if (first < 0 || first !== last) {
      throw new Error(`Expected exactly one compatibility patch site in ${relativePath}.`);
    }
    source = source.slice(0, first) + after + source.slice(first + before.length);
    changed = true;
  }
  if (changed) writeFileSync(path, source);
  return changed;
}

const changedFiles = [];
const interceptionToolSource = resolve(repositoryRoot, "scripts/chrome-devtools-mcp/intercept-network-request.js");
const interceptionToolDestination = resolve(packageRoot, "build/src/tools/intercept-network-request.js");
const interceptionToolContents = readFileSync(interceptionToolSource, "utf8");
if (!existsSync(interceptionToolDestination) || readFileSync(interceptionToolDestination, "utf8") !== interceptionToolContents) {
  writeFileSync(interceptionToolDestination, interceptionToolContents);
  changedFiles.push("tools/intercept-network-request.js");
}

if (patchFile("build/src/tools/tools.js", [
  {
    before: `import * as networkTools from './network.js';`,
    after: `import * as networkTools from './network.js';\nimport * as networkInterceptionTools from './intercept-network-request.js';`,
    marker: `import * as networkInterceptionTools from './intercept-network-request.js';`,
  },
  {
    before: `            ...Object.values(networkTools),`,
    after: `            ...Object.values(networkTools),\n            ...Object.values(networkInterceptionTools),`,
    marker: `            ...Object.values(networkInterceptionTools),`,
  },
])) changedFiles.push("tools/tools.js");

if (patchFile("build/src/ToolHandler.js", [
  {
    before: `            const targetPage = page ?? context.getSelectedMcpPage();`,
    after: `            // COILCOIL: discovery tools must survive a stale selected page.\n            let targetPage = page;\n            if (!targetPage) {\n                try {\n                    targetPage = context.getSelectedMcpPage();\n                }\n                catch {\n                    // response.handle() refreshes the page list and selects a live fallback.\n                }\n            }`,
    marker: "COILCOIL: discovery tools must survive a stale selected page.",
  },
  {
    before: `            let errorText = err && 'message' in err ? err.message : String(err);\n            if ('cause' in err && err.cause) {\n                errorText += \`\\nCause: \${err.cause.message}\`;\n            }`,
    after: `            let errorText = err && 'message' in err ? err.message : String(err);\n            if ('cause' in err && err.cause) {\n                errorText += \`\\nCause: \${err.cause.message}\`;\n            }\n            // COILCOIL: protocolTimeout stall hint — ask Agent to close frozen tabs.\n            if (/protocolTimeout/i.test(errorText) && !errorText.includes('CLOSE_FROZEN_TAB')) {\n                errorText += '\\n[CoilCoil:CLOSE_FROZEN_TAB] This tab\\'s main thread appears unresponsive. Close this frozen tab (close / devtools.close_page) before opening a new one so stalled pages do not accumulate in the background.';\n            }`,
    marker: "COILCOIL: protocolTimeout stall hint",
  },
])) changedFiles.push("ToolHandler.js");

// COILCOIL: keep Debugger.enable / Profiler.enable off until console details
// actually need source-map symbolization. Eagerly starting DevTools Universe
// attaches DebuggerModel to every tab, which degrades V8 and can trigger
// debugger-detection loops (100% CPU + protocolTimeout) on some websites.
if (patchFile("build/src/McpPage.js", [
  {
    before: `    #devtoolsUniverse;`,
    after: `    #devtoolsUniverse;\n    #devtoolsUniverseInit;\n    #disposed = false;`,
    marker: `#devtoolsUniverseInit;`,
  },
  {
    before: `    async init() {\n        await Promise.allSettled([\n            this.#initDevToolsUniverseNoThrow(),\n            this.#initFocusEmulationNoThrow(),\n        ]);\n    }`,
    after: `    async init() {\n        // COILCOIL: lazy DevTools universe — keep Debugger.enable off during normal browsing.\n        await Promise.allSettled([\n            this.#initFocusEmulationNoThrow(),\n        ]);\n    }`,
    marker: "COILCOIL: lazy DevTools universe",
  },
  {
    before: `    async #initDevToolsUniverseNoThrow() {\n        if (this.#devtoolsUniverse) {\n            return undefined;\n        }\n        try {\n            const session = await this.pptrPage.createCDPSession();\n            this.#devtoolsUniverse = await createTargetUniverse(session);\n        }\n        catch (e) {\n            logger?.('Failed to initialize DevTools universe', e);\n        }\n    }\n    get devtoolsUniverse() {\n        return this.#devtoolsUniverse;\n    }`,
    after: `    async #initDevToolsUniverseNoThrow() {\n        if (this.#devtoolsUniverse || this.#disposed) {\n            return undefined;\n        }\n        let session;\n        try {\n            session = await this.pptrPage.createCDPSession();\n            if (this.#disposed) {\n                void session.detach().catch(() => undefined);\n                return undefined;\n            }\n            const universe = await createTargetUniverse(session);\n            if (this.#disposed) {\n                universe.universe.dispose();\n                void universe.session.detach().catch(() => undefined);\n                return undefined;\n            }\n            if (this.emulationSettings?.cpuThrottlingRate) {\n                await universe.session.send('Emulation.setCPUThrottlingRate', {\n                    rate: this.emulationSettings.cpuThrottlingRate,\n                });\n            }\n            this.#devtoolsUniverse = universe;\n        }\n        catch (e) {\n            if (session) {\n                void session.detach().catch(() => undefined);\n            }\n            logger?.('Failed to initialize DevTools universe', e);\n        }\n    }\n    async ensureDevToolsUniverse() {\n        if (this.#devtoolsUniverse || this.#disposed) {\n            return this.#devtoolsUniverse;\n        }\n        if (!this.#devtoolsUniverseInit) {\n            this.#devtoolsUniverseInit = this.#initDevToolsUniverseNoThrow().finally(() => {\n                this.#devtoolsUniverseInit = undefined;\n            });\n        }\n        await this.#devtoolsUniverseInit;\n        return this.#devtoolsUniverse;\n    }\n    get devtoolsUniverse() {\n        return this.#devtoolsUniverse;\n    }`,
    marker: `async ensureDevToolsUniverse()`,
  },
  {
    before: `    dispose() {\n        this.pptrPage.off('dialog', this.#dialogHandler);`,
    after: `    dispose() {\n        this.#disposed = true;\n        this.pptrPage.off('dialog', this.#dialogHandler);`,
    marker: `this.#disposed = true;`,
  },
])) changedFiles.push("McpPage.js");

// Chromium normally quits when its last window closes. CoilCoil owns each
// offscreen window independently, and can safely go back to zero targets.
// Ownership comes from the scoped CDP bridge, never from page content or URL.
if (patchFile("build/src/McpContext.js", [{
  before: `    async closePage(pageId) {
        if (this.#mcpPages.size === 1) {
            throw new Error(CLOSE_PAGE_ERROR);
        }
        const page = this.getPageById(pageId);`,
  after: `    async closePage(pageId, agentOnly = false) {
        const page = this.getPageById(pageId);
        const agentPage = page.pptrPage.target()._getTargetInfo?.()?.coilcoilOwner === 'agent';
        if (agentOnly && !agentPage) {
            throw new Error('Only an Agent-created tab can be closed with this action.');
        }
        if (this.#mcpPages.size === 1 && !agentPage) {
            throw new Error(CLOSE_PAGE_ERROR);
        }`,
}])) changedFiles.push("McpContext.js");

if (patchFile("build/src/tools/pages.js", [
  {
    before: "Closes the page by its index. The last open page cannot be closed.",
    after: "Close a page by its ID. Only an Agent-created page can be closed as the last page.",
  },
  {
    before: "            .describe('The ID of the page to close. Call list_pages to list pages.'),",
    after: "            .describe('The ID of the page to close. Call list_pages to list pages.'),\n        agentOnly: zod.boolean().optional().describe('Require an Agent-created page.'),",
    marker: "agentOnly: zod.boolean()",
  },
  {
    before: `        try {
            await context.closePage(request.params.pageId);
        }
        catch (err) {
            if (err.message === CLOSE_PAGE_ERROR) {
                response.appendResponseLine(err.message);
            }
            else {
                throw err;
            }
        }`,
    after: `        await context.closePage(request.params.pageId, request.params.agentOnly);`,
  },
  {
    before: `                            catch (error) {\n                                response.appendResponseLine(\`Unable to navigate in the selected page: \${error.message}.\`);\n                            }`,
    after: `                            catch (error) {\n                                throw new Error(\`NAVIGATION_FAILED: Unable to navigate in the selected page: \${error.message}.\`, { cause: error });\n                            }`,
  },
  {
    before: `                            catch (error) {\n                                response.appendResponseLine(\`Unable to navigate back in the selected page: \${error.message}.\`);\n                            }`,
    after: `                            catch (error) {\n                                throw new Error(\`NAVIGATION_FAILED: Unable to navigate back in the selected page: \${error.message}.\`, { cause: error });\n                            }`,
  },
  {
    before: `                            catch (error) {\n                                response.appendResponseLine(\`Unable to navigate forward in the selected page: \${error.message}.\`);\n                            }`,
    after: `                            catch (error) {\n                                throw new Error(\`NAVIGATION_FAILED: Unable to navigate forward in the selected page: \${error.message}.\`, { cause: error });\n                            }`,
  },
  {
    before: `                            catch (error) {\n                                response.appendResponseLine(\`Unable to reload the selected page: \${error.message}.\`);\n                            }`,
    after: `                            catch (error) {\n                                throw new Error(\`PAGE_RELOAD_FAILED: Unable to reload the selected page: \${error.message}.\`, { cause: error });\n                            }`,
  },
])) changedFiles.push("tools/pages.js");

if (patchFile("build/src/tools/snapshot.js", [
  {
    before: `        text: zod\n            .array(zod.string())\n            .min(1)\n            .describe('Non-empty list of texts. Resolves when any value appears on the page.'),`,
    after: `        text: zod\n            .union([zod.string(), zod.array(zod.string()).min(1)])\n            .transform(value => typeof value === 'string' ? [value] : value)\n            .describe('Text or non-empty list of texts. Resolves when any value appears on the page.'),`,
  },
  {
    // COILCOIL: wait_for 超时不再吞错：报错带上等了什么、等了多久，模型不用盲猜下一步。
    before: `        await page.waitForTextOnPage(request.params.text, request.params.timeout);`,
    after: `        try {\n            await page.waitForTextOnPage(request.params.text, request.params.timeout);\n        }\n        catch (error) {\n            throw new Error(\`WAIT_FOR_TIMEOUT: waited for \${JSON.stringify(request.params.text)} but it did not appear\${request.params.timeout ? \` within \${request.params.timeout}ms\` : ''}. Take a fresh snapshot to see what the page shows now.\`, { cause: error });\n        } // COILCOIL: wait_for`,
    marker: "COILCOIL: wait_for",
  },
])) changedFiles.push("tools/snapshot.js");

if (patchFile("build/src/tools/network.js", [
  {
    before: `.describe('The reqid of the network request. If omitted returns the currently selected request in the DevTools Network panel.'),`,
    after: `.describe('The reqid of the network request. If omitted, returns the DevTools-selected request or the most recent request.'),`,
  },
  {
    before: `        if (request.params.reqid) {`,
    after: `        if (request.params.reqid !== undefined) {`,
  },
  {
    before: `            const reqid = data?.cdpRequestId\n                ? request.page.resolveCdpRequestId(data.cdpRequestId)\n                : undefined;`,
    after: `            const selectedReqid = data?.cdpRequestId\n                ? request.page.resolveCdpRequestId(data.cdpRequestId)\n                : undefined;\n            const latestRequest = request.page.getNetworkRequests(false).at(-1);\n            const reqid = selectedReqid ?? (latestRequest\n                ? request.page.networkCollector.getIdForResource(latestRequest)\n                : undefined);`,
  },
  {
    before: `                response.appendResponseLine(\`Nothing is currently selected in the DevTools Network panel.\`);`,
    after: `                throw new Error('NO_NETWORK_REQUEST: No network request has been recorded for the selected page.');`,
  },
])) changedFiles.push("tools/network.js");

if (patchFile("build/src/tools/performance.js", [
  {
    before: `        if (!context.isRunningPerformanceTrace()) {\n            return;\n        }`,
    after: `        if (!context.isRunningPerformanceTrace()) {\n            throw new Error('NO_ACTIVE_TRACE: No performance trace is currently being recorded.');\n        }`,
  },
  {
    before: `        if (!lastRecording) {\n            response.appendResponseLine('No recorded traces found. Record a performance trace so you have Insights to analyze.');\n            return;\n        }\n        response.attachTraceInsight(lastRecording, request.params.insightSetId, request.params.insightName);`,
    after: `        if (!lastRecording) {\n            throw new Error('NO_RECORDED_TRACE: Record a performance trace before analyzing an insight.');\n        }\n        const insightSet = lastRecording.insights?.get(request.params.insightSetId);\n        if (!insightSet) {\n            throw new Error(\`INSIGHT_SET_NOT_FOUND: No performance insight set named \${request.params.insightSetId}.\`);\n        }\n        if (!Object.prototype.hasOwnProperty.call(insightSet.model, request.params.insightName)) {\n            throw new Error(\`INSIGHT_NOT_FOUND: No \${request.params.insightName} insight exists in set \${request.params.insightSetId}.\`);\n        }\n        response.attachTraceInsight(lastRecording, request.params.insightSetId, request.params.insightName);`,
  },
])) changedFiles.push("tools/performance.js");

if (patchFile("build/src/McpResponse.js", [
  {
    before: `            for (const insightSet of data.traceSummary.insights?.values() ?? []) {\n                for (const [insightName, model] of Object.entries(insightSet.model)) {\n                    structuredContent.traceInsights.push({\n                        insightName,`,
    after: `            for (const [insightSetId, insightSet] of data.traceSummary.insights?.entries() ?? []) {\n                for (const [insightName, model] of Object.entries(insightSet.model)) {\n                    structuredContent.traceInsights.push({\n                        insightSetId,\n                        insightName,`,
  },
  {
    before: `            const consoleMessage = message;\n            return await ConsoleFormatter.from(consoleMessage, {\n                id: consoleMessageStableId,\n                fetchDetailedData: true,\n                devTools: this.#page.devtoolsUniverse,\n            });`,
    after: `            const consoleMessage = message;\n            // COILCOIL: lazily initialize DevTools universe only when inspecting detailed console messages.\n            const devTools = await this.#page.ensureDevToolsUniverse();\n            return await ConsoleFormatter.from(consoleMessage, {\n                id: consoleMessageStableId,\n                fetchDetailedData: true,\n                devTools,\n            });`,
    marker: "COILCOIL: lazily initialize DevTools universe",
  },
  {
    before: `            errorMessage: this.#error?.message,`,
    after: `            // COILCOIL: protocolTimeout stall hint — ask Agent to close frozen tabs.\n            errorMessage: this.#error?.message && /protocolTimeout/i.test(this.#error.message) && !this.#error.message.includes('CLOSE_FROZEN_TAB')\n                ? \`\${this.#error.message}\\n[CoilCoil:CLOSE_FROZEN_TAB] This tab's main thread appears unresponsive. Close this frozen tab (close / devtools.close_page) before opening a new one so stalled pages do not accumulate in the background.\`\n                : this.#error?.message,`,
    marker: "COILCOIL: protocolTimeout stall hint",
  },
])) changedFiles.push("McpResponse.js");

/**
 * `pageId` is a choice, not a toll gate.
 *
 * CoilCoil runs the server with `--experimentalPageIdRouting`, which prepends a
 * `pageId` to every page-scoped tool. Upstream declares it required, so the Agent
 * — which has no way of knowing a page list exists before it has called a tool —
 * gets `Invalid arguments: Required at pageId` on its first `take_snapshot`,
 * `click` or `navigate_page` and has to discover the argument by failing.
 * `ToolHandler` already falls back to the selected page when `pageId` is absent,
 * so the requirement never bought anything: only the schema stood in the way.
 */
if (patchFile("build/src/tools/ToolDefinition.js", [{
  before: `    pageId: zod.number().describe('Targets a specific page by ID.'),`,
  after: `    // COILCOIL: omitting pageId targets the selected page, as the handler already does.\n    pageId: zod\n        .number()\n        .optional()\n        .describe('Targets a specific page by its numeric id from list_pages. Omit to act on the currently selected page.'),`,
  marker: "COILCOIL: omitting pageId targets the selected page",
}])) changedFiles.push("tools/ToolDefinition.js");

if (patchFile("build/src/tools/lighthouse.js", [{
  before: `                url: lhr.mainDocumentUrl,`,
  after: `                url: lhr.mainDocumentUrl ?? lhr.finalDisplayedUrl ?? page.pptrPage.url(),`,
}])) changedFiles.push("tools/lighthouse.js");

// ToolDefinition.js makes pageId optional, but evaluate_script looks the page up
// again on its own and never falls back: with page-id routing on, omitting pageId
// (as the schema invites) ends in "No page found" on every call.
if (patchFile("build/src/tools/script.js", [{
  before: `                const mcpPage = cliArgs?.experimentalPageIdRouting\n                    ? context.getPageById(request.params.pageId)`,
  after: `                // COILCOIL: an omitted pageId means the selected page, like every other tool.\n                const mcpPage = cliArgs?.experimentalPageIdRouting && request.params.pageId !== undefined\n                    ? context.getPageById(request.params.pageId)`,
  marker: "COILCOIL: an omitted pageId means the selected page",
}])) changedFiles.push("tools/script.js");

process.stdout.write(changedFiles.length
  ? `Patched chrome-devtools-mcp 1.7.0: ${changedFiles.join(", ")}\n`
  : "chrome-devtools-mcp 1.7.0 compatibility patches already applied.\n");
