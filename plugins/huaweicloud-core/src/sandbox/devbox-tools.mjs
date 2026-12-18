import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import {
  closeSession,
  deployNginx,
  execOneShot,
  execWithSession,
  getCurrentWorkspaceId,
  setWorkspaceId,
} from './session-manager.mjs';
import { validatePoolType } from './sandbox-pool.mjs';
import {
  connectSandbox,
  createSandbox,
  deleteSandbox,
  getGatewayUrl,
  listSandboxes,
  pauseSandbox,
  sandboxPortUrl,
  writeFileBase64,
  writeFileText,
} from './devbox-api.mjs';

const MAX_GATEWAY_BODY_BYTES = 32 * 1024 * 1024;
const BASE64_OVERHEAD_LIMIT = Math.floor(MAX_GATEWAY_BODY_BYTES / 4) * 3;

export function isDevboxBackend() {
  return String(process.env.HW_SANDBOX_BACKEND || '').toLowerCase() === 'devbox';
}

function assertLocalPath(localPath, kind) {
  if (!localPath) throw new Error(`local ${kind} path is required.`);
  let stat;
  try {
    stat = statSync(localPath);
  } catch {
    throw new Error(`local ${kind} not found: ${localPath}`);
  }
  if (kind === 'file' && !stat.isFile()) {
    throw new Error(`local file is not a file: ${localPath}`);
  }
  if (kind === 'directory' && !stat.isDirectory()) {
    throw new Error(`local directory is not a directory: ${localPath}`);
  }
}

function workspaceId(args) {
  const id = args.workspace_id || getCurrentWorkspaceId();
  if (!id) {
    throw new Error(
      'workspace_id is required. No DevBox sandbox connected — call huaweicloud_sandbox_connect first.',
    );
  }
  return id;
}

function devboxResult(extra = {}) {
  return { backend: 'devbox', ...extra };
}

const STATIC_SERVER_SCRIPT = String.raw`import http.server
import os
import socketserver
import sys

root = sys.argv[1] if len(sys.argv) > 1 else "."
port = int(sys.argv[2]) if len(sys.argv) > 2 else 8080
os.chdir(root)


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        path = self.translate_path(self.path)
        if os.path.isdir(path):
            path = os.path.join(path, "index.html")
        if not os.path.exists(path):
            self.path = "/index.html"
        return super().do_GET()

    def log_message(self, *args):
        pass


class Server(socketserver.TCPServer):
    allow_reuse_address = True


with Server(("0.0.0.0", port), Handler) as httpd:
    httpd.serve_forever()
`;

async function probeHttp(id, port) {
  const script = `python3 -c "import urllib.request; o=urllib.request.build_opener(urllib.request.ProxyHandler({})); print(o.open('http://127.0.0.1:${port}/', timeout=2).status)" 2>/dev/null || echo 0`;
  const result = await execOneShot(id, script, 'root', 10000);
  return (String(result.stdout || '').trim().match(/\d{3}/) || [])[0] || '0';
}

async function findFreePort(id, basePort) {
  for (let offset = 0; offset < 10; offset += 1) {
    const candidate = basePort + offset;
    const result = await execOneShot(
      id,
      `ss -tlnp 2>/dev/null | grep -q ":${candidate} " && echo IN_USE || echo FREE`,
      'root',
      10000,
    );
    if (!String(result.stdout || '').includes('IN_USE')) return candidate;
  }
  throw new Error(`no free port from ${basePort} to ${basePort + 9}`);
}

async function serveStaticDevbox(id, { root, port, timeoutMs = 60000 }) {
  await writeFileText(id, '/tmp/devkit_static_server.py', STATIC_SERVER_SCRIPT);
  const actualPort = await findFreePort(id, port);
  const start = await execOneShot(
    id,
    `nohup python3 /tmp/devkit_static_server.py "${root}" ${actualPort} >/tmp/devkit-static.log 2>&1 & echo started`,
    'root',
    timeoutMs,
  );
  if (start.exitCode !== 0) {
    throw new Error(`static server failed to start: ${start.stdout || start.stderr || ''}`);
  }
  let code = '0';
  for (let attempt = 0; attempt < 20; attempt += 1) {
    code = await probeHttp(id, actualPort);
    if (code === '200' || code === '304') break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (code !== '200' && code !== '304') {
    throw new Error(`static server is not ready on port ${actualPort} (HTTP ${code})`);
  }
  return {
    port: actualPort,
    root,
    publicUrl: await sandboxPortUrl(id, actualPort),
  };
}

async function ensureSandbox(poolType) {
  const live = (await listSandboxes()).find(
    (sandbox) => sandbox.state === 'running' || sandbox.state === 'paused',
  );
  if (live) {
    if (live.state === 'paused') {
      const resumed = await connectSandbox(live.sandboxId);
      setWorkspaceId(resumed.sandboxId);
      return { sandbox: resumed, reused: true };
    }
    setWorkspaceId(live.sandboxId);
    return { sandbox: live, reused: true };
  }

  const timeout =
    poolType === 'persistent'
      ? Number(process.env.HW_SANDBOX_DEVBOX_PERSISTENT_TIMEOUT || 86400)
      : Number(process.env.HW_SANDBOX_DEVBOX_TIMEOUT || 3600);
  const lifecycle =
    poolType === 'persistent'
      ? { onTimeout: 'pause', autoResume: true }
      : undefined;
  const created = await createSandbox({
    template: process.env.HW_SANDBOX_DEVBOX_TEMPLATE || 'default',
    timeout,
    metadata: { purpose: 'devkit' },
    ...(lifecycle === undefined ? {} : { lifecycle }),
  });
  setWorkspaceId(created.sandboxId);
  return { sandbox: created, reused: false };
}

export async function callDevboxSandboxTool(name, args = {}) {
  switch (name) {
    case 'huaweicloud_sandbox_check_user':
      return devboxResult({
        ok: true,
        realnameVerified: true,
        agreementSigned: true,
        notApplicable: true,
        message: 'DevBox 沙箱不需要华为云实名/协议门禁。',
      });
    case 'huaweicloud_sandbox_sign_agreement':
      return devboxResult({
        ok: true,
        signed: 0,
        notApplicable: true,
        message: 'DevBox 沙箱不需要签署 DevStation 协议。',
      });
    case 'huaweicloud_sandbox_connect': {
      if (args.template_id !== undefined && String(args.template_id).trim() !== '') {
        return {
          ok: false,
          code: 'DEVBOX_TEMPLATE_NOT_SUPPORTED',
          message: 'DevBox 后端不支持显式 template_id；请使用 pool_type。',
        };
      }
      let poolType;
      try {
        poolType = validatePoolType(args.pool_type) || 'ephemeral';
      } catch (error) {
        return { ok: false, code: 'DEVBOX_INVALID_POOL_TYPE', message: error.message };
      }
      const { sandbox, reused } = await ensureSandbox(poolType);
      return devboxResult({
        ok: true,
        session_id: sandbox.sandboxId,
        dev_stage_id: sandbox.sandboxId,
        connection_id: 'devbox',
        connection_address: getGatewayUrl(),
        status: 'connected',
        expiresAt: sandbox.endAt,
        pool_type: poolType,
        started: reused,
        reused,
        sandbox,
      });
    }
    case 'huaweicloud_sandbox_close_session': {
      const id = args.workspace_id || getCurrentWorkspaceId();
      if (!id) return 'not_connected';
      const closed = await closeSession(id, args.username || 'root');
      return closed ? 'ok' : 'not_connected';
    }
    case 'huaweicloud_sandbox_exec_with_session':
    case 'huaweicloud_sandbox_exec_one_shot': {
      const id = workspaceId(args);
      const timeoutMs = args.timeout_ms || 120000;
      const result =
        name === 'huaweicloud_sandbox_exec_with_session'
          ? await execWithSession(id, args.command, args.username || 'root', timeoutMs)
          : await execOneShot(id, args.command, args.username || 'root', timeoutMs);
      return devboxResult({
        stdout: result.stdout || '',
        exitCode: result.exitCode ?? 0,
        ...(result.stderr ? { stderr: result.stderr } : {}),
        sessionState: 'stateless',
      });
    }
    case 'huaweicloud_sandbox_upload_file': {
      if (!args.local_path || !args.remote_path) {
        throw new Error('local_path and remote_path are required.');
      }
      assertLocalPath(args.local_path, 'file');
      const id = workspaceId(args);
      const content = readFileSync(args.local_path);
      if (content.length > BASE64_OVERHEAD_LIMIT) {
        throw new Error(
          `sandbox upload: file is too large for the P1 gateway (${content.length} bytes)`,
        );
      }
      const parent = dirname(args.remote_path);
      await execWithSession(id, `mkdir -p "${parent}"`, 'root', 30000);
      await writeFileBase64(id, args.remote_path, content.toString('base64'));
      return devboxResult({
        ok: true,
        localPath: args.local_path,
        remotePath: args.remote_path,
        bytes: content.length,
      });
    }
    case 'huaweicloud_sandbox_upload_project': {
      if (!args.local_dir) throw new Error('local_dir is required.');
      assertLocalPath(args.local_dir, 'directory');
      const id = workspaceId(args);
      const projectName = basename(args.local_dir);
      const parent = dirname(args.local_dir);
      const archiveDir = mkdtempSync(join(tmpdir(), 'devbox-upload-'));
      const archivePath = join(archiveDir, `${projectName}.tar.gz`);
      try {
        const excludes = [
          '.git',
          'node_modules',
          '__pycache__',
          '.venv',
          ...(Array.isArray(args.exclude) ? args.exclude : []),
        ];
        const tarArgs = ['-czf', archivePath];
        for (const exclude of excludes) tarArgs.push(`--exclude=${exclude}`);
        tarArgs.push('-C', parent, projectName);
        execFileSync('tar', tarArgs, { stdio: 'pipe' });
        const size = statSync(archivePath).size;
        if (size > BASE64_OVERHEAD_LIMIT) {
          throw new Error(
            `sandbox upload project: archive is too large for the P1 gateway (${size} bytes)`,
          );
        }
        const remoteParent = args.remote_dir || '/workspace';
        const remoteArchive = `/tmp/${projectName}-${Date.now()}.tar.gz`;
        await writeFileBase64(id, remoteArchive, readFileSync(archivePath).toString('base64'));
        if (args.extract === false) {
          return devboxResult({
            ok: true,
            localDir: args.local_dir,
            remoteArchive,
            bytes: size,
            extracted: false,
          });
        }
        const extract = await execWithSession(
          id,
          `mkdir -p "${remoteParent}" && tar -xzf "${remoteArchive}" -C "${remoteParent}" && rm -f "${remoteArchive}"`,
          'root',
          300000,
        );
        if (extract.exitCode !== 0) {
          throw new Error(`sandbox upload project: extract failed: ${extract.stdout || ''}`);
        }
        return devboxResult({
          ok: true,
          localDir: args.local_dir,
          remoteDir: remoteParent,
          project: projectName,
          bytes: size,
          extracted: true,
        });
      } finally {
        rmSync(archiveDir, { recursive: true, force: true });
      }
    }
    case 'huaweicloud_sandbox_deploy_nginx': {
      if (!args.nginx_type || !args.port || !args.project || !args.output_dir) {
        throw new Error('nginx_type, port, project, and output_dir are required.');
      }
      const id = workspaceId(args);
      const nginxCheck = await execOneShot(
        id,
        'command -v nginx >/dev/null 2>&1 && echo yes || echo no',
        'root',
        10000,
      );
      if (String(nginxCheck.stdout || '').includes('yes')) {
        return devboxResult({
          server: 'nginx',
          ...(await deployNginx(
            id,
            {
              nginxType: args.nginx_type,
              port: args.port,
              project: args.project,
              outputDir: args.output_dir,
              nodePort: args.node_port,
              publicPort: args.public_port,
              configName: args.config_name,
            },
            args.username || 'root',
            args.timeout_ms || 60000,
          )),
        });
      }
      if (args.nginx_type === 'proxy') {
        throw new Error(
          'nginx is required for proxy/SSR mode; install nginx or use nginx_type=spa/static.',
        );
      }
      const root = args.output_dir.startsWith('/')
        ? args.output_dir
        : `/workspace/${args.project}/${args.output_dir}`;
      const served = await serveStaticDevbox(id, {
        root,
        port: Number(args.public_port || args.port),
        timeoutMs: args.timeout_ms || 60000,
      });
      return devboxResult({
        ok: true,
        server: 'python',
        port: served.port,
        root: served.root,
        publicUrl: served.publicUrl,
        note: 'nginx is not installed; started the built-in static server with SPA fallback.',
      });
    }
    case 'huaweicloud_sandbox_deploy_check': {
      if (!args.port || !args.project || !args.output_dir) {
        throw new Error('port, project, and output_dir are required.');
      }
      const id = workspaceId(args);
      const root = args.output_dir.startsWith('/')
        ? args.output_dir
        : `/workspace/${args.project}/${args.output_dir}`;
      const script = [
        `test -d "${root}" && echo DIR_OK || echo DIR_MISSING`,
        `pgrep -x nginx >/dev/null 2>&1 && echo SERVER_NGINX || (pgrep -f '[d]evkit_static_server.py' >/dev/null 2>&1 && echo SERVER_PYTHON || echo SERVER_UNKNOWN)`,
        `python3 -c "import urllib.request; o=urllib.request.build_opener(urllib.request.ProxyHandler({})); print(o.open('http://127.0.0.1:${args.port}/', timeout=3).status)" 2>/dev/null || echo 0`,
      ].join('; ');
      const result = await execWithSession(id, script, 'root', args.timeout_ms || 30000);
      const stdout = result.stdout || '';
      const httpCode = (stdout.match(/(\d{3})\s*$/) || [])[1] || '';
      const server = stdout.includes('SERVER_NGINX')
        ? 'nginx'
        : stdout.includes('SERVER_PYTHON')
          ? 'python'
          : 'unknown';
      const ready =
        stdout.includes('DIR_OK') &&
        (server === 'nginx' || server === 'python') &&
        (httpCode === '200' || httpCode === '304');
      const publicUrl = await sandboxPortUrl(id, args.port);
      return devboxResult({
        ok: ready,
        ready,
        server,
        checks: {
          outputDir: stdout.includes('DIR_OK') ? 'PASS' : 'FAIL',
          server: server === 'unknown' ? 'FAIL' : 'PASS',
          http: httpCode || 'UNKNOWN',
        },
        publicUrl,
        rawOutput: stdout,
      });
    }
    case 'huaweicloud_sandbox_expose_tunnel': {
      if (!args.port) throw new Error('port is required.');
      const id = workspaceId(args);
      const publicUrl = await sandboxPortUrl(id, args.port);
      return devboxResult({
        ok: true,
        publicUrl,
        port: args.port,
        note: 'DevBox 应用端口 URL；P1 直接使用后端域名。',
      });
    }
    case 'huaweicloud_sandbox_renew_tunnel':
    case 'huaweicloud_sandbox_keepalive_watchdog':
      return devboxResult({
        ok: false,
        code: 'DEVBOX_NOT_APPLICABLE',
        message: 'DevBox 端口 URL 随沙箱生命周期，不需要续期或保活。',
      });
    case 'huaweicloud_sandbox_kill': {
      const id =
        args.workspace_id ||
        args.dev_stage_id ||
        args.sandbox_id ||
        getCurrentWorkspaceId();
      if (!id) {
        return {
          ok: false,
          code: 'DEVBOX_INVALID_REQUEST',
          message: 'workspace_id is required.',
        };
      }
      const deleted = await deleteSandbox(id);
      try {
        await closeSession(id, args.username || 'root');
      } catch {}
      return devboxResult({
        ok: true,
        deleted: true,
        sandboxId: id,
        backendResult: deleted,
      });
    }    case 'huaweicloud_sandbox_shutdown': {
      const id = args.dev_stage_id || args.workspace_id || getCurrentWorkspaceId();
      if (!id) {
        return {
          ok: false,
          code: 'DEVBOX_INVALID_REQUEST',
          message: 'workspace_id is required.',
        };
      }
      const paused = await pauseSandbox(id);
      try {
        await closeSession(id, args.username || 'root');
      } catch {}
      return devboxResult({
        ok: true,
        status: 'stopped',
        devStageId: id,
        sandbox: paused,
        message: 'DevBox 沙箱已暂停；下次 connect 会恢复。',
      });
    }
    case 'huaweicloud_sandbox_credentials':
      return devboxResult({
        ok: false,
        code: 'DEVBOX_CREDENTIALS_NOT_SUPPORTED',
        message: 'P1 暂不向 DevBox 沙箱注入华为云凭证。',
      });
    default:
      return devboxResult({
        ok: false,
        code: 'DEVBOX_TOOL_NOT_IMPLEMENTED',
        message: `${name} is not implemented for the DevBox backend.`,
      });
  }
}