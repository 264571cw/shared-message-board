// 进程内测试入口。
//
// 为什么不用 `node --test`：它在 DSH 沙箱里会为每个测试文件 spawn 子进程，
// 而被拒（实测 `node --test` → `Error: spawn EPERM`）。进程内逐个 import 则不需要子进程，
// `node:test` 在主进程里照样注册并执行、照样以非零退出码报失败。
//
// 用法：node test/run.mjs
import "./identity-guard.test.mjs";
