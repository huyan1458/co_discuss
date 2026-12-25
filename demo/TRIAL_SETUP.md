# 专机轻量隔离试用模式部署说明（单受限账号方案）

> 适用场景：一台干净的物理专机，直跑本机真实 CLI（Claude / Codex / Antigravity），最多同时允许 **10 个** 试用房间。
> 定位：**L3 专机可丢弃 + 1 个受限 Windows 账号隔开管理面**（不做虚拟机、不建 10 套托管账号、不阉割成纯 API）。

## 1. 这台专机必须先满足的前提

1. **零私人文件、零个人浏览器 cookie**（不要登常用账号）。
2. **只登专门拿来试用的小号 / 试用订阅号**，不要挂主力订阅号。
3. **不要放非试用的 API Key**（`<service_home>/api-keys` 不放无关密钥）。
4. **内存建议 32G 起步**（10 个并发试用房间同时跑 CLI 时更稳）。

> **已知边界（诚实声明）**：只要允许陌生人用通用 bash 调真实 CLI，**同一体验区内的 CLI 登录凭证理论上可被读走**，10 个试用房之间也可能互窥。本方案保住的是：**宿主共议服务、数据库、`leases.json`、管理面板和网关钥匙不被访客碰坏/读走**，以及**主力订阅号不受连坐**。

---

## 2. 创建「1 个受限 Windows 账号」隔开管理面与 CLI 面

不需要建 10 个 Windows 账号，**只建 1 个**普通权限的账号（如 `trial-runner`）：
- **管理员账号（宿主）**：运行共议服务、数据库、`leases.json`、网关（`gateway/gateway.mjs`）和管理面板；
- **受限账号（`trial-runner`）**：只登录 **1 次** 试驾用的真实 CLI，只拥有试用工作区根目录的读写权限。

### 方式一：复用仓库自带的 `runner/os_users.mjs`（推荐）

`runner/os_users.mjs` 的 `create_os_user(data, account, account_folder)` 会自动完成：
1. 提权创建本地普通用户（加入 `Users` 组、随机密码以 machine-scope DPAPI 加密保存、密码永不过期且不可自改）；
2. 给指定 `account_folder` 设置 `icacls` 读写权限；
3. 若已启用 `restrict_other_drives`，自动加入 `CoDiscussHosted` 组挡掉非系统盘；
4. 注册以该受限用户身份运行任务的计划任务。

```bash
# 示例（需在管理员权限或接受 UAC 提权弹窗下运行）
node -e "import('./runner/os_users.mjs').then(m => console.log(m.create_os_user('C:\\\\ProgramData\\\\CoDiscuss\\\\admin', 'trial', 'C:\\\\ProgramData\\\\CoDiscuss\\\\trial-workspace')))"
```

### 方式二：Windows 手动创建（约 1 分钟）

1. 按 `Win + I` → **账户** → **其他用户** → **添加账户**；
2. 选“我没有这个人的登录信息” → “添加一个没有 Microsoft 账户的用户”；
3. 填入用户名（如 `trial-runner`）和密码，**保持为“标准用户”**（不要改为管理员）；
4. 只给它试用工作区目录（如 `C:\CoDiscussTrial`）的读写权限，**不要**给管理员目录、数据库和网关钥匙目录权限。

---

## 3. 必做检测：Codex CLI 无桌面会话坑（`0xC0000142`）

`runner/os_users.mjs` 默认以无桌面会话（`NO_DESKTOP_VARIABLE=1`）拉起子进程。根据 `runner/adapters/profiles.mjs` 的实测记录，**Codex CLI 0.169+ 的沙箱进程在无桌面会话下会以 `0xC0000142` 退出**。

启用 `trial-runner` 后，**必须先做一次实测**：

1. 以 `trial-runner` 身份在试用目录里执行一条简单 Codex 只读任务，观察退出码；
2. 若出现 `0xC0000142`：
   - 改用带桌面会话方式拉起（或手动在 `trial-runner` 的已登录桌面会话中运行 runner）；
   - 或在试用机上仅开放已验证通过的 CLI（如 Claude Code），并在界面如实提示。
3. 同时跑一遍 `codiscuss admin lending verify <软件>`，核对各家 CLI 在当前版本下的实际读写与环境边界。

---

## 4. 启动带试用拦截的网关与常用命令

在 `gateway-accounts.json` 中给试用账号加上：

```json
{
  "trial": true,
  "trial_lease_id": "trial-xxxxxxxxxxxx"
}
```

启动网关时传入 `--trial-root`（或设置环境变量 `CODISCUSS_TRIAL_ROOT`）：

```bash
node gateway/gateway.mjs serve --port 8780 --data C:\ProgramData\CoDiscuss\admin --trial-root C:\CoDiscussTrial
```

开启后：
- 管理面板、密钥、账号登录、翻盘、Git 克隆、MOSS、经验、服务、统计等管理路由在网关层直接返回 `403 trial_route_forbidden`，**不会转发到后端实例**；
- 租约到期后，连普通房间接口也会在网关层直接返回 `410 lease_expired`。

### 租约与一键还原常用命令（`runner/trial_lease.mjs`）

默认最大并发租约数为 **10**（可通过 `--max-leases` 或环境变量 `CODISCUSS_TRIAL_MAX_LEASES` 调整）：

```bash
# 查看当前租约状态
node runner/trial_lease.mjs status --root C:\CoDiscussTrial

# 新建一个隔离试用租约（自动从 demo/coupon-ledger 复制干净副本）
node runner/trial_lease.mjs create --root C:\CoDiscussTrial --label visitor-1 --minutes 60

# 到期一键还原（拒新请求 → 取消任务 → 杀残留进程 → 校验白名单后删 CLI 会话 → 恢复母版）
node runner/trial_lease.mjs restore-expired --root C:\CoDiscussTrial

# 还原指定租约 / 全部租约
node runner/trial_lease.mjs restore <lease_id> --root C:\CoDiscussTrial
node runner/trial_lease.mjs restore-all --root C:\CoDiscussTrial
```

> 还原时必须显式传入允许清理的 `session_roots` 白名单（编程调用 `restore_lease(config, lease_id, { session_roots: [...] })`）；未传白名单时不会删除任何 CLI 历史会话文件，只会记录在 `skipped_sessions` 中。
