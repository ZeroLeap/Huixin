"use strict";

const { randomUUID } = require("node:crypto");
const fault = (message, statusCode = 409) => Object.assign(Error(message), { statusCode });

// One local Electron main process owns the views. Only deliver commands once:
// losing an acknowledgement must never repeat a click, submit or keystroke.
class DesktopBrowserBridge {
  constructor() {
    this.bindings = new Map();
    this.pending = new Map();
    this.outgoing = [];
  }
  get connected() { return !!this.token; }
  disconnect() {
    clearTimeout(this.lease);
    this.token = null;
    this.waiter?.();
    this.outgoing = [];
    for (const item of this.pending.values()) item.finish(fault("桌面浏览器已断开，操作结果请在页面核对"));
    for (const binding of this.bindings.values()) binding.onState({ status: "disconnected" });
    this.bindings.clear();
  }
  async request(token, body, res) {
    if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw fault("桌面连接无效", 403);
    if (body?.op === "poll") {
      if (this.connected && token !== this.token) throw fault("已有桌面浏览器连接");
      if (!this.connected) { this.token = token; this.epoch = randomUUID(); }
      clearTimeout(this.lease);
      this.lease = setTimeout(() => this.disconnect(), 35000);
      this.lease.unref();
      this.waiter?.();
      return new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer);
          res?.off("close", finish);
          this.waiter = null;
          // Bound each response even if several agents type long text at once.
          const commands = this.connected && !res?.destroyed ? this.outgoing.splice(0, 1) : [];
          resolve({ epoch: this.epoch, commands });
        };
        const timer = setTimeout(finish, 20000);
        timer.unref();
        this.waiter = finish;
        res?.once("close", finish);
        if (this.outgoing.length || res?.destroyed) finish();
      });
    }
    if (this.token !== token) throw fault("桌面连接已失效", 410);
    if (body?.op === "detach") this.disconnect();
    else if (body?.op === "result") {
      const item = this.pending.get(body.id);
      if (!item) throw fault("操作已结束");
      item.finish(body.error ? fault(String(body.error).slice(0, 512)) : null, body);
    } else if (body?.op === "state") {
      const binding = this.bindings.get(body.generation);
      if (!binding || body.sessionId !== binding.sessionId || !body.state) throw fault("页面已更换");
      binding.onState(body.state);
    } else throw fault("无效桌面请求", 400);
    return { ok: true };
  }
  create({ sessionId, generation, profile, privateMode, onState }) {
    const binding = { sessionId, onState };
    this.bindings.set(generation, binding);
    const run = (op, args = {}, actor = "user", tabId, expectedDocument) => {
      if (this.bindings.get(generation) !== binding) throw fault("桌面浏览器已断开");
      if (op === "stopAI") {
        for (const item of this.pending.values()) {
          if (item.command.generation === generation && item.command.actor === "ai")
            item.finish(fault("用户已停止浏览器操作"));
        }
      }
      const id = randomUUID();
      const command = { id, sessionId, generation, op, args, actor, profile, privateMode, tabId, expectedDocument };
      return new Promise((resolve, reject) => {
        const finish = (error, reply) => {
          clearTimeout(timer);
          this.pending.delete(id);
          const index = this.outgoing.indexOf(command);
          if (index >= 0) this.outgoing.splice(index, 1);
          if (error) reject(error);
          else resolve({ result: reply.result, state: reply.state });
        };
        const timer = setTimeout(() => finish(fault("桌面浏览器未及时回执，请核对页面后再操作", 504)), 30000);
        timer.unref();
        this.pending.set(id, { command, finish });
        if (op === "stopAI") this.outgoing.unshift(command);
        else this.outgoing.push(command);
        this.waiter?.();
      });
    };
    return { nativeView: true, run, release: () => this.bindings.delete(generation), close: async () => {
      if (this.bindings.get(generation) === binding) {
        await run("close");
        this.bindings.delete(generation);
      }
    } };
  }
}
module.exports = { DesktopBrowserBridge };
