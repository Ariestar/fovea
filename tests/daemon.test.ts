import { test, expect } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTransport } from '../apps/fovea/src/bridge';

async function startupUrl(reader: ReadableStreamDefaultReader<Uint8Array>, timeoutMs = 5000): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (value) text += decoder.decode(value, { stream: true });
          const match = text.match(/ws:\/\/127\.0\.0\.1:\d+\/ws/);
          if (match) return match[0];
          if (done) throw Error(text || "fovead exited before listening");
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(`fovead startup timed out: ${text || "no output"}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Resolve the binary from Cargo, including when the developer shares target directories.
test('client transport authenticates to fovead and forks selected context', async () => {
  let bin = process.env.FOVEAD_BIN;
  if (!bin) {
    const meta = Bun.spawnSync(['cargo', 'metadata', '--no-deps', '--format-version', '1']);
    if (!meta.success) throw Error(meta.stderr.toString());
    bin = join(JSON.parse(meta.stdout.toString()).target_directory, 'debug', process.platform === 'win32' ? 'fovead.exe' : 'fovead');
  }
  const dir = await mkdtemp(join(tmpdir(), 'fovea-rpc-'));
  const token = crypto.randomUUID();
  const config = join(dir, 'config.json');
  let daemon: ReturnType<typeof Bun.spawn> | undefined;
  let transport: ReturnType<typeof createTransport> | undefined;
  try {
    await writeFile(config, JSON.stringify({ dataDir: dir, port: 0, token }), {mode: 0o600});
    const child = Bun.spawn([bin, config], { stderr: 'pipe', stdout: 'ignore' });
    daemon = child;
    const url = await startupUrl(child.stderr.getReader());
    const client = createTransport({url, token});
    transport = client;
    function rpc<T>(method: string, params: object = {}): Promise<T> {
      const id = crypto.randomUUID();
      return new Promise((resolve,reject) => {
        const off = client.subscribe(event => {
          if (event.id !== id) return;
          off();
          if (event.type === 'result') resolve(event.value as T);
          else reject(Error(JSON.stringify(event)));
        });
        client.send({type:'rpc',id,method,params});
      });
    }
    const homes = await rpc<{id:string;isDefault:boolean}[]>('homes.list');
    expect(homes).toHaveLength(1);
    expect(homes[0].isDefault).toBe(true);
    expect(client.protocolVersion).toBe(1);
    expect(client.capabilities).toContain('workspaceGeneration');
    const homeId = homes[0].id;
    const parent = await rpc<{id:string}>('conversations.create',{homeId,title:'原话'});
    const message = await rpc<{id:string}>('messages.add',{homeId,conversationId:parent.id,text:'独立创作'});
    const renamed = await rpc<{id:string;title:string}>('conversations.rename',{homeId,conversationId:parent.id,title:'改名后的原话'});
    expect(renamed.id).toBe(parent.id);
    expect(renamed.title).toBe('改名后的原话');
    const listed = await rpc<{id:string;title:string}[]>('conversations.list',{homeId});
    expect(listed.find((line) => line.id === parent.id)?.title).toBe('改名后的原话');
    const found = await rpc<{conversationId:string;messageId:string;title:string;snippet:string}[]>('conversations.search',{homeId,query:'独立创作'});
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({conversationId:parent.id,messageId:message.id,title:'改名后的原话',snippet:'独立创作'});
    const fork = await rpc<{id:string}>('conversations.create',{homeId,parentId:parent.id,messageIds:[message.id],title:'分支'});
    const forkPage = await rpc<{items:Array<{id:string;role:string;text:string}>}>('messages.list',{homeId,conversationId:fork.id});
    expect(forkPage.items).toEqual([{id:message.id,role:'user',text:'独立创作'}]);
    expect(await rpc('agents.list',{homeId})).toEqual([]);
    const created = await rpc<{id:string}>('agents.create',{homeId,name:'Probe Agent',executable:process.execPath,args:[],projectId:null,model:null,permissionMode:'ask'});
    const probe = await rpc<{ok:boolean;exists:boolean;version:string|null;detail:string|null}>('agents.probe',{homeId,agentId:created.id});
    expect(probe.exists).toBe(true);
    expect(probe.ok).toBe(true);
    expect(probe.detail).toBe(null);
    expect(probe.version).toMatch(/\d+\.\d+/);
    const integrations = await rpc<{agentId:string;adapter:string|null;mcpServers:string[];skills:string[]}>('agents.integrations',{homeId,agentId:created.id});
    expect(integrations).toEqual({agentId:created.id,adapter:null,mcpServers:[],skills:[]});
  } finally {
    transport?.close();
    if (daemon) { daemon.kill(); await daemon.exited; }
    await rm(dir,{recursive:true,force:true});
  }
}, 15000);
