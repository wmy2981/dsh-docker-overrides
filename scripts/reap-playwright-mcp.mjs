// 回收泄漏的 Playwright MCP 实例（在容器内运行，只用 Node 标准库读 /proc）。
//
// 背景见 issue #1：DSH 为每个会话拉起一个 @playwright/mcp server，一个约 7 个线程，
// 会话结束后这些子进程并不总会退出；再叠加每会话一棵 Chromium 进程树（50–120 个线程），
// 长期运行后会把 cgroup 的 pids 上限打满，届时连 bash 都 spawn 不出来。
//
// 判定"泄漏"的条件（三条同时满足才动手）：
//   1. 命令行是 @playwright/mcp/cli.js；
//   2. 没有任何 Chromium 后代进程 —— 正常会话用浏览器时子树里一定有 chromium，
//      没有就说明这批 MCP 实例对应的浏览器早没了，留着只是白占线程；
//   3. 存活时间超过 DSH_MCP_REAP_MIN_AGE 秒（默认 86400，即 24 小时）——
//      留出足够余量，绝不动刚起来的会话。
// 另外回收"A 父进程已消失、B 又没有活着的 MCP server 做祖先"的孤儿 Chromium 主进程，
// 同样受年龄限制，并排除 VNC 桌面用的 /home/node/.dsh/chrome-profile 那一份。
//
// 在宿主机上运行（脚本不进镜像，靠 stdin 传进去）：
//   sudo docker exec -i dsh node --input-type=module - < scripts/reap-playwright-mcp.mjs
//   sudo docker exec -i -e DSH_MCP_REAP_APPLY=1 dsh node --input-type=module - < scripts/reap-playwright-mcp.mjs
// 不带 DSH_MCP_REAP_APPLY=1 时只打印计划（dry-run），不发任何信号。
// 环境变量：DSH_MCP_REAP_MIN_AGE 最小存活秒数，默认 86400；DSH_MCP_REAP_APPLY=1 才真正杀。

import { readdirSync, readFileSync } from 'node:fs'

const APPLY = process.env.DSH_MCP_REAP_APPLY === '1'
const MIN_AGE = Number(process.env.DSH_MCP_REAP_MIN_AGE ?? 86400)
/** userspace CLK_TCK，Linux 上恒为 100。 */
const HZ = 100
/** 浏览器 MCP server 的命令行特征。 */
const MCP_CLI = '@playwright/mcp/cli.js'
/** VNC 桌面那个 Chromium 的 profile，任何时候都不能动。 */
const DESKTOP_PROFILE = '/home/node/.dsh/chrome-profile'

const readText = (path) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

const uptime = Number((readText('/proc/uptime') ?? '').split(' ')[0])

/** pid → { pid, comm, ppid, age(秒), cmdline }；读不到的进程直接跳过。 */
const procs = new Map()
for (const name of readdirSync('/proc')) {
  if (!/^\d+$/u.test(name)) continue
  const pid = Number(name)
  const stat = readText(`/proc/${pid}/stat`)
  if (stat === undefined) continue
  const open = stat.indexOf('(')
  const close = stat.lastIndexOf(')')
  const fields = stat.slice(close + 2).split(' ')
  procs.set(pid, {
    pid,
    comm: stat.slice(open + 1, close),
    ppid: Number(fields[1]),
    age: uptime - Number(fields[19]) / HZ,
    cmdline: (readText(`/proc/${pid}/cmdline`) ?? '').split('\0').join(' ').trim(),
  })
}

const children = new Map()
for (const proc of procs.values()) {
  const list = children.get(proc.ppid) ?? []
  list.push(proc.pid)
  children.set(proc.ppid, list)
}

/** 深度优先取全部后代 pid（不含自身）。 */
const descendants = (pid) => {
  const out = []
  const stack = [...(children.get(pid) ?? [])]
  while (stack.length > 0) {
    const child = stack.pop()
    out.push(child)
    stack.push(...(children.get(child) ?? []))
  }
  return out
}

const isChromium = (proc) => proc !== undefined && /^chrom(e|ium)/u.test(proc.comm)

const servers = [...procs.values()].filter((proc) => proc.cmdline.includes(MCP_CLI))
const serverPids = new Set(servers.map((proc) => proc.pid))

/** 沿 ppid 链往上找，判断这个进程是否还挂在某个活着的 MCP server 名下。 */
const ownedByServer = (proc) => {
  let current = proc
  for (let depth = 0; depth < 64 && current !== undefined; depth += 1) {
    if (serverPids.has(current.pid)) return true
    current = procs.get(current.ppid)
  }
  return false
}

/** pid → 回收理由。 */
const targets = new Map()
const hours = (age) => `${Math.round(age / 3600)}h`

for (const server of servers) {
  const tree = descendants(server.pid).map((pid) => procs.get(pid))
  if (tree.some(isChromium)) continue
  if (server.age < MIN_AGE) continue
  targets.set(server.pid, `mcp server age=${hours(server.age)}，无 Chromium 后代`)
  for (const pid of descendants(server.pid)) targets.set(pid, `mcp server ${server.pid} 的子进程`)
}

for (const proc of procs.values()) {
  if (!proc.comm.startsWith('chromium')) continue
  if (proc.cmdline.includes('--type=')) continue
  if (proc.cmdline.includes(DESKTOP_PROFILE)) continue
  if (proc.age < MIN_AGE) continue
  if (ownedByServer(proc)) continue
  targets.set(proc.pid, `孤儿 Chromium age=${hours(proc.age)}`)
  for (const pid of descendants(proc.pid)) targets.set(pid, `孤儿 Chromium ${proc.pid} 的子进程`)
}

targets.delete(1)
targets.delete(process.pid)

const signal = (pid, sig) => {
  try {
    process.kill(pid, sig)
  } catch {}
}

const reaped = [...targets.keys()]
if (APPLY && reaped.length > 0) {
  for (const pid of reaped) signal(pid, 'SIGTERM')
  await new Promise((resolve) => setTimeout(resolve, 2000))
  for (const pid of reaped) if (procs.has(pid)) signal(pid, 'SIGKILL')
}

console.log(
  `pids-guard: mode=${APPLY ? 'apply' : 'dry-run'} mcp-servers=${servers.length} min-age=${MIN_AGE}s reaped=${reaped.length}`,
)
for (const [pid, reason] of targets) console.log(`  - ${pid}: ${reason}`)
