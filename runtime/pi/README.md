# 彗心可选 Pi 执行组件

Pi 通过 SDK 接入模型服务。原生 CLI 模式可以独立运行。使用 Node.js 24，在仓库根目录按锁文件安装固定版本 `@earendil-works/pi-coding-agent@1.4.0`。

```sh
npm ci --prefix runtime/pi --ignore-scripts --no-audit --no-fund
```

默认入口是 `runtime/pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js`。从命令行启动开发服务时，也可用 `--pi-runtime` 指定受信任的绝对路径。HTTP 请求不能指定本机模块路径。组件不可用时请检查安装状态与版本。

## 配置

1. 在设置中添加模型来源，选择对应的服务地址和协议，在本机填写凭据。根据目录选择并保存模型。目录请求成功只代表目录可读。
2. 新建任务，选择 Pi、工作目录、模型来源和模型。开始前确认执行权限和计费方式。完全访问模式下，工具可以使用当前系统账户的权限。
3. 更换来源时按界面提示新建或接续会话。不得将凭据、真实历史或 `node_modules` 写入源码仓库。

安装后可以在隔离的开发环境运行 `node tools/verify-pi-hotfix.cjs`。验证范围见[脚本](../../tools/verify-pi-hotfix.cjs)及[适配器](../../probes/adapters/)。
