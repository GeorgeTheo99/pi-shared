import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentSession, createCodemodeExtension, createMcpExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, getCurrentTools, InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import askUser from '../extensions/ask-user/index.ts';
import askParent from '../extensions/spawn-subagent/ask-parent.ts';

const server = fileURLToPath(new URL('./fixtures/mcp_echo_server.mjs', import.meta.url));
const MCP_TOOL = 'mcp__fixture__echo_text';

test('real SDK: pi-shared tools coexist with built-in MCP and codemode', { timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'native-mcp-codemode-sdk-'));
  const previous = { agentDir: process.env.PI_CODING_AGENT_DIR };
  let session: any;
  try {
    // The MCP extension reads mcp.json from the process agent directory.
    process.env.PI_CODING_AGENT_DIR = dir;
    writeFileSync(join(dir, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [server, '--with-hidden'], exposure: 'hidden', toolExposure: { echo_text: 'codemode' } } } }));
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [createCodemodeExtension(), createMcpExtension(), askUser, askParent, (pi: any) => {
        pi.registerTool({ name: 'fixture_direct', label: 'fixture_direct', description: 'Local no-op fixture', parameters: Type.Object({}),
          async execute() { return { content: [{ type: 'text', text: 'direct-called' }], details: {} }; } });
      }],
    });
    await loader.reload();
    const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: join(dir, 'models.json'), modelsStorePath: join(dir, 'models-store.json'), allowModelNetwork: false });
    const model = runtime.getModel('openai', 'gpt-4o');
    assert(model);
    await runtime.setRuntimeApiKey('openai', 'local-fixture-not-a-real-key');
    ({ session } = await createAgentSession({ cwd: dir, agentDir: dir, modelRuntime: runtime, model, resourceLoader: loader, settingsManager,
      sessionManager: SessionManager.inMemory(dir) }));
    const errors: any[] = [];
    await session.bindExtensions({ onError: (e: any) => errors.push(e) });

    const seen: string[][] = [];
    const results: Record<string, string> = {};
    session.subscribe((event: any) => {
      if (event.type === 'tool_execution_end') results[event.toolCallId] = event.result.content.map((c: any) => c.text ?? '').join('');
    });
    const script = `const r = await tools.${MCP_TOOL}({ text: "hi" });\nreturn JSON.stringify({ echo: r.content[0].text, askUser: "ask_user" in tools, askParent: "ask_parent" in tools, blockedTool: "mcp__fixture__blocked_tool" in tools, resources: "read_mcp_resource" in tools });`;
    const calls = [
      { id: 'code-1', name: 'codemode', arguments: { code: script } },
    ];
    session.agent.streamFunction = (selected: any, context: any) => {
      seen.push(getCurrentTools(context.messages).map((t: any) => t.name));
      const call = calls[seen.length - 1];
      const message: any = { role: 'assistant', api: selected.api, provider: selected.provider, model: selected.id, timestamp: Date.now(),
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: call ? 'toolUse' : 'stop', content: call ? [{ type: 'toolCall', ...call }] : [{ type: 'text', text: 'done' }] };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: message.stopReason, message }); stream.end();
      return stream;
    };
    await session.prompt('Exercise the native MCP fixture.');

    assert.deepEqual(errors, []);
    assert.equal(seen.length, 2);
    // The MCP server activates codemode; its tool is callable from scripts without being declared.
    assert(seen[0].includes('codemode') && seen[0].includes('ask_user') && seen[0].includes('fixture_direct'));
    assert(!seen[0].includes(MCP_TOOL));
    assert.match(results['code-1'], /"echo":"echo:hi"/);
    // Interactive tools are model-only: declared to the model, never callable from scripts.
    assert.match(results['code-1'], /"askUser":false,"askParent":false/);
    assert.match(results['code-1'], /"blockedTool":false,"resources":false/);
    assert(seen.every(names => !names.includes('mcp__fixture__blocked_tool') && !names.includes('read_mcp_resource')));
  } finally {
    // Shutdown closes the MCP server process; dispose alone leaves it running.
    await session?.extensionRunner.emit({ type: 'session_shutdown', reason: 'exit' });
    session?.dispose();
    if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
