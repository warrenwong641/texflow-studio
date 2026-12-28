import os from 'os';
import crypto from 'crypto';
import { spawn, execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

const COLORS = ['#0f766e', '#c2410c', '#1d4ed8', '#b45309', '#be123c', '#4d7c0f', '#0369a1'];

export class CollabManager {
  constructor() {
    this.clients = new Map(); // ws -> { id, name, color, role, activeFile, cursorLine, joinedAt }
    this.invites = new Map(); // token -> { token, role, label, createdAt, active }
    this.tunnel = {
      status: 'stopped', // stopped | starting | running | error
      provider: null,
      url: null,
      error: null,
      process: null,
    };
  }

  getLanAddresses() {
    const nets = os.networkInterfaces();
    const addresses = [];
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net.family === 'IPv4' && !net.internal) {
          addresses.push({ interface: name, address: net.address });
        }
      }
    }
    return addresses;
  }

  createInvite({ role = 'editor', label = 'Collaborator Link' } = {}) {
    const token = crypto.randomBytes(12).toString('hex');
    const invite = {
      token,
      role: role === 'viewer' ? 'viewer' : 'editor',
      label,
      createdAt: Date.now(),
      active: true,
    };
    this.invites.set(token, invite);
    return invite;
  }

  listInvites() {
    return Array.from(this.invites.values()).filter((i) => i.active);
  }

  revokeInvite(token) {
    const inv = this.invites.get(token);
    if (inv) {
      inv.active = false;
      this.invites.delete(token);
      return true;
    }
    return false;
  }

  validateInvite(token) {
    if (!token) return { valid: true, role: 'owner' };
    const inv = this.invites.get(token);
    if (!inv || !inv.active) return { valid: false, role: null };
    return { valid: true, role: inv.role };
  }

  registerClient(ws, { name, inviteToken } = {}) {
    const check = this.validateInvite(inviteToken);
    const id = crypto.randomBytes(6).toString('hex');
    const color = COLORS[this.clients.size % COLORS.length];
    const info = {
      id,
      name: (name || (inviteToken ? `Guest-${id.slice(0, 4)}` : 'Local Owner')).slice(0, 32),
      color,
      role: check.valid ? check.role : 'viewer',
      activeFile: 'main.tex',
      cursorLine: 1,
      joinedAt: Date.now(),
    };
    this.clients.set(ws, info);
    this.broadcastPresence();
    return info;
  }

  updateClient(ws, patch) {
    const info = this.clients.get(ws);
    if (!info) return null;
    if (patch.name) info.name = String(patch.name).slice(0, 32);
    if (patch.activeFile) info.activeFile = patch.activeFile;
    if (typeof patch.cursorLine === 'number') info.cursorLine = patch.cursorLine;
    this.broadcastPresence();
    return info;
  }

  removeClient(ws) {
    if (this.clients.delete(ws)) {
      this.broadcastPresence();
    }
  }

  getCollaborators() {
    return Array.from(this.clients.values());
  }

  broadcast(payload, excludeWs = null) {
    const msg = JSON.stringify(payload);
    for (const [clientWs] of this.clients) {
      if (clientWs !== excludeWs && clientWs.readyState === 1) {
        clientWs.send(msg);
      }
    }
  }

  broadcastPresence() {
    this.broadcast({
      type: 'presence',
      collaborators: this.getCollaborators(),
    });
  }

  async detectTunnelTools() {
    const check = async (bin) => {
      try {
        const cmd = process.platform === 'win32' ? 'where' : 'which';
        const { stdout } = await execFileAsync(cmd, [bin], { timeout: 2500 });
        return Boolean(stdout.trim());
      } catch {
        return false;
      }
    };
    const [cloudflared, ngrok, ssh] = await Promise.all([check('cloudflared'), check('ngrok'), check('ssh')]);
    return { cloudflared, ngrok, ssh };
  }

  async startTunnel(port = 3456) {
    if (this.tunnel.status === 'running' && this.tunnel.url) {
      return this.getTunnelStatus();
    }
    this.stopTunnel();

    const tools = await this.detectTunnelTools();
    if (!tools.cloudflared && !tools.ngrok) {
      this.tunnel = {
        status: 'error',
        provider: null,
        url: null,
        error:
          'Neither cloudflared nor ngrok is installed on PATH. Install Cloudflare Tunnel (brew install cloudflared / winget install Cloudflare.cloudflared) or run `npx localtunnel --port ' +
          port +
          '` in your terminal to generate a public invite link.',
        process: null,
      };
      return this.getTunnelStatus();
    }

    if (tools.cloudflared) {
      return new Promise((resolve) => {
        this.tunnel = { status: 'starting', provider: 'cloudflared', url: null, error: null, process: null };
        const child = spawn('cloudflared', ['tunnel', '--url', `http://localhost:${port}`]);
        this.tunnel.process = child;
        let resolved = false;

        const onData = (buf) => {
          const text = buf.toString();
          const m = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
          if (m && !resolved) {
            resolved = true;
            this.tunnel.status = 'running';
            this.tunnel.url = m[0];
            this.broadcast({ type: 'tunnel-status', tunnel: this.getTunnelStatus() });
            resolve(this.getTunnelStatus());
          }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        child.on('close', () => {
          this.tunnel.status = 'stopped';
          this.tunnel.url = null;
          this.tunnel.process = null;
          if (!resolved) {
            resolved = true;
            resolve(this.getTunnelStatus());
          }
        });
        setTimeout(() => {
          if (!resolved) {
            resolved = true;
            resolve(this.getTunnelStatus());
          }
        }, 10000);
      });
    }

    return this.getTunnelStatus();
  }

  stopTunnel() {
    if (this.tunnel.process) {
      try {
        this.tunnel.process.kill();
      } catch {
        // ignore
      }
    }
    this.tunnel = { status: 'stopped', provider: null, url: null, error: null, process: null };
    return this.getTunnelStatus();
  }

  getTunnelStatus() {
    return {
      status: this.tunnel.status,
      provider: this.tunnel.provider,
      url: this.tunnel.url,
      error: this.tunnel.error,
    };
  }
}
